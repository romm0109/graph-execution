import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveConflicts } from "../agents/resolver.js";
import { type AttemptFailure, type CheckResult, withRetries } from "../agents/retry.js";
import { taskPrompt, validationFixPrompt } from "../agents/task.js";
import {
  addWorktree,
  commitLines,
  createBranch,
  currentHead,
  hasNewCommit,
  deleteBranchIfPresent,
  listBranches,
  merge,
  applyToCheckout,
  commitLeftovers,
  dirtyPaths,
  pruneWorktrees,
  removeWorktreeIfPresent,
  resetHard,
  resolveRef,
  RM_RETRY,
} from "../git/git.js";
import { createMergeLock } from "../git/mutex.js";
import { applyOverrides, configFileOf, type ConfigOverrides, definedOverrides } from "../config/config.js";
import { executionLayers } from "../graph/validate.js";
import { writeGraphFile } from "../ui/rungraph.js";
import { getProvider } from "../providers/index.js";
import type { AgentEvent, AgentRun, InteractiveOptions, Provider } from "../providers/types.js";
import type { Task } from "../graph/task.js";
import { integrationWorktreeOf, planContentPath, planDir, planRefsPath, planSpecRel, planTasksRel, runInputs } from "../plan/paths.js";
import { planStage } from "../plan/stage.js";
import { planView } from "../plan/view.js";
import { type GraphUpdate, runGraph } from "../scheduler/scheduler.js";
import { AdvisorSessions } from "../agents/advisor.js";
import { inboxPath, loadEscalations, openEscalations, readInbox, removeInbox, saveEscalation } from "../escalation/store.js";
import {
  applyResolution,
  decisionSection,
  isReviewAbort,
  type Resolution,
  ResolutionError,
  resolutionSchema,
  runTasksDir,
} from "../escalation/resolve.js";
import { type EscalationFile, type EscalationRecord, isFixerNode, REVIEW_NODE } from "../escalation/schema.js";
import {
  AbortRunError,
  EscalatedError,
  EXIT_ABORT,
  EXIT_AWAITING_APPROVAL,
  EXIT_NEEDS_INFO,
  EXIT_REVIEW_FAILED,
  EXIT_SUCCESS,
  type ExitCode,
  exitCodeFor,
  InterruptedError,
  ResolutionAbortError,
  RestartTasksError,
} from "../state/errors.js";
import {
  codeReviewSkipped,
  type FixerEscalation,
  type FixerEscalationChoice,
  readReport,
  type ReviewPhaseResult,
  runReviewPhase,
} from "../review/phase.js";
import { notPerformed, readRunReviewers, reviewerNode, RUN_REVIEWERS_FILE } from "../review/reviewers.js";
import { planFindingId, type Report } from "../review/report.js";
import { reconcile } from "../state/resume.js";
import {
  acquireLock,
  computeHashes,
  initialReviewState,
  type PlanRef,
  type RunStatus,
  StateStore,
} from "../state/state.js";
import type { UiHandle, UiOptions } from "../ui/start.js";
import { failedNodeIds, logFileName, RunStore, writeAgentLogs } from "../ui/store.js";
import { runCommands, writeValidationLog } from "../validate/commands.js";
import { reviewReportPath } from "../agents/reviewer.js";
import { abortRun, resumeCommand } from "./abort.js";
import { startFailureSummaries } from "./failure-summary.js";
import { ChangeTracker } from "./changes.js";
import { type PlanView, RunEmitter, type RunEnd, type TargetMerge } from "./events.js";
import { AGENT_NODE, GATE_NODE, MERGE_NODE } from "./nodes.js";
import type { ResolveResult, RetryHub } from "./retry-hub.js";
import { refreshTaskReferences, snapshotReferences } from "./references.js";
import { preflight, type PreflightResult } from "../launch/preflight.js";
import { SANDBOX_ENV, SANDBOX_IMAGE_ENV } from "../state/paths.js";
import type { RunContext } from "./startup.js";
import { watchLoops } from "../agents/loop.js";
import { watchIdle } from "../agents/idle.js";
import { reapOrphans, trackProcesses } from "../state/processes.js";

export interface RunGraphOptions {
  specPath: string;
  /** The tasks folder; the reviewers are told where it is (PRD §7.5). */
  tasksDir: string;
  model?: string;
  /** Maximum tasks running at once (PRD §4); overrides `config.concurrency`. */
  concurrency?: number;
  /** Receives the scheduler events; a fresh emitter is used when omitted. */
  events?: RunEmitter;
  /** Aborting it interrupts the run like Ctrl+C. */
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Starts the terminal UI (`startUi`) before the scheduler; its `log` replaces `log`. */
  ui?: (opts: UiOptions) => UiHandle | Promise<UiHandle>;
  /** Keeps the process alive after a failure so a node can be retried in place; see `RetryHub`. */
  retry?: RetryHub;
  /** False: a failure ends the run even with a `retry` hub (the hub is then only there for escalations). */
  retryFailures?: boolean;
  /** False keeps the result on `graph/<run-id>` only, instead of merging it into the starting branch. */
  merge?: boolean;
  /** Overrides the config `humanReview` for this run. */
  humanReview?: boolean;
  /** Overrides the config `escalation` for this run; agents escalate only when the run also has a `retry` hub. */
  escalation?: boolean;
  /** Config keys overridden by run flags for this run; saved in state.json. */
  overrides?: ConfigOverrides;
  /** The validated reviewers file; copied into the run dir at start. */
  reviewersFile?: string;
  /** A planned run's plan stage, kept in the run page's state while the tasks run. */
  plan?: PlanView;
  /** `--config <file>`, absolute; saved in state.json so a resume reads it again. */
  configFile?: string;
}

/** How one pass over the graph ended; `error` is what aborted it. */
interface PassOutcome {
  exitCode: ExitCode;
  error?: unknown;
  merge?: TargetMerge;
  /** The human review dropped the result. */
  dropped?: boolean;
}

/** The run status a pass outcome ends in. */
function endStatus(last: PassOutcome): RunStatus {
  if (last.error !== undefined) return last.error instanceof InterruptedError ? "aborted" : "failed";
  if (last.merge?.ok) return "applied";
  if (last.dropped || last.exitCode === EXIT_SUCCESS) return "done";
  return "failed";
}

const NODE_TITLE: Record<string, string> = {
  [GATE_NODE]: "validation gate",
  [AGENT_NODE.gateFixer]: "validation fixer",
  [AGENT_NODE.reviewer]: "code reviewer",
  [AGENT_NODE.tester]: "live tester",
  [AGENT_NODE.fixer]: "fixer",
};

/** The `node` of the review-pass fixer's escalations. */
const FIXER_NODE = REVIEW_NODE.fixer;

export interface RunResult {
  exitCode: ExitCode;
  state: StateStore;
}

export const integrationBranchName = (runId: string): string => `graph/${runId}`;
/** Not `graph/<run-id>/...`: git cannot hold both refs `graph/x` and `graph/x/y`. */
export const taskBranchName = (runId: string, taskId: string): string => `graph-task/${runId}/${taskId}`;

export const DEFAULT_CONCURRENCY = 3;

/** How a run ends (PRD §7.11). */
export type Outcome = "success" | "exhausted" | "aborted";

const EXIT_CODES: Record<Outcome, ExitCode> = {
  success: EXIT_SUCCESS,
  exhausted: EXIT_REVIEW_FAILED,
  aborted: EXIT_ABORT,
};

/**
 * End of run (PRD §7.11): on success every worktree of the run is removed, the integration worktree included, leaving
 * only the branch `graph/<run-id>` and the run directory (state, logs, reports). An exhausted review loop (exit 1) and
 * an abort (exit 2) remove nothing, so the run can be inspected or resumed.
 */
export async function finish(outcome: Outcome, ctx: { repo: string; runDir: string }): Promise<ExitCode> {
  if (outcome === "success") {
    const worktreesDir = path.join(ctx.runDir, "worktrees");
    await pruneWorktrees(ctx.repo);
    const entries = existsSync(worktreesDir) ? await readdir(worktreesDir) : [];
    for (const name of entries) await removeWorktreeIfPresent(ctx.repo, path.join(worktreesDir, name));
    await rm(worktreesDir, { recursive: true, force: true, ...RM_RETRY });
  }
  return EXIT_CODES[outcome];
}

/**
 * Executes the task graph with up to `concurrency` tasks at once: each task gets its own branch and worktree cut
 * from the integration HEAD when it starts (and runs the `setup` commands), must produce a commit within 3 attempts,
 * then passes the validation gate (failures go back to the agent for up to 3 fix rounds), and is merged with `--no-ff`
 * into the integration worktree behind the merge lock, where conflicts go to the resolver agent. Exhausted attempts and
 * Ctrl+C both end in `abortRun` with exit code 2, after the other running agents were killed. Once every task is
 * merged, the review phase runs (PRD §7.5) and decides the outcome, which `finish` turns into the exit code. The run
 * holds the run directory's PID lock.
 */
export async function run(ctx: RunContext, tasks: Task[], opts: RunGraphOptions): Promise<RunResult> {
  const release = await acquireLock(ctx.runDir);
  try {
    const integrationBranch = integrationBranchName(ctx.runId);
    // The hashes are taken once, here, and checked by every resume (PRD §7.8).
    // The reviewers file is copied byte for byte: resume and retry read the copy, never the original.
    const reviewersCopy = opts.reviewersFile ? path.join(ctx.runDir, RUN_REVIEWERS_FILE) : undefined;
    if (opts.reviewersFile && reviewersCopy) await copyFile(opts.reviewersFile, reviewersCopy);
    const hashes = await computeHashes(configFileOf(ctx.repo, opts.configFile), opts.tasksDir, opts.specPath, reviewersCopy);
    const overrides = definedOverrides(opts.overrides);
    const runCtx: RunContext = { ...ctx, config: applyOverrides(ctx.config, overrides) };
    const store = new StateStore(path.join(ctx.runDir, "state.json"), {
      runId: ctx.runId,
      provider: ctx.provider.name,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      startingCommit: ctx.startingCommit,
      integrationBranch,
      ...(opts.merge !== false && ctx.startBranch ? { targetBranch: ctx.startBranch } : {}),
      humanReview: opts.humanReview ?? ctx.config.humanReview,
      escalation: opts.escalation ?? ctx.config.escalation,
      escalations: [],
      tasksSource: "folder",
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      ...(opts.configFile !== undefined ? { configFile: opts.configFile } : {}),
      status: "running",
      specPath: path.resolve(opts.specPath),
      tasksDir: path.resolve(opts.tasksDir),
      hashes,
      tasks: Object.fromEntries(tasks.map((t) => [t.id, { status: "pending", attempts: 0 }])),
      review: initialReviewState(),
      createdAt: new Date().toISOString(),
      ...(process.env[SANDBOX_ENV] === "1" ? { sandbox: { image: process.env[SANDBOX_IMAGE_ENV] ?? "" } } : {}),
    });
    // The branch exists before the first save, so every saved state has it; resume re-adds a missing worktree.
    await createBranch(ctx.repo, ctx.startingCommit, integrationBranch);
    await store.save();
    await addWorktree(ctx.repo, path.join(ctx.runDir, "worktrees", "integration"), integrationBranch);
    return await execute(runCtx, tasks, store, opts);
  } finally {
    await release();
  }
}

export interface PlannedRunOptions extends Omit<RunGraphOptions, "specPath" | "tasksDir"> {
  /** The `--content` file; copied into `<runDir>/plan/content.md`. */
  contentFile: string;
  /** True: stop at `awaiting-approval` once the plan is committed. */
  gate: boolean;
  /** The items the content describes (`--refs`); empty: the content is one unit. */
  refs?: PlanRef[];
  /** The `--refs` file the refs were read from. */
  refsFile?: string;
  /** Started before the planner (the web page); `execute` re-attaches it to the real graph through `ui`. */
  planningUi?: (opts: UiOptions) => UiHandle | Promise<UiHandle>;
}

/**
 * `--content`: creates the run in status `planning`, runs the planner in the integration worktree, commits its spec
 * and tasks as `Plan: <name>`, then stops at `awaiting-approval` (gate on) or runs the planned tasks in this process.
 */
export async function runPlanned(ctx: RunContext, opts: PlannedRunOptions): Promise<RunResult> {
  const release = await acquireLock(ctx.runDir);
  try {
    const integrationBranch = integrationBranchName(ctx.runId);
    await mkdir(planDir(ctx.runDir), { recursive: true });
    const contentPath = planContentPath(ctx.runDir);
    await copyFile(opts.contentFile, contentPath);
    const refs = opts.refs ?? [];
    if (refs.length > 0) await writeFile(planRefsPath(ctx.runDir), `${JSON.stringify(refs, null, 2)}\n`);
    const reviewersCopy = opts.reviewersFile ? path.join(ctx.runDir, RUN_REVIEWERS_FILE) : undefined;
    if (opts.reviewersFile && reviewersCopy) await copyFile(opts.reviewersFile, reviewersCopy);
    const overrides = definedOverrides(opts.overrides);
    const runCtx: RunContext = { ...ctx, config: applyOverrides(ctx.config, overrides) };
    const store = new StateStore(path.join(ctx.runDir, "state.json"), {
      runId: ctx.runId,
      provider: ctx.provider.name,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      startingCommit: ctx.startingCommit,
      integrationBranch,
      ...(opts.merge !== false && ctx.startBranch ? { targetBranch: ctx.startBranch } : {}),
      humanReview: opts.humanReview ?? ctx.config.humanReview,
      escalation: opts.escalation ?? ctx.config.escalation,
      escalations: [],
      tasksSource: "folder",
      ...(opts.configFile !== undefined ? { configFile: opts.configFile } : {}),
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      status: "planning",
      tasks: {},
      review: initialReviewState(),
      plan: { contentPath, refs, gate: opts.gate, attempts: 0, questions: [], dropped: [], feedback: [] },
      createdAt: new Date().toISOString(),
      ...(process.env[SANDBOX_ENV] === "1" ? { sandbox: { image: process.env[SANDBOX_IMAGE_ENV] ?? "" } } : {}),
    });
    const worktree = integrationWorktreeOf(ctx.runDir);
    await createBranch(ctx.repo, ctx.startingCommit, integrationBranch);
    await store.save();
    await addWorktree(ctx.repo, worktree, integrationBranch);
    return await planAndContinue(runCtx, store, { ...opts, refs, feedback: [] });
  } finally {
    await release();
  }
}

interface PlanContinueOptions extends Omit<PlannedRunOptions, "contentFile" | "refs" | "refsFile"> {
  refs: PlanRef[];
  /** Feedback texts of rejected plans, oldest first; every planner prompt has them. */
  feedback: string[];
  /** The last rejected plan's commit, named in the planner's prompt. */
  rejectedCommit?: string;
}

/**
 * The plan stage of a run whose state, integration branch and clean integration worktree exist: runs the planner
 * rounds, then ends `needs-info` or `failed`, or commits the plan and stops at `awaiting-approval` (gate on) or runs
 * it. Shared by `runPlanned` and a re-plan on resume.
 */
async function planAndContinue(ctx: RunContext, store: StateStore, opts: PlanContinueOptions): Promise<RunResult> {
  let unhook = (): void => {};
  try {
    const config = ctx.config;
    const integrationBranch = integrationBranchName(ctx.runId);
    const worktree = integrationWorktreeOf(ctx.runDir);
    const refs = opts.refs;
    const reviewersFile = path.join(ctx.runDir, RUN_REVIEWERS_FILE);
    const reviewersCopy = existsSync(reviewersFile) ? reviewersFile : undefined;
    const events = opts.events ?? new RunEmitter();
    const logsDir = path.join(ctx.runDir, "logs");
    const stopLogs = writeAgentLogs(events, logsDir);
    const planner = teeOutput(watchIdle(trackProcesses(ctx.provider, ctx.runDir), config.idleTimeoutMinutes), events);
    let log = opts.log ?? ((line: string) => console.log(line));
    if (opts.planningUi) {
      const ui = await opts.planningUi({
        events,
        layers: [],
        parents: {},
        merged: [],
        attempts: config.attempts,
        runId: ctx.runId,
        provider: ctx.provider.name,
        store: new RunStore(events, { taskIds: [], attempts: config.attempts }),
        runDir: ctx.runDir,
        repo: ctx.repo,
        humanReview: store.state.humanReview,
        logsDir,
        ...(opts.retry ? { retry: opts.retry } : {}),
      });
      log = ui.log;
    }

    const controller = new AbortController();
    const abort = (): void =>
      controller.abort(new InterruptedError("planning was interrupted", { step: "planning", hint: resumeCommand(ctx.runId) }));
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
    opts.signal?.addEventListener("abort", abort, { once: true });
    unhook = () => {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
      opts.signal?.removeEventListener("abort", abort);
    };
    if (opts.signal?.aborted) abort();

    const rounds = config.planAttempts;
    let previousError: string | undefined;
    // The run page's plan view, sent at every change of the plan stage; the last one seeds the run's view store.
    let lastView: PlanView | undefined;
    const emitPlan = async (): Promise<void> => {
      lastView = await planView(store.state, ctx.runDir, {
        attempts: rounds,
        ...(previousError !== undefined ? { lastError: previousError } : {}),
      });
      events.emit("plan:update", lastView);
    };
    let outcome: Awaited<ReturnType<typeof planStage>> | undefined;
    try {
      for (let round = 1; round <= rounds; round++) {
        await store.update((s) => {
          s.plan!.attempts = round;
        });
        await emitPlan();
        log(`planning: attempt ${round}/${rounds}`);
        const result = await planStage({
          repo: ctx.repo,
          runDir: ctx.runDir,
          worktree,
          provider: planner,
          ...(opts.model !== undefined ? { model: opts.model } : {}),
          signal: controller.signal,
          log,
          refs,
          ...(previousError !== undefined ? { previousError } : {}),
          feedback: opts.feedback,
          ...(opts.rejectedCommit !== undefined ? { rejectedCommit: opts.rejectedCommit } : {}),
        });
        if (controller.signal.aborted) throw controller.signal.reason;
        if (result.ok) {
          outcome = result;
          break;
        }
        previousError = result.error;
        log(`planning: attempt ${round}/${rounds} rejected: ${result.error}`);
        await emitPlan();
      }
    } catch (err) {
      if (!controller.signal.aborted) throw err;
      await store.update((s) => {
        s.status = "aborted";
      });
      await emitPlan();
      stopLogs();
      throw new InterruptedError("planning was interrupted", { step: "planning", hint: resumeCommand(ctx.runId) });
    } finally {
      unhook();
    }
    if (outcome === undefined || !outcome.ok) {
      const error = previousError ?? "the planner produced no result";
      await store.update((s) => {
        s.plan!.error = error;
        s.status = "failed";
      });
      await emitPlan();
      const message = `planning failed after ${rounds} attempt(s): ${error}`;
      log(message);
      stopLogs();
      throw new AbortRunError(message, {
        step: "planning",
        hint: "start a new run with --content once the content is fixed",
      });
    }

    if (outcome.kind === "needs-info") {
      const { questions } = outcome;
      const dropped = refs.length > 0 ? refs.map((r) => r.ref) : [];
      await store.update((s) => {
        s.plan!.questions = questions;
        s.plan!.dropped = dropped;
        s.status = "needs-info";
      });
      await emitPlan();
      await finish("success", ctx);
      const count = questions.reduce((n, q) => n + q.questions.length, 0);
      log(`needs info: ${count} question(s); the questions are in state.json (plan.questions)`);
      for (const q of questions) for (const text of q.questions) log(q.ref !== undefined ? `${q.ref}: ${text}` : text);
      stopLogs();
      return { exitCode: EXIT_NEEDS_INFO, state: store };
    }

    const { name, tasks, dropped, questions } = outcome;
    store.state.plan!.name = name;
    const inputs = runInputs(store.state, ctx.runDir);
    const hashes = await computeHashes(configFileOf(ctx.repo, store.state.configFile), inputs.tasksDir, inputs.specPath, reviewersCopy);
    await store.update((s) => {
      s.specPath = path.join(ctx.repo, ...planSpecRel(name).split("/"));
      s.tasksDir = path.join(ctx.repo, ...planTasksRel(name).split("/"));
      s.hashes = hashes;
      s.tasks = Object.fromEntries(tasks.map((t) => [t.id, { status: "pending", attempts: 0 }]));
      s.plan!.dropped = dropped;
      s.plan!.questions = questions;
      s.status = opts.gate ? "awaiting-approval" : "running";
    });
    await emitPlan();
    if (dropped.length > 0) log(`dropped ${dropped.join(", ")}: not ready (see plan.questions)`);
    log(
      `planned ${name}: spec ${planSpecRel(name)}, ${tasks.length} task(s) in ${planTasksRel(name)}, committed on ${integrationBranch}`,
    );
    stopLogs();
    if (opts.gate) {
      const id = ctx.runId;
      log(
        process.env[SANDBOX_ENV] === "1"
          ? "the plan waits for approval: approve or reject it in graph-manager"
          : `the plan waits for approval. Approve: graph-execution --resume --run ${id} --approve-plan. Ask for changes: graph-execution --resume --run ${id} --replan <feedback.md>`,
      );
      return { exitCode: EXIT_AWAITING_APPROVAL, state: store };
    }
    return await execute(ctx, tasks, store, {
      ...opts,
      events,
      specPath: inputs.specPath,
      tasksDir: inputs.tasksDir,
      ...(lastView ? { plan: lastView } : {}),
    });
  } finally {
    unhook();
  }
}

export interface ResumeOptions {
  cwd: string;
  /** The run to resume; the latest one when omitted. */
  runId?: string;
  /** Overrides provider lookup (tests inject a fake provider instance). */
  providerInstance?: Provider;
  events?: RunEmitter;
  signal?: AbortSignal;
  log?: (line: string) => void;
  ui?: (opts: UiOptions) => UiHandle | Promise<UiHandle>;
  retry?: RetryHub;
  /** False: a failure ends the run even with a `retry` hub. */
  retryFailures?: boolean;
  /** False skips the final merge into the starting branch for this resume. */
  merge?: boolean;
  /** `--approve-plan`: run the plan of a run waiting for approval. */
  approvePlan?: boolean;
  /** `--replan <file>`: reject the plan with this feedback and plan again. */
  replan?: string;
  /** Started before the planner when the run plans again (the web page), like a first plan. */
  planningUi?: (opts: UiOptions) => UiHandle | Promise<UiHandle>;
}

/**
 * `--resume` (PRD §7.8): loads the run's state, refuses when the config, the task folder or the spec changed since
 * the run started, takes the PID lock, reconciles the state with git (git wins) and continues: the tasks not merged
 * yet go through the scheduler, then the review phase picks up at its saved round and step. The starting commit and
 * the integration branch come from the state and are never recreated.
 */
export async function resume(opts: ResumeOptions): Promise<RunResult> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const pre = await preflight({
    cwd: opts.cwd,
    resume: true,
    runId: opts.runId,
    providerInstance: opts.providerInstance,
    ...(opts.approvePlan ? { approvePlan: true } : {}),
    ...(opts.replan !== undefined ? { replan: opts.replan } : {}),
  });
  if (pre.kind === "replan") return replan(pre, opts, log);
  if (pre.kind !== "resume") throw new Error("unreachable");
  const { repo, runDir, store, tasks } = pre;
  const { state } = store;

  const release = await acquireLock(runDir);
  try {
    // Agents a killed earlier CLI left running are stopped before reconcile removes their worktrees.
    await reapOrphans(runDir, { log });
    const ctx: RunContext = {
      repo,
      runId: state.runId,
      runDir,
      startingCommit: state.startingCommit,
      provider: pre.provider,
      config: pre.config,
    };
    log(`resuming run ${state.runId} on ${state.integrationBranch}`);
    if (pre.approvePlan) log(`plan ${state.plan?.name ?? ""} approved`);
    await reconcile(state, repo, runDir);
    state.status = "running";
    await store.save();
    // An approved plan's dropped refs and questions stay on the run page.
    const plan = state.plan?.name !== undefined ? await planView(state, runDir, { attempts: pre.config.planAttempts }) : undefined;
    return await execute(ctx, tasks, store, {
      ...(plan ? { plan } : {}),
      ...runInputs(state, runDir),
      model: state.model,
      concurrency: state.concurrency,
      events: opts.events,
      signal: opts.signal,
      log,
      ui: opts.ui,
      retry: opts.retry,
      retryFailures: opts.retryFailures,
      merge: opts.merge,
    });
  } finally {
    await release();
  }
}

/**
 * Plans a run again: `--replan <file>` of a run waiting for approval, or `--resume` of a run killed while planning.
 * The integration branch goes back to the run's starting commit (the rejected `Plan: <name>` commit is dropped), the
 * plan's results are cleared, the feedback is appended to `plan.feedback`, and the plan stage runs as for a first plan.
 */
async function replan(
  pre: Extract<PreflightResult, { kind: "replan" }>,
  opts: ResumeOptions,
  log: (line: string) => void,
): Promise<RunResult> {
  const { repo, runDir, store } = pre;
  const { state } = store;
  const release = await acquireLock(runDir);
  try {
    await reapOrphans(runDir, { log });
    await pruneWorktrees(repo);
    if (!(await resolveRef(repo, state.integrationBranch))) {
      throw new Error(`cannot resume: the integration branch ${state.integrationBranch} no longer exists`);
    }
    const worktreesDir = path.join(runDir, "worktrees");
    for (const name of await readdir(worktreesDir).catch(() => [] as string[])) {
      if (name !== "integration") await removeWorktreeIfPresent(repo, path.join(worktreesDir, name));
    }
    const worktree = integrationWorktreeOf(runDir);
    if (!existsSync(path.join(worktree, ".git"))) {
      await removeWorktreeIfPresent(repo, worktree);
      await addWorktree(repo, worktree, state.integrationBranch);
    }
    // The `Plan: <name>` commit being rejected; a run killed while planning has none.
    const rejected = state.plan?.name !== undefined ? await currentHead(worktree) : undefined;
    await resetHard(worktree, state.startingCommit);
    const plan = state.plan!;
    if (pre.feedback !== undefined) plan.feedback.push(pre.feedback);
    delete state.specPath;
    delete state.tasksDir;
    delete state.hashes;
    delete plan.name;
    delete plan.error;
    state.tasks = {};
    state.review = initialReviewState();
    plan.questions = [];
    plan.dropped = [];
    plan.attempts = 0;
    state.status = "planning";
    await store.save();
    log(pre.feedback !== undefined ? `planning run ${state.runId} again with your feedback` : `planning run ${state.runId} again from the start`);
    const ctx: RunContext = {
      repo,
      runId: state.runId,
      runDir,
      startingCommit: state.startingCommit,
      provider: pre.provider,
      config: pre.config,
    };
    return await planAndContinue(ctx, store, {
      gate: plan.gate,
      refs: plan.refs,
      feedback: plan.feedback,
      ...(rejected !== undefined ? { rejectedCommit: rejected } : {}),
      ...(state.model !== undefined ? { model: state.model } : {}),
      ...(state.concurrency !== undefined ? { concurrency: state.concurrency } : {}),
      events: opts.events,
      signal: opts.signal,
      log,
      ui: opts.ui,
      retry: opts.retry,
      merge: opts.merge,
      ...(opts.planningUi ? { planningUi: opts.planningUi } : {}),
    });
  } finally {
    await release();
  }
}

/**
 * Runs the tasks of `store` that are not merged yet, then the review phase from its saved step. Merged tasks count as
 * done for the ready set; a `merging` task only has its merge (re)done.
 */
async function execute(ctx: RunContext, initialTasks: Task[], store: StateStore, opts: RunGraphOptions): Promise<RunResult> {
  /** The effective task set; a resolution may change it while the run goes on. */
  let tasks = initialTasks;
  const config = ctx.config;
  const worktreesDir = path.join(ctx.runDir, "worktrees");
  const integrationWorktree = path.join(worktreesDir, "integration");
  const integrationBranch = integrationBranchName(ctx.runId);
  const events = opts.events ?? new RunEmitter();
  /** Serializes merges and every other git operation on the integration worktree or the worktree list. */
  const withMergeLock = createMergeLock();
  const loopStops: { label: string; why: string }[] = [];
  const wrap = (p: Provider): Provider =>
    teeOutput(
      watchIdle(
        watchLoops(trackProcesses(p, ctx.runDir), config.loopDetection, (label, why) => {
          loopStops.push({ label, why });
          log(`[${label}] stopped: ${why}; retrying`);
        }),
        config.idleTimeoutMinutes,
        (label, why) => log(`[${label}] stopped: ${why}; retrying`),
      ),
      events,
    );
  const provider = wrap(ctx.provider);
  /** Escalations need someone to resolve them: without a hub the run behaves as with escalation off. */
  const escalating = store.state.escalation && opts.retry !== undefined;
  const references = await snapshotReferences(
    ctx.repo,
    ctx.runDir,
    opts.specPath,
    opts.tasksDir,
    store.state.tasksSource === "run" ? runTasksDir(ctx.runDir) : opts.tasksDir,
  );
  /** Per task rerun or reopened by a resolution, what its prompt's `## Decision` section says. */
  const decisions = new Map<string, { escalations: EscalationRecord[]; resolution: Resolution; reopened: boolean }>();
  if (escalating) await rememberDecisions();
  /** The advisor terminals of the escalation screen; only when the run escalates. */
  const advisors = escalating
    ? new AdvisorSessions({
        runDir: ctx.runDir,
        runId: ctx.runId,
        repo: ctx.repo,
        provider: ctx.provider,
        ...(opts.model ? { model: opts.model } : {}),
        events,
        integrationBranch,
        startingCommit: store.state.startingCommit,
        ...(references.find((r) => r.what === "Spec (PRD)") ? { specPath: references.find((r) => r.what === "Spec (PRD)")!.path } : {}),
        tasksPath: path.join(ctx.runDir, "context", "tasks") + path.sep,
        getTasks: () => tasks,
        getStates: () => store.state.tasks,
        withLock: (fn) => withMergeLock(fn),
      })
    : undefined;
  const stopAdvisorsOnResolve = advisors
    ? events.on("escalation:resolved", ({ ids }) => {
        for (const id of ids) void advisors.stop(id).catch(() => undefined);
      })
    : undefined;
  /** Applied resolutions the scheduler was not waiting for yet; `next()` hands them over first. */
  const pendingUpdates: GraphUpdate[] = [];
  /** What the last applied resolution of a fixer escalation decided, for the review phase's wait. */
  let fixerChoice: FixerEscalationChoice | undefined;
  const mergeTarget = opts.merge === false ? undefined : store.state.targetBranch;
  // The run's enabled reviewers each get a node; names title them when they come from a reviewers file.
  const reviewers = await readRunReviewers(ctx.runDir);
  const custom = existsSync(path.join(ctx.runDir, RUN_REVIEWERS_FILE));
  const reviewerList = reviewers.map((r) => ({ id: r.id, name: r.name }));
  const nodeTitle = (id: string): string =>
    id === MERGE_NODE
      ? mergeTarget
        ? `apply to ${mergeTarget}`
        : "result branch"
      : (view.getState().reviewers.find((r) => r.node === id)?.title ?? NODE_TITLE[id] ?? `task ${id}`);
  const mergedIds = (): string[] => tasks.filter((t) => store.state.tasks[t.id]!.status === "merged").map((t) => t.id);

  // Every agent's full output is kept in logs/<label>.log, whatever the UI shows (PRD §7.9).
  const logsDir = path.join(ctx.runDir, "logs");
  const stopLogs = writeAgentLogs(events, logsDir);
  const view = new RunStore(events, {
    ...(opts.plan ? { plan: opts.plan } : {}),
    taskIds: tasks.map((t) => t.id),
    merged: mergedIds(),
    attempts: config.attempts,
    reviewers: reviewerList,
    customReviewers: custom,
  });
  // graph.json: the live graph for other processes (`readRunGraph` in graph-execution/api).
  const graphFile = writeGraphFile(view, ctx.runDir, {
    provider: ctx.provider.name,
    ...(mergeTarget ? { mergeTarget } : {}),
    humanReview: store.state.humanReview === true,
    layers: executionLayers(tasks).map((layer) => layer.map((t) => t.id)),
    parents: Object.fromEntries(tasks.map((t) => [t.id, [...t.dependencies]])),
  });
  const changes = new ChangeTracker(events);
  // After a resume, merged tasks show their stats again from git history.
  for (const id of mergedIds()) {
    const { baseSha, branch } = store.state.tasks[id]!;
    if (baseSha && branch) void changes.seed(id, ctx.repo, baseSha, branch).catch(() => undefined);
  }
  // The fixers' pass ranges are persisted, so their diffs survive a resume.
  const fixNodes = new Set<string>([AGENT_NODE.fixer, AGENT_NODE.gateFixer]);
  const stopFixRanges = [
    events.on("changes:track", ({ nodeId, base }) => {
      if (!fixNodes.has(nodeId)) return;
      void store.update((s) => {
        (s.fixRanges ??= {})[nodeId] = { from: base };
      });
    }),
    events.on("changes:stop", ({ nodeId, to }) => {
      if (!fixNodes.has(nodeId) || !to) return;
      void store.update((s) => {
        const range = s.fixRanges?.[nodeId];
        if (range) range.to = to;
      });
    }),
  ];
  for (const [id, range] of Object.entries(store.state.fixRanges ?? {})) {
    if (range.to) void changes.seed(id, ctx.repo, range.from, range.to).catch(() => undefined);
  }
  let controller = new AbortController();
  let last: PassOutcome;
  let log = opts.log ?? ((line: string) => console.log(line));
  const summaries = startFailureSummaries({
    events,
    view,
    provider,
    model: opts.model,
    runDir: ctx.runDir,
    logsDir,
    log: (line) => log(line),
    title: nodeTitle,
    taskContent: (nodeId) => tasks.find((t) => t.id === nodeId)?.content,
  });
  // The last review round's reports, for the summary of a run that aborts later.
  let lastReports: Report[] = [];
  const stopReports = events.on("review:end", ({ reports }) => (lastReports = reports));
  let ui: UiHandle | undefined;
  /** Per worktree, what was already dirty when its agent started (setup or validation output), for `checkAgent`. */
  const dirtyAtStart = new Map<string, string[]>();

  const runEnd = (
    exitCode: number,
    reports: Report[],
    err?: unknown,
    merge?: TargetMerge,
    human?: RunEnd["human"],
  ): void =>
    events.emit("run:end", {
      ...(merge ? { merge } : {}),
      ...(human ? { human } : {}),
      ...(loopStops.length > 0 ? { loopStops: [...loopStops] } : {}),
      ...(custom ? { reviewerNames: Object.fromEntries(reviewers.map((r) => [r.id, r.name])) } : {}),
      runId: ctx.runId,
      branch: integrationBranch,
      exitCode,
      reports,
      fixPasses: config.fixPasses,
      runDir: ctx.runDir,
      ...(err === undefined
        ? {}
        : {
            abort: {
              step: err instanceof AbortRunError ? err.step : "run",
              message: err instanceof Error ? err.message : String(err),
              hint: err instanceof AbortRunError ? err.hint : resumeCommand(ctx.runId),
            },
          }),
    });

  try {
    ui = await opts.ui?.({
      events,
      changes,
      layers: executionLayers(tasks).map((layer) => layer.map((t) => t.id)),
      parents: Object.fromEntries(tasks.map((t) => [t.id, t.dependencies])),
      ...(mergeTarget ? { mergeTarget } : {}),
      merged: mergedIds(),
      attempts: config.attempts,
      reviewers: reviewerList,
      customReviewers: custom,
      runId: ctx.runId,
      provider: ctx.provider.name,
      logsDir,
      store: view,
      ...(opts.retry ? { retry: opts.retry } : {}),
      runDir: ctx.runDir,
      repo: ctx.repo,
      humanReview: store.state.humanReview,
      getTasks: () => tasks,
      ...(advisors ? { advisors } : {}),
    });
    if (ui) log = ui.log;
    if (store.state.escalation && !escalating) log("escalation needs a retry hub (the web view) to resolve decisions; running without escalation");

    for (;;) {
      last = await pass();
      const nodes =
        opts.retry && opts.retryFailures !== false && !(last.error instanceof InterruptedError) ? await retryTargets(last) : [];
      if (!opts.retry || nodes.length === 0) break;
      const hub = opts.retry;
      // Merging what was done so far is offered when the result can still go to the starting branch.
      const canMerge = mergeTarget !== undefined && last.merge === undefined;
      events.emit("retry:available", { nodes, merge: canMerge });
      const quit = (): void => hub.quit();
      process.on("SIGINT", quit);
      process.on("SIGTERM", quit);
      opts.signal?.addEventListener("abort", quit, { once: true });
      if (opts.signal?.aborted) quit();
      let id: string | undefined;
      let merged = false;
      try {
        for (;;) {
          const choice = await hub.wait(nodes, canMerge);
          if (choice && "merge" in choice) {
            events.emit("retry:available", { nodes: [], merge: false });
            const outcome = await mergeUnfinished(last);
            if (outcome.merge?.ok) {
              last = outcome;
              merged = true;
              break;
            }
            // Not applied (the reason is in the summary): the choice stays open.
            events.emit("retry:available", { nodes, merge: canMerge });
            continue;
          }
          id = choice?.retry;
          break;
        }
      } finally {
        process.off("SIGINT", quit);
        process.off("SIGTERM", quit);
        opts.signal?.removeEventListener("abort", quit);
      }
      if (merged || id === undefined) {
        events.emit("retry:available", { nodes: [] });
        break;
      }
      await prepareRetry(id);
      log(`retrying ${nodeTitle(id)}`);
      events.emit("run:restart", { nodeId: id });
    }
    // Failure summaries still under way finish first, so the final output has them.
    await summaries.drain();
    const status = endStatus(last);
    await store.update((s) => {
      s.status = status;
    });
    if (status === "applied" || status === "done") {
      try {
        for (const branch of await listBranches(ctx.repo, `graph-task/${ctx.runId}/`)) {
          await deleteBranchIfPresent(ctx.repo, branch);
        }
        log(`task branches deleted; the result is on ${integrationBranch}`);
      } catch (err) {
        log(`warning: could not delete task branches: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The terminal is restored before the abort message, so the shell is usable and the message readable.
    await ui?.stop();
    if (last.error !== undefined) {
      await abortRun(last.error, { store, log });
      return { exitCode: await finish("aborted", ctx), state: store };
    }
    return { exitCode: last.exitCode as ExitCode, state: store };
  } finally {
    stopAdvisorsOnResolve?.();
    await advisors?.stopAll().catch(() => undefined);
    await ui?.stop();
    summaries.stop();
    await graphFile.stop();
    view.dispose();
    stopReports();
    for (const off of stopFixRanges) off();
    changes.dispose();
    stopLogs();
  }

  /** One run of the graph and the review phase; never throws, an error ends it as `{ error }`. */
  async function pass(): Promise<PassOutcome> {
    controller = new AbortController();
    const mine = controller;
    let offResolution: (() => void) | undefined;
    const abort = (): void =>
      mine.abort(new InterruptedError("the run was interrupted", { step: "run", hint: resumeCommand(ctx.runId) }));
    // The single Ctrl+C / SIGTERM handler: aborting the shared signal kills running agents (PRD §7.7).
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    try {
      events.emit("phase:change", { phase: "tasks" });
      for (const [taskId, t] of Object.entries(store.state.tasks)) {
        if (t.resumed) events.emit("node:resumed", { taskId, origin: t.resumed });
      }
      // An escalated task whose escalation is no longer open has nothing to wait for: it runs again.
      const openNodes = new Set(store.state.escalations.filter((e) => e.status === "open").map((e) => e.node));
      const stale = Object.entries(store.state.tasks).filter(([id, t]) => t.status === "escalated" && !openNodes.has(id));
      if (stale.length > 0) {
        await store.update((s) => {
          for (const [id] of stale) s.tasks[id] = { status: "pending", attempts: 0 };
        });
        for (const [id] of stale) {
          log(`task ${id}: escalated without an open escalation; running it again`);
        }
      }
      // A resumed run goes back to the wait of the escalations still open.
      if (escalating) {
        for (const record of await openEscalations(ctx.runDir)) {
          if (store.state.tasks[record.node]?.status !== "escalated") continue;
          events.emit("task:status", { taskId: record.node, status: "escalated" });
          events.emit("escalation:open", { id: record.id, node: record.node, source: record.source });
          log(`task ${record.node}: waiting for a decision on ${record.id}: ${record.reason}`);
        }
      }
      const hub = opts.retry;
      pendingUpdates.length = 0;
      offResolution = escalating && hub ? hub.onResolution((raw) => handleResolution(raw, mine)) : undefined;
      let review: ReviewPhaseResult;
      // A resolution of the fixer's escalation that requeues tasks brings the run back here, then to a new review.
      for (let restarted = false; ; restarted = true) {
        if (restarted) events.emit("phase:change", { phase: "tasks" });
        const merged = mergedIds();
        const remaining = tasks.filter((t) => !merged.includes(t.id));
        await runGraph({
          tasks: remaining,
          merged,
          escalated: remaining.filter((t) => store.state.tasks[t.id]!.status === "escalated").map((t) => t.id),
          concurrency: opts.concurrency ?? config.concurrency ?? DEFAULT_CONCURRENCY,
          controller: mine,
          runTask,
          ...(escalating
            ? {
                escalation: {
                  isEscalation: (err: unknown) => err instanceof EscalatedError,
                  next: () =>
                    pendingUpdates.length > 0
                      ? Promise.resolve(pendingUpdates.shift())
                      : hub
                        ? hub.waitResolution()
                        : Promise.resolve(undefined),
                  interrupted: () =>
                    new InterruptedError("the run was interrupted while waiting for a decision", {
                      step: "escalation",
                      hint: resumeCommand(ctx.runId),
                    }),
                },
              }
            : {}),
          onEvent: (event) => {
            const taskId = event.task.id;
            if (event.type === "task:start") events.emit("task:start", { taskId });
            else if (event.type === "task:merged") {
              events.emit("task:merged", { taskId, mergeCommit: store.state.tasks[taskId]!.mergeCommit! });
            } else if (event.type === "task:failed") events.emit("task:failed", { taskId, error: event.error });
          },
        });
        log(`all ${tasks.length} task(s) merged into ${integrationBranch}`);
        // Tasks requeued while the review phase was at a fix pass (a resolution applied while the run was stopped):
        // the review starts over at that round, with a fresh fix budget, as a live resolution does.
        if (remaining.length > 0 && store.state.review.phase === "fix") {
          const { round, humanRound } = store.state.review;
          await store.update((s) => {
            s.review = { phase: "validate", round, validationRounds: 0, reports: {}, humanRound, budgetBase: round, autoEscalations: 0 };
          });
        }
        if (store.state.humanReview && !hub) log("humanReview needs the web view; applying without a human review");
        const reviewers = await readRunReviewers(ctx.runDir);
        // Reviewers with their own provider (checked at startup) run on it, wrapped like the run's.
        const providers: Record<string, Provider> = {};
        for (const name of new Set(reviewers.flatMap((r) => (r.provider && r.provider !== ctx.provider.name ? [r.provider] : [])))) {
          providers[name] = wrap(await getProvider(name, ctx.repo));
        }
        try {
          review = await runReviewPhase({
            provider,
            providers,
            config,
            repo: ctx.repo,
            runDir: ctx.runDir,
            integrationWorktree,
            integrationBranch,
            startingCommit: ctx.startingCommit,
            specPath: opts.specPath,
            tasksDir: opts.tasksDir,
            signal: mine.signal,
            hint: resumeCommand(ctx.runId),
            model: opts.model,
            log,
            withLock: withMergeLock,
            events,
            reviewers,
            ...(store.state.humanReview && hub ? { human: { wait: () => hub.waitReview() } } : {}),
            ...(escalating && hub ? { escalation: fixerEscalation(hub) } : {}),
            progress: store.state.review,
            onProgress: (progress) =>
              store.update((s) => {
                s.review = structuredClone(progress);
              }),
            // Only a resumed run marks its reports (KAN-97); a fresh run has nothing to compare with.
            onReportOrigin: (reviewerId, origin) => {
              if (store.state.resumedAt === undefined) return Promise.resolve();
              events.emit("node:resumed", { reviewerId, origin });
              return store.update((s) => {
                s.reportsResumed = { ...s.reportsResumed, [reviewerId]: origin };
              });
            },
          });
        } catch (err) {
          // A resolution of the fixer's escalation requeued tasks: run them, then the review again.
          if (err instanceof RestartTasksError) continue;
          throw err;
        }
        break;
      }
      const dropped = review.human?.decision === "drop";
      const finished = await withMergeLock(() =>
        finish(review.exitCode === EXIT_SUCCESS || review.human ? "success" : "exhausted", ctx),
      );
      // A dropped result ends with the review's own code (1 when findings were open), worktrees removed all the same.
      const exitCode = dropped ? review.exitCode : finished;
      if (finished === EXIT_SUCCESS) log(`worktrees removed; the result is on ${integrationBranch}`);
      const merge =
        !dropped && exitCode === EXIT_SUCCESS && mergeTarget
          ? await mergeResult(mergeTarget, codeReviewSkipped(review.reports))
          : undefined;
      if (!merge) events.emit("merge:status", { status: "skipped" });
      const human = review.human && { decision: review.human.decision, openFindings: review.human.openFindings };
      // The user wanted the result applied and it was refused or rolled back: an abort, resumable to retry the apply.
      if (merge !== undefined && !merge.ok && !codeReviewSkipped(review.reports)) {
        const err = new AbortRunError(`not applied to ${merge.target}: ${merge.reason ?? "unknown reason"}`, {
          step: `apply to ${merge.target}`,
          hint: resumeCommand(ctx.runId),
        });
        runEnd(EXIT_ABORT, review.reports, err, merge, human);
        return { exitCode: EXIT_ABORT, error: err, merge };
      }
      runEnd(
        exitCode,
        review.reports,
        undefined,
        merge,
        review.human && { decision: review.human.decision, openFindings: review.human.openFindings },
      );
      return { exitCode, ...(merge ? { merge } : {}), ...(dropped ? { dropped } : {}) };
    } catch (err) {
      runEnd(exitCodeFor(err), lastReports, err);
      await store.save();
      return { exitCode: exitCodeFor(err), error: err };
    } finally {
      offResolution?.();
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
      opts.signal?.removeEventListener("abort", abort);
    }
  }

  /**
   * Applies one submitted resolution (the hub hands them over one at a time), checked against the task set at this
   * moment. `abort` ends the run like Ctrl+C, as `aborted`; otherwise the scheduler gets the graph update.
   */
  async function handleResolution(raw: unknown, mine: AbortController): Promise<ResolveResult> {
    let applied: Awaited<ReturnType<typeof applyResolution>>;
    try {
      applied = await applyResolution(ctx.runDir, store, tasks, raw);
    } catch (err) {
      if (err instanceof ResolutionError) return { ok: false, status: err.status, code: err.code, message: err.message };
      throw err;
    }
    const { resolution, update, changed } = applied;
    const ids = [...new Set(resolution.escalationIds)];
    events.emit("escalation:resolved", { ids, action: resolution.action });
    log(`${ids.join(", ")}: resolved (${resolution.action})`);
    const records = (await loadEscalations(ctx.runDir)).filter((r) => ids.includes(r.id));
    // An abort of the live tester's or the review's escalation ends only the review (exhausted); the phase waits for it.
    if (resolution.action === "abort" && !isReviewAbort(resolution, records)) {
      mine.abort(new ResolutionAbortError("aborted by a resolution", { step: "escalation", hint: "" }));
      return { ok: true, requeued: [] };
    }
    const fixer = records.filter((r) => isFixerNode(r.node));
    if (fixer.length > 0) {
      // Every task is merged by then: only reopened or added tasks can change, and they send the run back to them.
      fixerChoice =
        (resolution.reopen ?? []).length > 0 || (resolution.addTasks ?? []).length > 0
          ? { action: "change" }
          : { action: "continue", decision: decisionSection({ escalations: fixer, resolution, reopened: false }) };
    }
    tasks = update.tasks;
    const reopened = new Set(resolution.reopen ?? []);
    for (const id of update.requeue) {
      decisions.set(id, {
        escalations: reopened.has(id) ? records : records.filter((r) => r.node === id),
        resolution,
        reopened: reopened.has(id),
      });
    }
    if (changed) await refreshTaskReferences(ctx.runDir, runTasksDir(ctx.runDir));
    events.emit("graph:changed", {
      taskIds: tasks.map((t) => t.id),
      layers: executionLayers(tasks).map((layer) => layer.map((t) => t.id)),
      parents: Object.fromEntries(tasks.map((t) => [t.id, [...t.dependencies]])),
      requeued: [...update.requeue],
    });
    if (!opts.retry!.deliverResolution(update).ok) pendingUpdates.push(update);
    return { ok: true, requeued: [...update.requeue] };
  }

  /** The review phase's side of a fixer escalation: records it and waits for the hub's next resolution. */
  function fixerEscalation(hub: RetryHub): FixerEscalation {
    const announce = (record: EscalationRecord): void => {
      events.emit("escalation:open", {
        id: record.id,
        node: record.node,
        source: record.source,
        ...(record.findings ? { findings: record.findings } : {}),
      });
      log(`fixer: waiting for a decision on ${record.id}: ${record.reason}`);
    };
    /** Saves a review escalation and lists it in the state; the review phase announces it while it waits. */
    const saveReview = async (record: Omit<EscalationRecord, "id">): Promise<EscalationRecord> => {
      const saved = await saveEscalation(ctx.runDir, record);
      await store.update((s) => {
        s.escalations.push({ id: saved.id, node: saved.node, status: "open" });
      });
      return saved;
    };
    return {
      wait: async () => {
        const update = pendingUpdates.length > 0 ? pendingUpdates.shift() : await hub.waitResolution();
        if (!update) return undefined;
        const choice = fixerChoice ?? { action: "continue", decision: [] };
        fixerChoice = undefined;
        return choice;
      },
      record: async (file, attempt, round) => {
        const record = await saveEscalation(ctx.runDir, {
          ...file,
          source: "agent",
          node: FIXER_NODE,
          attempt,
          round,
          createdAt: new Date().toISOString(),
          status: "open",
        });
        await store.update((s) => {
          s.escalations.push({ id: record.id, node: record.node, status: "open" });
        });
        announce(record);
        return record;
      },
      recordTester: (file, round) =>
        saveReview({
          ...file,
          source: "tester",
          node: REVIEW_NODE.tester,
          attempt: 0,
          round,
          findings: file.cases.map(planFindingId),
          createdAt: new Date().toISOString(),
          status: "open",
        }),
      recordReview: (input) =>
        saveReview({
          reason: input.reason,
          evidence: input.evidence,
          questions: input.questions,
          findings: input.findings,
          source: "review",
          node: REVIEW_NODE.review,
          attempt: 0,
          round: input.round,
          autoEscalation: input.autoEscalation,
          createdAt: new Date().toISOString(),
          status: "open",
        }),
      next: async () => {
        if (pendingUpdates.length > 0) {
          pendingUpdates.shift();
          return true;
        }
        return (await hub.waitResolution()) !== undefined;
      },
      open: async () => {
        const record = (await openEscalations(ctx.runDir)).find((r) => isFixerNode(r.node));
        if (record) announce(record);
        return record;
      },
      resolved: async (round) => {
        // The latest fixer escalation of this round, when a `continue` resolved it (a `change` restarts the review).
        const record = (await loadEscalations(ctx.runDir))
          .filter((r) => isFixerNode(r.node) && r.round === round)
          .sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)))[0];
        if (record?.status !== "resolved") return undefined;
        const parsed = resolutionSchema.safeParse(record.resolution);
        if (!parsed.success || parsed.data.action !== "continue") return undefined;
        const resolution = parsed.data;
        const escalations = (await loadEscalations(ctx.runDir)).filter(
          (r) => isFixerNode(r.node) && resolution.escalationIds.includes(r.id),
        );
        log(`fixer: rerunning with the decision on ${record.id}`);
        return decisionSection({ escalations, resolution, reopened: false });
      },
    };
  }

  /** After a resume: the pending tasks an earlier resolution requeued get their `## Decision` section again. */
  async function rememberDecisions(): Promise<void> {
    const records = await loadEscalations(ctx.runDir);
    for (const record of records) {
      if (record.status !== "resolved") continue;
      const parsed = resolutionSchema.safeParse(record.resolution);
      if (!parsed.success || parsed.data.action === "abort") continue;
      const resolution = parsed.data;
      const all = records.filter((r) => resolution.escalationIds.includes(r.id));
      const reopened = new Set(resolution.reopen ?? []);
      for (const id of [record.node, ...reopened]) {
        if (store.state.tasks[id]?.status !== "pending") continue;
        decisions.set(id, { escalations: reopened.has(id) ? all : [record], resolution, reopened: reopened.has(id) });
      }
    }
  }

  /** The failed nodes a retry can fix, given where the review phase stopped. */
  async function retryTargets(outcome: PassOutcome): Promise<string[]> {
    const { review } = store.state;
    const targets: string[] = [];
    for (const id of failedNodeIds(view.getState())) {
      const reviewer = reviewers.find((r) => reviewerNode(r.id) === id);
      if (reviewer) {
        // After the result was applied to the starting branch, a second apply would conflict.
        if (outcome.merge?.ok) continue;
        if (review.phase !== "review" && review.phase !== "done") continue;
        // Only a reviewer that gave up (or left no report) is retried; a valid report is the reviewer's answer.
        const report = await readReport(reviewReportPath(ctx.runDir, review.round, reviewer.id), review.round, reviewer.id);
        if (report && !(report.notes ?? []).some((n) => n.startsWith(notPerformed(reviewer)))) continue;
      } else if (id === GATE_NODE || id === AGENT_NODE.gateFixer) {
        if (review.phase !== "validate") continue;
      } else if (id === AGENT_NODE.fixer) {
        if (review.phase !== "fix") continue;
        // An escalated fixer waits for a decision, not a retry.
        if (store.state.escalations.some((e) => isFixerNode(e.node) && e.status === "open")) continue;
      }
      targets.push(id);
    }
    return targets;
  }

  /**
   * The user chose to take the run's result as it is after a failure: applies `graph/<run-id>` (the tasks merged so
   * far and any fixes) to the starting branch like a clean run's last step, and shows it in the final summary. The
   * run keeps its failure exit code and its worktrees, so it can still be resumed.
   */
  async function mergeUnfinished(outcome: PassOutcome): Promise<PassOutcome> {
    const merge = await withMergeLock(() => mergeResult(mergeTarget!, false));
    runEnd(outcome.exitCode, lastReports, outcome.error, merge);
    return { ...outcome, merge };
  }

  /** Brings the state back in line with git and resets the budget of the retried node, as `--resume` would. */
  async function prepareRetry(nodeId: string): Promise<void> {
    await reconcile(store.state, ctx.repo, ctx.runDir);
    const { review } = store.state;
    if (nodeId === GATE_NODE || nodeId === AGENT_NODE.gateFixer || nodeId === AGENT_NODE.fixer) {
      review.validationRounds = 0;
    } else {
      const reviewer = reviewers.find((r) => reviewerNode(r.id) === nodeId);
      if (!reviewer) {
        await store.save();
        return;
      }
      await rm(reviewReportPath(ctx.runDir, review.round, reviewer.id), { force: true });
      const reports = { ...review.reports };
      delete reports[reviewer.id];
      store.state.review = {
        phase: "review",
        round: review.round,
        validationRounds: 0,
        reports,
        humanRound: review.humanRound,
        budgetBase: review.budgetBase,
        autoEscalations: review.autoEscalations,
      };
    }
    await store.save();
  }

  /**
   * The final step of a clean run: applies `graph/<run-id>` to the branch the run started from, in the user's own
   * checkout, as uncommitted changes, and collects them for the summary. Not done when the code review was not
   * performed: an unreviewed result stays on its branch for the user to look at first.
   */
  async function mergeResult(target: string, unreviewed: boolean): Promise<TargetMerge> {
    const none = { target, files: [], commits: [] };
    if (unreviewed) {
      events.emit("merge:status", { status: "skipped" });
      log(`not applying to ${target}: the code review was not performed`);
      return { ...none, ok: false, reason: "the code review was not performed; look at the branch before merging it" };
    }
    events.emit("merge:status", { status: "running" });
    log(`applying ${integrationBranch} to ${target} as uncommitted changes`);
    const commits = await commitLines(ctx.repo, "HEAD", integrationBranch);
    const result = await applyToCheckout(ctx.repo, target, integrationBranch);
    if (!result.ok) {
      events.emit("merge:status", { status: "failed" });
      log(`not applied to ${target}: ${result.reason}`);
      return { ...none, ok: false, reason: result.reason };
    }
    events.emit("merge:status", { status: "done" });
    const conflicted = result.conflicts.length > 0 ? `, ${result.conflicts.length} with conflicts to resolve` : "";
    const kept = result.backup ? "; your uncommitted changes were kept and merged in (backup in git stash list)" : "";
    log(`applied to ${target}: ${result.files.length} file(s) changed${conflicted}, nothing committed${kept}`);
    return { ...none, ok: true, files: result.files, conflicts: result.conflicts, backup: result.backup, commits };
  }

  async function runTask(task: Task): Promise<void> {
    try {
      // A resumed `merging` task already passed its gates: only the merge is left.
      if (store.state.tasks[task.id]!.status === "merging") {
        events.emit("task:status", { taskId: task.id, status: "merging" });
        await mergeTask(task);
      } else await attemptAndMerge(task);
    } catch (err) {
      // An interrupted task keeps its `running` status; resume reconciles it (PRD §7.8). An escalated one stays
      // `escalated`: its branch of the graph waits for a resolution.
      if (!(err instanceof InterruptedError) && !(err instanceof EscalatedError)) {
        await store.update((s) => {
          s.tasks[task.id]!.status = "failed";
        });
        // Keep the last attempt's diff viewable after its worktree is cleaned up.
        const branch = store.state.tasks[task.id]!.branch;
        if (branch) events.emit("changes:stop", { nodeId: task.id, repo: ctx.repo, to: branch });
      }
      throw err;
    }
  }

  async function attemptAndMerge(task: Task): Promise<void> {
    const signal = controller.signal;
    const step = `task ${task.id}`;
    if (signal.aborted) throw new InterruptedError(`${step} was interrupted`, { step, hint: resumeCommand(ctx.runId) });

    const branch = taskBranchName(ctx.runId, task.id);
    /**
     * Attempts used up before a resume (PRD §7.8): a task killed during attempt N redoes attempt N, so N - 1 attempts
     * are spent and only the rest of the budget is left. A fresh or failed task starts at 0.
     */
    const priorAttempts = Math.max(0, store.state.tasks[task.id]!.attempts - 1);
    const worktreeFor = (attempt: number): string =>
      path.join(worktreesDir, `task-${task.id}-a${priorAttempts + attempt}`);
    let base = "";
    let previousFailure: AttemptFailure | undefined;
    const inboxFor = (attempt: number): string | undefined =>
      escalating ? inboxPath(ctx.runDir, task.id, priorAttempts + attempt) : undefined;

    await withRetries({
      attempts: Math.max(1, config.attempts - priorAttempts),
      label: step,
      hint: resumeCommand(ctx.runId),
      signal,
      onAttempt: async (attempt, previous) => {
        previousFailure = previous;
        if (previous) {
          events.emit("changes:reset", { nodeId: task.id });
          log(`task ${task.id}: ${previous.message}; retry ${priorAttempts + attempt}/${config.attempts}`);
          events.emit("task:retry", {
            taskId: task.id,
            attempt: priorAttempts + attempt,
            attempts: config.attempts,
            reason: previous,
          });
        } else log(`task ${task.id}: running`);
        await store.update((s) => {
          Object.assign(s.tasks[task.id]!, {
            status: "running",
            attempts: priorAttempts + attempt,
            branch,
            worktree: worktreeFor(attempt),
          });
        });
      },
      prepare: async (attempt) => {
        await withMergeLock(async () => {
          // A retry starts from a fresh worktree: drop the previous attempt's and cut the branch again.
          if (attempt > 1) await removeWorktreeIfPresent(ctx.repo, worktreeFor(attempt - 1));
          await removeWorktreeIfPresent(ctx.repo, worktreeFor(attempt));
          // Cut from the integration HEAD now, so the task sees everything merged before it started (PRD story 3).
          base = await currentHead(integrationWorktree);
          await addWorktree(ctx.repo, worktreeFor(attempt), branch, base);
        });
        await store.update((s) => {
          s.tasks[task.id]!.baseSha = base;
        });
        await runSetup(task, worktreeFor(attempt), signal);
      },
      execute: async (attempt) => {
        const escalationFile = inboxFor(attempt);
        // A file left by an earlier, killed run of this attempt must not count as this run's escalation.
        if (escalationFile) await removeInbox(escalationFile);
        const decided = decisions.get(task.id);
        const prompt = taskPrompt(task, {
          references,
          previous: previousFailure,
          ...(escalationFile ? { escalationFile } : {}),
          ...(decided ? { decision: decisionSection(decided) } : {}),
        });
        return runAgent(task, prompt, worktreeFor(attempt), base, signal, escalationFile);
      },
      check: async (exitCode, attempt) => {
        const escalationFile = inboxFor(attempt);
        if (escalationFile) {
          const inbox = await readInbox(escalationFile);
          if (inbox.kind === "invalid") {
            await removeInbox(escalationFile);
            return { ok: false, reason: { class: "bad_escalation", message: `escalation file is invalid: ${inbox.message}` } };
          }
          if (inbox.kind === "valid") {
            await removeInbox(escalationFile);
            await escalate(task, inbox.file, "agent", priorAttempts + attempt, worktreeFor(attempt));
          }
        }
        return checkAgent(task, exitCode, worktreeFor(attempt), base);
      },
    });

    await validate(task, store.state.tasks[task.id]!.worktree!, signal);
    await store.update((s) => {
      s.tasks[task.id]!.status = "merging";
    });
    events.emit("task:status", { taskId: task.id, status: "merging" });
    await mergeTask(task);
  }

  /** Merges the task's branch into the integration worktree behind the merge lock, then drops its worktree. */
  async function mergeTask(task: Task): Promise<void> {
    const signal = controller.signal;
    const step = `task ${task.id}`;
    const branch = store.state.tasks[task.id]!.branch ?? taskBranchName(ctx.runId, task.id);
    const worktree = store.state.tasks[task.id]!.worktree;
    await withMergeLock(async () => {
      const message = `Merge task ${task.id}`;
      const result = await merge(integrationWorktree, branch, message);
      // Conflicts go to the resolver agent (PRD §7.3) inside this same critical section.
      const mergeCommit = result.ok
        ? await currentHead(integrationWorktree)
        : await resolveConflicts({
            provider,
            integrationWorktree,
            branch,
            files: result.conflicted,
            message,
            label: task.id,
            step,
            hint: resumeCommand(ctx.runId),
            signal,
            attempts: config.attempts,
            model: opts.model,
            log,
          });
      await store.update((s) => {
        Object.assign(s.tasks[task.id]!, { status: "merged", mergeCommit });
      });
      // The branch outlives the worktree: the finished task's diff comes from git history.
      events.emit("changes:stop", { nodeId: task.id, repo: ctx.repo, to: branch });
      // The task is merged: a worktree git cannot remove (e.g. a path too long for Windows) must not fail it.
      if (worktree) await removeWorktreeIfPresent(ctx.repo, worktree);
    });
    if (worktree) {
      await store.update((s) => {
        delete s.tasks[task.id]!.worktree;
      });
    }
    log(`task ${task.id}: merged`);
  }

  async function runAgent(
    task: Task,
    prompt: string,
    cwd: string,
    base: string,
    signal: AbortSignal,
    escalationFile?: string,
  ): Promise<number> {
    dirtyAtStart.set(cwd, await dirtyPaths(cwd));
    events.emit("changes:track", { nodeId: task.id, worktree: cwd, base, exclude: dirtyAtStart.get(cwd) });
    const agent = provider.run({
      role: "task",
      prompt,
      cwd,
      signal,
      model: opts.model,
      label: task.id,
      ...(escalationFile ? { escalationFile } : {}),
    });
    const forward = async (): Promise<void> => {
      for await (const event of agent.events) {
        if (event.type === "output") log(`[${task.id}] ${event.text.trimEnd()}`);
      }
    };
    try {
      const [, { exitCode }] = await Promise.all([forward(), agent.done]);
      return exitCode;
    } finally {
      events.emit("changes:stop", { nodeId: task.id });
    }
  }

  /**
   * A task agent succeeds only with a clean exit and a new commit on top of `base`. What a cleanly finished agent left
   * uncommitted is committed for it first, so only an agent that produced nothing at all fails with `no_commit`.
   */
  async function checkAgent(task: Task, exitCode: number, cwd: string, base: string): Promise<CheckResult<undefined>> {
    if (exitCode !== 0) return { ok: false, reason: { class: "crash", message: `agent exited with code ${exitCode}` } };
    if (await commitLeftovers(cwd, `Task ${task.id}: changes the agent left uncommitted`, dirtyAtStart.get(cwd))) {
      log(`task ${task.id}: committed changes the agent left uncommitted`);
    }
    if (!(await hasNewCommit(cwd, base))) {
      return { ok: false, reason: { class: "no_commit", message: "the agent made no commit" } };
    }
    return { ok: true, value: undefined };
  }

  /**
   * Opens escalation `E<n>` for `task`: saves the record, marks the task `escalated` (its commits stay on its branch,
   * nothing is merged), removes the attempt's worktree and throws `EscalatedError`, which pauses the task's branch of
   * the graph.
   */
  async function escalate(
    task: Task,
    file: EscalationFile,
    source: EscalationRecord["source"],
    attempt: number,
    worktree: string | undefined,
  ): Promise<never> {
    const branch = store.state.tasks[task.id]!.branch;
    const record = await saveEscalation(ctx.runDir, {
      ...file,
      source,
      node: task.id,
      attempt,
      createdAt: new Date().toISOString(),
      status: "open",
      ...(branch ? { branch } : {}),
    });
    await withMergeLock(async () => {
      if (worktree) await removeWorktreeIfPresent(ctx.repo, worktree);
    });
    await store.update((s) => {
      const t = s.tasks[task.id]!;
      t.status = "escalated";
      delete t.worktree;
      s.escalations.push({ id: record.id, node: task.id, status: "open" });
    });
    // Keep the escalated attempt's diff viewable after its worktree is gone.
    if (branch) events.emit("changes:stop", { nodeId: task.id, repo: ctx.repo, to: branch });
    events.emit("escalation:open", { id: record.id, node: task.id, source });
    events.emit("task:status", { taskId: task.id, status: "escalated" });
    log(`task ${task.id}: escalated (${record.id}): ${record.reason}`);
    throw new EscalatedError(record);
  }

  function interrupted(step: string): InterruptedError {
    return new InterruptedError(`${step} was interrupted`, { step, hint: resumeCommand(ctx.runId) });
  }

  /** Runs the config's `setup` commands once in a new task worktree, before the agent starts (PRD §9). */
  async function runSetup(task: Task, worktree: string, signal: AbortSignal): Promise<void> {
    if (config.setup.length === 0) return;
    const step = `task ${task.id}`;
    log(`task ${task.id}: running setup`);
    const result = await runCommands(config.setup, worktree, signal);
    if (signal.aborted) throw interrupted(step);
    if (!result.ok) {
      log(result.output);
      throw new AbortRunError(`setup command \`${result.command}\` failed with exit code ${result.exitCode}`, {
        step,
        hint: resumeCommand(ctx.runId),
      });
    }
  }

  /**
   * The validation gate (PRD §7.4): runs the task's commands (its override, else `config.validate`) in its worktree.
   * Failing output goes back to the task agent for up to `validationRounds` fix rounds; each fix round has its own
   * retries, separate from the task's attempts. With `validateAt: "end"` no task is validated on its own.
   */
  async function validate(task: Task, worktree: string, signal: AbortSignal): Promise<void> {
    if (config.validateAt === "end") return;
    const commands = task.validate === false ? [] : (task.validate ?? config.validate);
    if (commands.length === 0) return;
    const step = `task ${task.id}`;
    const hint = resumeCommand(ctx.runId);
    await store.update((s) => {
      s.tasks[task.id]!.status = "validating";
    });
    events.emit("task:status", { taskId: task.id, status: "validating" });

    const rounds = config.validationRounds;
    for (let round = 1; ; round++) {
      log(round === 1 ? `task ${task.id}: validating` : `task ${task.id}: validating again after fix round ${round - 1}/${rounds}`);
      const result = await runCommands(commands, worktree, signal, { parallel: config.validateParallel });
      if (signal.aborted) throw interrupted(step);
      if (result.ok) {
        if (round > 1) log(`task ${task.id}: validation passed after ${round - 1} fix round(s)`);
        return;
      }
      const failure = `\`${result.command}\` failed with exit code ${result.exitCode}`;
      const where = await writeValidationLog(logsDir, `${logFileName(task.id).replace(/\.log$/, "")}-validate-${round}`, result);
      log(`task ${task.id}: validation failed: ${where}`);
      if (round > rounds) {
        if (!escalating) {
          throw new AbortRunError(`validation failed after ${rounds} rounds: ${failure}`, { step, hint });
        }
        await escalate(
          task,
          {
            reason: `validation still fails after ${rounds} fix rounds`,
            evidence: [`${failure}`, "Output (tail):", result.output.trimEnd().slice(-4000)].join("\n"),
            questions: [{ id: "q1", question: `How should task ${task.id} proceed?` }],
          },
          "validation",
          store.state.tasks[task.id]!.attempts,
          worktree,
        );
      }
      log(`task ${task.id}: sent back to the agent to fix it (fix round ${round}/${rounds})`);
      events.emit("task:status", { taskId: task.id, status: "fixing", round, rounds });

      let before = "";
      await withRetries({
        attempts: config.attempts,
        label: `${step} fix round ${round}`,
        hint,
        signal,
        onAttempt: (attempt, previous) => {
          if (previous) log(`task ${task.id}: ${previous.message}; fix round ${round} retry ${attempt}/${config.attempts}`);
        },
        // Fix rounds stay in the task's worktree; a retry drops whatever the failed fix attempt left behind.
        prepare: async (attempt) => {
          if (attempt === 1) before = await currentHead(worktree);
          else await resetHard(worktree, before);
        },
        execute: () => runAgent(task, validationFixPrompt(task, result, references), worktree, store.state.tasks[task.id]!.baseSha ?? before, signal),
        check: (exitCode) => checkAgent(task, exitCode, worktree, before),
      });
      events.emit("task:status", { taskId: task.id, status: "validating", round, rounds });
    }
  }
}

/** Wraps `provider` so every agent's output is also emitted as an `output` event under the agent's label. */
export function teeOutput(provider: Provider, events: RunEmitter): Provider {
  return {
    name: provider.name,
    ...(provider.interactive ? { interactive: (o: InteractiveOptions) => provider.interactive!(o) } : {}),
    run(opts): AgentRun {
      const agent = provider.run(opts);
      async function* tee(): AsyncGenerator<AgentEvent> {
        for await (const event of agent.events) {
          if (event.type === "output") events.emit("output", { label: opts.label, text: event.text });
          yield event;
        }
      }
      return { events: tee(), done: agent.done };
    },
  };
}
