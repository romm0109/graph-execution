import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type FixerOptions, type FixerResult, fixerLabel, fixerSummaryPath, runFixer } from "../agents/fixer.js";
import type { AttemptFailure } from "../agents/retry.js";
import { reviewerLabel, reviewReportPath, reviewStep, runCodeReviewer } from "../agents/reviewer.js";
import { runLiveTester } from "../agents/tester.js";
import type { Config } from "../config/config.js";
import { RM_RETRY } from "../git/git.js";
import type { MergeLock } from "../git/mutex.js";
import type { Provider } from "../providers/types.js";
import { type PhaseChange, phaseLabel, type ReviewAgent, type RunEmitter } from "../runner/events.js";
import { AGENT_NODE } from "../runner/nodes.js";
import {
  AbortRunError,
  EscalatedError,
  EXIT_REVIEW_FAILED,
  EXIT_SUCCESS,
  type ExitCode,
  InterruptedError,
  RestartTasksError,
  RetriesExhaustedError,
} from "../state/errors.js";
import { inboxPath, loadEscalations, readInbox, removeInbox } from "../escalation/store.js";
import {
  type EscalationFile,
  type EscalationRecord,
  nodeLabel,
  REVIEW_NODE,
  type TesterEscalationFile,
  testerEscalationFileSchema,
} from "../escalation/schema.js";
import { decisionSection, resolutionSchema } from "../escalation/resolve.js";
import { loadWaivers, type Waiver, waivedIds } from "../escalation/waivers.js";
import type { TestPlan } from "../graph/testPlan.js";
import type { ReviewChoice } from "../runner/retry-hub.js";
import { initialReviewState, type ReviewState } from "../state/state.js";
import { writeValidationLog } from "../validate/commands.js";
import { buildReviewerContext, repoText } from "./context.js";
import { allComments, applyCommentVerdicts, type Comment, commentFindingId, liveCheckCases, openComments, startHumanRound } from "./human.js";
import {
  applyReviewerRules,
  applyTestPlan,
  applyWaivers,
  restoreEscalated,
  countBySeverity,
  countFixed,
  type Finding,
  readReport,
  openBlocking,
  type Report,
  type ReviewerKind,
  SEVERITIES,
} from "./report.js";
import { BUILTIN_REVIEWERS, notPerformed, type Reviewer, reviewerAgent, stepName } from "./reviewers.js";
import { type ReviewWorkspace, shortHead, singleWorkspace } from "./workspace.js";

export { EXIT_REVIEW_FAILED, readReport };

/** What a resolution of the fixer's escalation decided. */
export type FixerEscalationChoice = { action: "continue"; decision: string[] } | { action: "change" } | { action: "abort" };

/** Lets the review-pass fixer escalate (docs/prd/escalation.md, "The fixer"); the run wires it to its hub. */
export interface FixerEscalation {
  /** The next resolution of the fixer's escalation; `undefined` after a quit. */
  wait(): Promise<FixerEscalationChoice | undefined>;
  /** Saves escalation `E<n>` (node `fixer`) for a valid escalation file written during `attempt`. */
  record(file: EscalationFile, attempt: number, round: number): Promise<EscalationRecord>;
  /** The fixer escalation still open (after a resume), if any; the phase then waits for it first. */
  open?(): Promise<EscalationRecord | undefined>;
  /**
   * After a resume: the `## Decision` lines of round `round`'s fixer escalation when it was resolved with `continue`
   * while the run was stopped (`graph-execution resolve` offline), so the rerun pass keeps the guidance.
   */
  resolved?(round: number): Promise<string[] | undefined>;
  /** Saves `E<n>` (node `@tester`, source `tester`) for the live tester's valid escalation file of round `round`. */
  recordTester?(file: TesterEscalationFile, round: number): Promise<EscalationRecord>;
  /** Saves the engine's own escalation (node `@review`, source `review`) once the fix passes are spent. */
  recordReview?(input: ReviewEscalationInput): Promise<EscalationRecord>;
  /** Waits for the next applied resolution, whichever it resolved; false after a quit. */
  next?(): Promise<boolean>;
}

/** The engine's own escalation when a review's fix passes are spent (docs/prd/test-escalation.md). */
export interface ReviewEscalationInput {
  reason: string;
  evidence: string;
  questions: EscalationFile["questions"];
  findings: string[];
  round: number;
  /** 1 for the review phase's first automatic escalation, 2 for its second. */
  autoEscalation: number;
}

/** At most this many `@review` escalations per review phase; after the last one only `waive` or `abort` are accepted. */
export const MAX_AUTO_ESCALATIONS = 2;

/** What a resolution of a review escalation (`@tester`, `@review`) decided. */
export type ReviewEscalationChoice = { action: "continue"; decision: string[] } | { action: "abort" };

export interface ReviewPhaseOptions {
  provider: Provider;
  /** Providers by name for reviewers with their own `provider`; the run's `provider` otherwise. */
  providers?: Readonly<Record<string, Provider>>;
  config: Config;
  repo: string;
  runDir: string;
  integrationWorktree: string;
  integrationBranch: string;
  startingCommit: string;
  specPath: string;
  tasksDir: string;
  signal: AbortSignal;
  hint: string;
  model?: string;
  log: (line: string) => void;
  /** The run's integration-worktree lock, held by the fixer while it works there. */
  withLock?: MergeLock;
  /** Where to start, saved by a previous process (PRD §7.8); the gate before round 0 when omitted. */
  progress?: ReviewState;
  /** Receives the phase, round, fix pass and agent events for the UI. */
  events?: RunEmitter;
  /** Called with every step change, to persist it before the step's side effects go on. */
  onProgress?: (progress: ReviewState) => Promise<void>;
  /** Each report of a review round: `reused` when an earlier report was kept (after a resume), else `reran`. */
  onReportOrigin?: (reviewerId: string, origin: "reused" | "reran") => Promise<void>;
  /** Set when the review-pass fixer may escalate; never for the gate fixer or the suite's review phases. */
  escalation?: FixerEscalation;
  /** Set when the run pauses for a human review before finishing (state `humanReview`). */
  human?: { wait(): Promise<ReviewChoice | undefined> };
  /** The code reviewer's diff covers only these files; an empty list skips the code reviewer (report: not needed). */
  reviewFiles?: readonly string[];
  /** Ends after the validation gate, without review rounds. */
  validateOnly?: boolean;
  /** The run's enabled reviewers, in order; the built-in code reviewer and live tester when omitted. */
  reviewers?: readonly Reviewer[];
  /** Where each reviewer's `repoFile` is read; `repo` when omitted (the suite's e2e phase: its integration worktree). */
  repoFilesDir?: string;
  /** The multi-repo joint workspace; the integration worktree when omitted. */
  workspace?: ReviewWorkspace;
}

/** The options once the workspace is known: every git and worktree access of the phase goes through it. */
type PhaseOptions = ReviewPhaseOptions & { workspace: ReviewWorkspace };

export interface ReviewPhaseResult {
  exitCode: ExitCode;
  /** The last round's reports: the code reviewer's, then the live tester's. Minors stay in them for the summary. */
  reports: Report[];
  /** Every round's reports, round 0 first. */
  rounds: Report[][];
  /** Informational notes of the last round's reports, e.g. "live test not performed: ...", for the final summary. */
  notes: string[];
  /** Set when the run paused for a human review: what was decided and how many blocker/major findings were open. */
  human?: { decision: "apply" | "drop"; force: boolean; openFindings: number };
}

/**
 * The review phase, run once every task is merged (PRD §7.5, §7.6): the validation gate on the integration worktree,
 * whose failures go to the fixer for up to `validationRounds` rounds, then a review round, then up to `fixPasses` fix passes, each followed by a re-review. A review round runs the code
 * reviewer and the live tester in parallel, each in its own throwaway worktree with its own retries; once both have
 * finished, the integration branch head must be unchanged. A fix pass runs the fixer in the integration worktree,
 * then the validation gate, whose failures go back to the fixer for up to `validationRounds` rounds that do not
 * consume a fix pass. Exit code 0 as soon as a review has no open blocker or major finding (minors never trigger a
 * pass), 1 when the last re-review still has some; branch, worktrees and reports are kept either way.
 * Every step change goes through `onProgress`; given a saved `progress`, the phase continues from that step.
 */
/** Has the run's change tracker follow a fixer agent's edits in the integration worktree. */
const trackChanges = (opts: PhaseOptions, nodeId: string): Pick<FixerOptions, "onAgentStart" | "onAgentEnd"> => ({
  onAgentStart: (worktree, base, exclude) => opts.events?.emit("changes:track", { nodeId, worktree, base, exclude }),
  onAgentEnd: (commit) =>
    opts.events?.emit("changes:stop", commit ? { nodeId, repo: opts.workspace.dir, to: commit } : { nodeId }),
});

export async function runReviewPhase(given: ReviewPhaseOptions): Promise<ReviewPhaseResult> {
  const { log, config } = given;
  const ws =
    given.workspace ??
    singleWorkspace({
      repo: given.repo,
      worktree: given.integrationWorktree,
      branch: given.integrationBranch,
      startingCommit: given.startingCommit,
      repoRoot: given.repoFilesDir ?? given.repo,
      validate: config.validate,
      validateParallel: config.validateParallel,
    });
  const opts: PhaseOptions = { ...given, workspace: ws };
  const reviewers = opts.reviewers ?? BUILTIN_REVIEWERS;
  let progress: ReviewState = { ...initialReviewState(), ...opts.progress };
  const keep = () => ({ humanRound: progress.humanRound, budgetBase: progress.budgetBase });
  /** Saves the next step; `autoEscalations` carries over unless `next` sets it. */
  const save = async (next: Omit<ReviewState, "autoEscalations"> & { autoEscalations?: number }): Promise<void> => {
    progress = { ...next, autoEscalations: next.autoEscalations ?? progress.autoEscalations };
    await opts.onProgress?.(progress);
  };
  const escalation = opts.escalation;
  /** Findings a resolution waived (`reviews/waivers.json`): they never block. Reloaded after every resolution. */
  let waivers: Waiver[] = escalation ? await loadWaivers(opts.runDir) : [];
  let waived = waivedIds(waivers);
  const reloadWaivers = async (): Promise<void> => {
    waivers = await loadWaivers(opts.runDir);
    waived = waivedIds(waivers);
  };
  const blockingOf = (reports: readonly Report[]) => reports.flatMap((r) => openBlocking(r, waived));
  const testerReviewer = reviewers.find((r) => r.type === "tester");

  // Rounds finished before a resume are read back from their reports.
  // A review restarted by an escalation's change validates again at its new round, after the earlier rounds.
  const finished = opts.validateOnly ? 0 : progress.phase === "validate" ? progress.round : progress.phase === "done" || progress.phase === "human" ? progress.round + 1 : progress.round;
  const rounds: Report[][] = [];
  for (let round = 0; round < finished; round++) rounds.push(await loadRound(opts.runDir, round, reviewers));

  let shown: string | undefined;
  const showPhase = (change: PhaseChange): void => {
    if (phaseLabel(change) === shown) return;
    shown = phaseLabel(change);
    opts.events?.emit("phase:change", change);
  };

  for (;;) {
    const { phase, round } = progress;
    const base = progress.budgetBase;
    showPhase(
      phase === "fix"
        ? { phase, round: round - base, fixPasses: config.fixPasses, ...(progress.humanRound > 0 ? { humanRound: progress.humanRound } : {}) }
        : phase === "review"
          ? { phase, round, fixPasses: config.fixPasses }
          : { phase },
    );
    switch (progress.phase) {
      case "validate":
        await gate(opts, progress.validationRounds, (validationRounds) => save({ ...progress, validationRounds }));
        if (opts.validateOnly) {
          // The human review still comes before the single apply (§7.9).
          if (opts.human) await save({ phase: "human", round: 0, validationRounds: 0, reports: {}, humanRound: progress.humanRound + 1, budgetBase: 0 });
          else await save({ phase: "done", round: 0, validationRounds: 0, reports: {}, ...keep() });
          break;
        }
        await save({ phase: "review", round: progress.round, validationRounds: 0, reports: {}, ...keep() });
        break;
      case "review": {
        const round = progress.round;
        const after =
          round === 0 ? undefined : { previous: rounds[round - 1]!, fixerSummary: await readFixerSummaries(opts.runDir, round) };
        opts.events?.emit("review:start", { round });
        let reports = await reviewRound(opts, round, after, progress.humanRound, reviewers, waivers, async (kind, file, reused) => {
          await opts.onReportOrigin?.(kind, reused ? "reused" : "reran");
          if (progress.reports[kind] !== file) await save({ ...progress, reports: { ...progress.reports, [kind]: file } });
        });
        rounds.push(reports);
        opts.events?.emit("review:end", { round, reports });
        /** The round's reports again, once a resolution waived findings or sent escalated cases back to the fixer. */
        const settle = async (restore: readonly string[]): Promise<void> => {
          await reloadWaivers();
          reports = await settleRound(opts, round, reports, restore, waivers);
          rounds[rounds.length - 1] = reports;
        };
        if (escalation) {
          // Waivers saved before this round (a resume, or a fixer escalation's resolution) apply to it as well.
          if (waivers.length > 0) await settle([]);
          // A case the live tester escalated waits for its decision before any fix pass.
          const tester = await latestOf(opts.runDir, REVIEW_NODE.tester, round);
          if (tester) {
            const agent = testerReviewer ? reviewerAgent(testerReviewer.id) : "tester";
            const label = reviewerLabel(testerReviewer?.id ?? "tester", round);
            const choice = await decideReview(opts, tester, { agent, label });
            if (choice.action === "abort") {
              log(`${tester.id}: the review was stopped; it ends with the open findings`);
              await save({ phase: "done", round, validationRounds: 0, reports: progress.reports, ...keep(), ended: "exhausted" });
              break;
            }
            await settle(tester.cases ?? []);
          }
        }
        const open = blockingOf(reports);
        const spent = round - progress.budgetBase >= config.fixPasses;
        if (open.length > 0 && spent) {
          log(
            `${open.length} open blocker/major finding(s) remain on ${ws.label} after ${config.fixPasses} fix pass(es)`,
          );
        }
        if (open.length > 0 && spent && !opts.human && escalation?.recordReview) {
          // The fix passes are spent: the engine escalates (at most twice per review phase) instead of failing.
          let record = await latestOf(opts.runDir, REVIEW_NODE.review, round);
          if (!record && progress.autoEscalations < MAX_AUTO_ESCALATIONS) {
            record = await escalation.recordReview(
              reviewEscalation(open, round, progress.autoEscalations + 1, config.fixPasses, await readFixerSummaries(opts.runDir, round)),
            );
          }
          if (record) {
            const n = Math.max(progress.autoEscalations, record.autoEscalation ?? 1);
            if (n !== progress.autoEscalations) await save({ ...progress, autoEscalations: n });
            const choice = await decideReview(opts, record);
            if (choice.action === "abort") {
              log(`${record.id}: the review was stopped; it ends with the open findings`);
              await save({ phase: "done", round, validationRounds: 0, reports: progress.reports, ...keep(), ended: "exhausted" });
              break;
            }
            await settle([]);
            const still = blockingOf(reports);
            if (still.length > 0 && (record.autoEscalation ?? 1) < MAX_AUTO_ESCALATIONS) {
              // Exactly one more fix pass, with the decision; the next review escalates again if it still fails.
              log(`${record.id}: one more fix pass`);
              const fixBase = await ws.head();
              await save({
                phase: "fix",
                round: round + 1,
                validationRounds: 0,
                reports: {},
                fixBase,
                humanRound: progress.humanRound,
                budgetBase: round + 1 - config.fixPasses,
              });
              break;
            }
            await save({ phase: "done", round, validationRounds: 0, reports: progress.reports, ...keep() });
            break;
          }
        }
        if (open.length === 0 || spent) {
          if (opts.human) {
            await save({
              phase: "human",
              round,
              validationRounds: 0,
              reports: progress.reports,
              humanRound: progress.humanRound + 1,
              budgetBase: progress.budgetBase,
            });
          } else await save({ phase: "done", round, validationRounds: 0, reports: progress.reports, ...keep() });
        } else {
          const fixBase = await ws.head();
          await save({ phase: "fix", round: round + 1, validationRounds: 0, reports: {}, fixBase, ...keep() });
        }
        break;
      }
      case "fix": {
        const pass = progress.round;
        const reports = rounds[pass - 1]!;
        const n = pass - progress.budgetBase;
        log(`${blockingOf(reports).length} open blocker/major finding(s); fix pass ${n}/${config.fixPasses}`);
        opts.events?.emit("fix:start", { pass: n, passes: config.fixPasses });
        const comments = progress.humanRound > 0 ? openComments(await allComments(opts.runDir, progress.humanRound)) : [];
        // The decision on the previous round's `@tester` or `@review` escalation goes to this pass's fixer.
        const fromReview = escalation ? await reviewDecision(opts.runDir, pass - 1) : [];
        const withReview = (lines: string[] | undefined): string[] | undefined =>
          fromReview.length > 0 || lines ? [...fromReview, ...(lines ?? [])] : undefined;
        /** Waits for the fixer's open escalation; returns the decision to rerun the pass with. */
        const decide = async (): Promise<string[]> => {
          opts.events?.emit("agent:status", { agent: "fixer", status: "escalated", label: fixerLabel(pass) });
          const choice = await waitEscalation(opts);
          if (choice.action === "continue") return choice.decision;
          // Reopened or added tasks run first; then the review starts over at this round with a fresh fix budget.
          await save({ phase: "validate", round: pass, validationRounds: 0, reports: {}, humanRound: progress.humanRound, budgetBase: pass, autoEscalations: 0 });
          throw new RestartTasksError();
        };
        let decision = withReview(escalation && (await escalation.open?.()) ? await decide() : await escalation?.resolved?.(pass));
        for (;;) {
          try {
            await fixPass(opts, pass, reports, reviewers, progress.fixBase, comments, (validationRounds) => save({ ...progress, validationRounds }), decision);
            break;
          } catch (err) {
            if (!(err instanceof EscalatedError) || !escalation) throw err;
            // The pass waits at `fix`: a resume returns to the wait, a `continue` reruns the pass from its base.
            await save({ ...progress, validationRounds: 0 });
            decision = withReview(await decide());
          }
        }
        opts.events?.emit("fix:end", { pass });
        await save({ phase: "review", round: pass, validationRounds: 0, reports: {}, ...keep() });
        break;
      }
      case "human": {
        const reports = rounds.at(-1) ?? [];
        const notes = reports.flatMap((r) => r.notes ?? []);
        const allBlocking = blockingOf(reports);
        const humanRound = progress.humanRound;
        showPhase({ phase: "human", round: humanRound });
        await startHumanRound(opts.runDir, humanRound, ws.base, await ws.head());
        for (;;) {
          opts.events?.emit("review:waiting", { round: humanRound, reviewRound: progress.round, blocking: allBlocking });
          const choice = await waitHuman(opts);
          // The human decides: a resolved comment no longer blocks, whatever the reviewer said.
          const resolved = new Set(
            (await allComments(opts.runDir, humanRound)).filter((c) => c.status === "resolved").map((c) => commentFindingId(c.id)),
          );
          const blocking = allBlocking.filter((f) => !resolved.has(f.id));
          if (choice.review === "apply") {
            if (blocking.length > 0 && !choice.force) {
              log("open blocker/major finding(s) remain: applying needs force");
              continue;
            }
            opts.events?.emit("review:decided", { decision: "apply" });
            await save({ phase: "done", round: progress.round, validationRounds: 0, reports: progress.reports, ...keep() });
            return {
              exitCode: EXIT_SUCCESS,
              reports,
              rounds,
              notes,
              human: { decision: "apply", force: !!choice.force, openFindings: blocking.length },
            };
          }
          if (choice.review === "drop") {
            opts.events?.emit("review:decided", { decision: "drop" });
            await save({ phase: "done", round: progress.round, validationRounds: 0, reports: progress.reports, ...keep() });
            return {
              exitCode: blocking.length === 0 ? EXIT_SUCCESS : EXIT_REVIEW_FAILED,
              reports,
              rounds,
              notes,
              human: { decision: "drop", force: false, openFindings: blocking.length },
            };
          }
          const open = openComments(await allComments(opts.runDir, progress.humanRound));
          if (open.length === 0) {
            log("no open comment: write or reopen one to request changes");
            continue;
          }
          if (opts.validateOnly) {
            log("change requests need the e2e reviewers (e2eReview is off): apply or drop");
            continue;
          }
          opts.events?.emit("review:decided", { decision: "changes" });
          const fixBase = await ws.head();
          await save({
            phase: "fix",
            round: progress.round + 1,
            validationRounds: 0,
            reports: {},
            fixBase,
            humanRound: progress.humanRound,
            budgetBase: progress.round,
          });
          break;
        }
        break;
      }
      case "done": {
        if (opts.validateOnly) return { exitCode: EXIT_SUCCESS, reports: [], rounds: [], notes: [] };
        const reports = rounds.at(-1)!;
        const notes = reports.flatMap((r) => r.notes ?? []);
        const exitCode = progress.ended !== "exhausted" && blockingOf(reports).length === 0 ? EXIT_SUCCESS : EXIT_REVIEW_FAILED;
        return { exitCode, reports, rounds, notes };
      }
    }
  }
}

/** Waits for the human's decision, ending the wait with an interrupt when the run is aborted or the hub quits. */
async function waitHuman(opts: ReviewPhaseOptions): Promise<ReviewChoice> {
  const { signal } = opts;
  const interrupted = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new InterruptedError("the run was interrupted while waiting for your review", { step: "human review", hint: opts.hint });
  if (signal.aborted) throw interrupted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(interrupted());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const choice = await Promise.race([opts.human!.wait(), aborted]);
    if (!choice) throw interrupted();
    return choice;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Waits for a resolution of the fixer's escalation; an abort, a quit or Ctrl+C ends the wait with an interrupt. */
async function waitEscalation(opts: ReviewPhaseOptions): Promise<{ action: "continue"; decision: string[] } | { action: "change" }> {
  const { signal } = opts;
  const interrupted = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new InterruptedError("the run was interrupted while waiting for a decision", { step: "escalation", hint: opts.hint });
  if (signal.aborted) throw interrupted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(interrupted());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const choice = await Promise.race([opts.escalation!.wait(), aborted]);
    if (!choice || choice.action === "abort") throw interrupted();
    return choice;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The latest escalation of `node` (`@tester`, `@review`) in review round `round`, open or resolved. */
async function latestOf(runDir: string, node: string, round: number): Promise<EscalationRecord | undefined> {
  return (await loadEscalations(runDir))
    .filter((r) => r.node === node && r.round === round)
    .sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)))[0];
}

/** The `## Decision` lines of round `round`'s `@tester` and `@review` escalations resolved with `continue`. */
async function reviewDecision(runDir: string, round: number): Promise<string[]> {
  const all = await loadEscalations(runDir);
  const out: string[] = [];
  for (const node of [REVIEW_NODE.tester, REVIEW_NODE.review]) {
    const record = all
      .filter((r) => r.node === node && r.round === round && r.status === "resolved")
      .sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)))[0];
    if (!record) continue;
    const choice = reviewChoice(record, all);
    if (choice.action === "continue") out.push(...choice.decision);
  }
  return out;
}

/** What the stored resolution of a resolved review escalation decided. */
function reviewChoice(record: EscalationRecord, all: readonly EscalationRecord[]): ReviewEscalationChoice {
  const parsed = resolutionSchema.safeParse(record.resolution);
  if (!parsed.success) return { action: "continue", decision: [] };
  const resolution = parsed.data;
  if (resolution.action === "abort") return { action: "abort" };
  const escalations = all.filter((r) => resolution.escalationIds.includes(r.id) && r.node === record.node);
  const said = !!resolution.guidance?.trim() || (resolution.answers ?? []).length > 0;
  return { action: "continue", decision: said ? decisionSection({ escalations, resolution, reopened: false }) : [] };
}

/**
 * Waits for the resolution of a review escalation (`@tester`, `@review`) when it is still open, then returns what it
 * decided. While it waits the run page shows it (`escalation:open`), and `agent` shows as escalated.
 */
async function decideReview(
  opts: PhaseOptions,
  record: EscalationRecord,
  agent?: { agent: ReviewAgent; label: string },
): Promise<ReviewEscalationChoice> {
  let current = record;
  if (current.status === "open") {
    opts.events?.emit("escalation:open", {
      id: current.id,
      node: current.node,
      source: current.source,
      ...(current.findings ? { findings: current.findings } : {}),
      ...(current.cases ? { cases: current.cases } : {}),
    });
    opts.log(`${nodeLabel(current.node)}: waiting for a decision on ${current.id}: ${current.reason}`);
    if (agent) opts.events?.emit("agent:status", { agent: agent.agent, status: "escalated", label: agent.label });
    current = await waitResolved(opts, current.id);
    if (agent) opts.events?.emit("agent:end", { agent: agent.agent, label: agent.label, ok: true });
  }
  return reviewChoice(current, await loadEscalations(opts.runDir));
}

/** Waits until escalation `id` is resolved; an abort of the run, a quit or Ctrl+C ends the wait with an interrupt. */
async function waitResolved(opts: PhaseOptions, id: string): Promise<EscalationRecord> {
  const { signal } = opts;
  const interrupted = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new InterruptedError("the run was interrupted while waiting for a decision", { step: "escalation", hint: opts.hint });
  for (;;) {
    const record = (await loadEscalations(opts.runDir)).find((r) => r.id === id);
    if (!record) throw new Error(`escalation ${id} is missing`);
    if (record.status === "resolved") return record;
    if (signal.aborted) throw interrupted();
    const next = opts.escalation?.next;
    if (!next) throw interrupted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(interrupted());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      if (!(await Promise.race([next(), aborted]))) throw interrupted();
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * After the live tester exits: reads its escalation file and records `E<n>` (node `@tester`). Returns the escalated
 * case ids, or undefined when it did not escalate or the file is invalid (the report still counts). A round that
 * already has a `@tester` escalation (after a resume) keeps it.
 */
async function takeTesterEscalation(
  opts: PhaseOptions,
  round: number,
  file: string,
  plan: TestPlan,
  step: string,
): Promise<Set<string> | undefined> {
  const inbox = await readInbox(file, testerEscalationFileSchema);
  await removeInbox(file);
  const existing = await latestOf(opts.runDir, REVIEW_NODE.tester, round);
  if (existing) return new Set(existing.cases ?? []);
  if (inbox.kind === "none") return undefined;
  if (inbox.kind === "invalid") {
    opts.log(`${step}: tester escalation file is invalid: ${inbox.message}`);
    return undefined;
  }
  const known = new Set(plan.cases.map((c) => c.id));
  const unknown = inbox.file.cases.filter((c) => !known.has(c));
  const cases = [...new Set(inbox.file.cases.filter((c) => known.has(c)))];
  if (cases.length === 0) {
    opts.log(`${step}: tester escalation file is invalid: unknown case(s) ${unknown.join(", ")}`);
    return undefined;
  }
  if (unknown.length > 0) opts.log(`${step}: the tester escalated unknown case(s) ${unknown.join(", ")}; ignoring them`);
  const record = await opts.escalation!.recordTester!({ ...inbox.file, cases }, round);
  opts.log(`${step}: escalated (${record.id}): ${record.reason}`);
  return new Set(cases);
}

/** The engine's `@review` escalation of round `round`, about the findings still `open` after the fix passes. */
function reviewEscalation(
  open: readonly Finding[],
  round: number,
  autoEscalation: number,
  fixPasses: number,
  fixerSummary: string,
): ReviewEscalationInput {
  const evidence = [
    ...open.map((f) => `- ${f.id}: ${f.description}${f.failureScenario ? `\n  Failure scenario: ${f.failureScenario}` : ""}`),
    ...(fixerSummary.trim() ? ["", "Last fixer summary:", fixerSummary.trim()] : []),
  ].join("\n");
  const last = autoEscalation >= MAX_AUTO_ESCALATIONS;
  return {
    reason: `${open.length} blocking finding(s) still open after ${fixPasses} fix pass(es)`,
    evidence,
    questions: [
      last
        ? {
            id: "q1",
            question: "The fix budget is spent. Waive these findings, or stop?",
            suggestedOptions: ["Waive", "Stop"],
          }
        : {
            id: "q1",
            question: "Waive these findings, give the fixer a direction for one more pass, or stop?",
            suggestedOptions: ["Waive", "Fix with guidance", "Stop"],
          },
    ],
    findings: [...new Set(open.map((f) => f.id))],
    round,
    autoEscalation,
  };
}

/**
 * Applies the run's waivers to round `round`'s reports and, for the cases in `restore`, makes their findings block
 * again; rewrites the changed report files and shows the new reports (`review:end`).
 */
async function settleRound(
  opts: PhaseOptions,
  round: number,
  reports: Report[],
  restore: readonly string[],
  waivers: readonly Waiver[],
): Promise<Report[]> {
  let changed = false;
  const next: Report[] = [];
  for (const report of reports) {
    let r = restore.length > 0 && report.cases ? restoreEscalated(report, restore) : report;
    r = applyWaivers(r, waivers);
    if (r !== report) {
      changed = true;
      await writeFile(reviewReportPath(opts.runDir, round, r.reviewer), `${JSON.stringify(r, null, 2)}\n`);
    }
    next.push(r);
  }
  if (changed) opts.events?.emit("review:end", { round, reports: next });
  return next;
}

/** The note of a built-in reviewer's report when it ran out of attempts (PRD §7.5: like a live test that could not run). */
export const NOT_PERFORMED = { code: "code review not performed", tester: "live test not performed" } as const;

/** The code report of a round when no file was changed by more than one feature; it does not block the apply. */
export const CODE_REVIEW_NOT_NEEDED = "code review not needed: no file was changed by more than one feature";

/** True when the code reviewer of `reports` gave up, so the result was not reviewed. */
export const codeReviewSkipped = (reports: readonly Report[]): boolean =>
  reports.some((r) => r.reviewer === "code" && (r.notes ?? []).some((n) => n.startsWith(NOT_PERFORMED.code)));

/** Reports an agent's attempts as `agent:start` and `agent:retry` events; pass it as the runner's `onAttempt`. */
const attemptEvents =
  (opts: ReviewPhaseOptions, agent: ReviewAgent, label: string) =>
  (attempt: number, previous?: AttemptFailure): void => {
    if (!previous) opts.events?.emit("agent:start", { agent, label });
    else opts.events?.emit("agent:retry", { agent, label, attempt, attempts: opts.config.attempts, reason: previous });
  };

/** Runs `fn` for the agent's node, ending it as done or failed. */
async function trackAgent<T>(opts: ReviewPhaseOptions, agent: ReviewAgent, label: string, fn: () => Promise<T>): Promise<T> {
  let ok = false;
  try {
    const result = await fn();
    ok = true;
    return result;
  } finally {
    opts.events?.emit("agent:end", { agent, label, ok });
  }
}

/** A finished round's reports, one per reviewer, in list order. */
async function loadRound(runDir: string, round: number, reviewers: readonly Reviewer[]): Promise<Report[]> {
  const reports: Report[] = [];
  for (const { id: kind } of reviewers) {
    const file = reviewReportPath(runDir, round, kind);
    const report = await readReport(file, round, kind);
    if (!report) throw new Error(`cannot resume the review: the report ${file} is missing or invalid`);
    reports.push(report);
  }
  return reports;
}

/** The commit summaries of fix pass `pass`, in order: the fixer's, then those of its validation fix rounds. */
async function readFixerSummaries(runDir: string, pass: number): Promise<string> {
  const summaries: string[] = [];
  for (let v: number | undefined = undefined; ; v = (v ?? 0) + 1) {
    const file = fixerSummaryPath(runDir, pass, v);
    if (!existsSync(file)) break;
    summaries.push((await readFile(file, "utf8")).trimEnd());
  }
  return summaries.join("\n\n");
}

/**
 * One review round: both reviewers in parallel; from round 1 on with the previous reports and the fixer's summary.
 * A reviewer whose valid report already exists (written before a resume) is not run again.
 */
async function reviewRound(
  opts: PhaseOptions,
  round: number,
  after: { previous: Report[]; fixerSummary: string } | undefined,
  humanRound: number,
  reviewers: readonly Reviewer[],
  waivers: readonly Waiver[],
  onReport: (kind: ReviewerKind, file: string, reused?: boolean) => Promise<void>,
): Promise<Report[]> {
  const { log, signal, hint, workspace: ws } = opts;
  if (reviewers.length === 0) {
    if (round === 0) log("no reviewers enabled; the result is not reviewed");
    return [];
  }
  const extraCases = humanRound > 0 ? liveCheckCases(await allComments(opts.runDir, humanRound)) : [];
  const context = await buildReviewerContext({
    extraCases,
    ...(opts.reviewFiles ? { reviewFiles: opts.reviewFiles } : {}),
    specPath: opts.specPath,
    tasksDir: opts.tasksDir,
    repoRoot: ws.dir,
    startingCommit: ws.base,
    integrationWorktree: ws.dir,
    workspace: ws,
    ...(ws.note ? { note: ws.note } : {}),
    ...(after ? { fixerSummary: after.fixerSummary } : {}),
    repoFiles: reviewers.map((r) => r.repoFile),
  });
  if (round === 0) {
    for (const r of reviewers) {
      if (repoText(context, r.repoFile) !== undefined) continue;
      if (r.id === "code") log(`no ${r.repoFile} at the repo root; the code reviewer applies general rules`);
      else if (r.id === "tester") log(`no ${r.repoFile} at the repo root; the live tester works from the README and scripts`);
      else log(`no ${r.repoFile} at the repo root; ${r.name} works from its instructions`);
    }
  }

  const head = await ws.head();
  const comments = humanRound > 0 ? openComments(await allComments(opts.runDir, humanRound)) : [];
  const previous = (kind: Report["reviewer"]): Report | undefined => after?.previous.find((r) => r.reviewer === kind);
  const shared = {
    round,
    provider: opts.provider,
    repo: opts.repo,
    runDir: opts.runDir,
    head,
    context,
    setup: opts.config.setup,
    attempts: opts.config.attempts,
    signal,
    hint,
    model: opts.model,
    log,
    withLock: opts.withLock,
    checkout: ws,
  };
  // Human comments go to the code reviewer when it is enabled, else to the first diff reviewer; exactly one answers.
  const commentsBy = reviewers.find((r) => r.id === "code")?.id ?? reviewers.find((r) => r.type === "diff")?.id;
  const providerOf = (reviewer: Reviewer): Provider => {
    if (!reviewer.provider) return opts.provider;
    const p = opts.providers?.[reviewer.provider] ?? (reviewer.provider === opts.provider.name ? opts.provider : undefined);
    if (!p) throw new Error(`no provider ${reviewer.provider} for reviewer ${reviewer.id}`);
    return p;
  };
  // Settled, not raced: a failing reviewer must not leave the other one running while the run aborts.
  const runOne = async (reviewer: Reviewer): Promise<Report> => {
    const kind = reviewer.id;
    const agent = reviewerAgent(kind);
    const step = reviewStep(kind, round, reviewer.name);
    const file = reviewReportPath(opts.runDir, round, kind);
    const label = reviewerLabel(kind, round);
    try {
      return await trackAgent(opts, agent, label, async () => {
      if (reviewer.type === "diff" && opts.reviewFiles?.length === 0 && !existsSync(file)) {
        const report: Report = { round, reviewer: kind, notes: [CODE_REVIEW_NOT_NEEDED], findings: [] };
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
        log(`${step}: ${CODE_REVIEW_NOT_NEEDED}`);
        await onReport(kind, file);
        return report;
      }
      if (reviewer.type === "tester" && ws.noPlanReason && !context.testPlan && !existsSync(file)) {
        const note = `${notPerformed(reviewer)}: ${ws.noPlanReason}`;
        const report: Report = { round, reviewer: kind, notes: [note], findings: [] };
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
        log(`${step}: ${note}`);
        await onReport(kind, file);
        return report;
      }
      const existing = await readReport(file, round, kind);
      if (existing) {
        log(`${step}: reusing the existing report`);
        const ruled = applyReviewerRules(existing, reviewer);
        if (ruled !== existing) await writeFile(file, `${JSON.stringify(ruled, null, 2)}\n`);
        await onReport(kind, file, true);
        return ruled;
      }
      const promptReviewer = { id: reviewer.id, name: reviewer.name, instructions: reviewer.instructions, repoFile: reviewer.repoFile };
      let reviewerContext = context;
      if (reviewer.type === "diff" && reviewer.files?.length) {
        const only = opts.reviewFiles;
        const matched = ws.matchFiles(context.changedFiles, reviewer.files).filter((f) => only === undefined || only.includes(f));
        if (matched.length === 0) {
          const note = `${stepName(reviewer)} not needed: no changed file matches its files`;
          const report: Report = { round, reviewer: kind, notes: [note], findings: [] };
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
          log(`${step}: ${note}`);
          await onReport(kind, file);
          return report;
        }
        reviewerContext = { ...context, diff: await ws.diff(matched) };
      }
      const onAttempt = attemptEvents(opts, agent, label);
      const own = { provider: providerOf(reviewer), model: reviewer.model ?? opts.model };
      // The live tester may escalate test plan cases that contradict the spec (docs/prd/test-escalation.md).
      const inbox =
        reviewer.type === "tester" && context.testPlan && opts.escalation?.recordTester ? inboxPath(opts.runDir, label, 0) : undefined;
      const raw =
        reviewer.type === "tester"
          ? await runLiveTester({
              ...shared,
              ...own,
              previous: previous(kind),
              onAttempt,
              reviewer: promptReviewer,
              ...(inbox ? { escalationFile: inbox } : {}),
            })
          : await runCodeReviewer({
              ...shared,
              ...own,
              context: reviewerContext,
              kind,
              name: reviewer.name,
              reviewer: promptReviewer,
              previous: previous(kind),
              onAttempt,
              ...(kind === commentsBy ? { comments } : {}),
            });
      const escalated = inbox && context.testPlan ? await takeTesterEscalation(opts, round, inbox, context.testPlan, step) : undefined;
      let report =
        reviewer.type === "tester" && context.testPlan
          ? applyTestPlan(raw, context.testPlan, previous(kind), { waivers, ...(escalated ? { escalated } : {}) })
          : raw;
      if (kind === commentsBy && humanRound > 0) report = applyCommentVerdicts(report, comments);
      report = applyReviewerRules(report, reviewer);
      if (report !== raw) await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
      await onReport(kind, file);
      return report;
      });
    } catch (err) {
      if (!(err instanceof RetriesExhaustedError)) throw err;
      // A reviewer that keeps failing does not stop the run: its report says so, and the previous round's
      // unresolved findings stay open, so they still count.
      const notes = [`${notPerformed(reviewer)}: ${err.message}`];
      const unresolved = (previous(kind)?.findings ?? []).filter((f) => f.status !== "fixed");
      let report: Report = { round, reviewer: kind, notes, findings: unresolved };
      const plan = context.testPlan;
      if (reviewer.type === "tester" && plan) {
        if (err.lastReport) {
          // The cases the tester did report keep their verdicts; the missing ones count as blocked.
          const reported = err.lastReport.cases ?? [];
          const missing = plan.cases
            .filter((c) => !reported.some((r) => r.id === c.id))
            .map((c) => ({
              id: c.id,
              verdict: "blocked" as const,
              evidence: `no verdict after ${opts.config.attempts} attempts`,
            }));
          report = applyTestPlan({ ...report, notes: undefined, cases: [...reported, ...missing] }, plan, previous(kind), { waivers });
          report = { ...report, notes };
        } else {
          report = applyTestPlan(report, plan, previous(kind), { waivers });
        }
      }
      if (kind === commentsBy && humanRound > 0) {
        // The verdicts the reviewer did give count; the missing ones are not_addressed.
        report = applyCommentVerdicts({ ...report, comments: err.lastReport?.comments ?? [] }, comments);
      }
      report = applyReviewerRules(report, reviewer);
      log(`${step}: giving up after ${opts.config.attempts} attempts; continuing without it`);
      await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
      await onReport(kind, file);
      return report;
    }
  };
  const settled = await Promise.allSettled(reviewers.map(runOne));
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
  const reports = settled.map((r) => (r as PromiseFulfilledResult<Report>).value);

  const moved = await ws.head();
  if (moved !== head) {
    throw new AbortRunError(
      `${ws.label} moved from ${shortHead(head)} to ${shortHead(moved)} during the review; reviewers must not change it`,
      { step: `review round ${round}`, hint },
    );
  }

  for (const report of reports) {
    const counts = countBySeverity(report.findings);
    const name = stepName(reviewers.find((r) => r.id === report.reviewer) ?? { id: report.reviewer, name: report.reviewer });
    const fixed = countFixed(report.findings);
    log(`${name} round ${round}: ${SEVERITIES.map((s) => `${counts[s]} ${s}`).join(", ")}${fixed > 0 ? ` (${fixed} fixed)` : ""}`);
  }
  for (const note of reports.flatMap((r) => r.notes ?? [])) log(`note: ${note}`);
  return reports;
}

/**
 * One fix pass (PRD §7.6): the fixer, then the validation gate; a failing gate goes back to the fixer for up to
 * `validationRounds` rounds, then the run aborts. The fixer's commit summaries are left in `reports/round<pass>/`.
 */
async function fixPass(
  opts: PhaseOptions,
  pass: number,
  reports: Report[],
  reviewers: readonly Reviewer[],
  fixBase: string | undefined,
  comments: readonly Comment[],
  onValidationRound: (round: number) => Promise<void>,
  decision?: string[],
): Promise<void> {
  const { config, signal, hint, workspace: ws } = opts;
  const withLock = opts.withLock ?? (<T>(fn: () => Promise<T>) => fn());
  // A pass interrupted before a resume starts over: drop its commits and its summaries and reports.
  await withLock(async () => {
    if (fixBase && (await ws.head()) !== fixBase) {
      opts.log(`fix pass ${pass}: discarding the commits of the interrupted pass`);
      await ws.resetTo(fixBase);
    }
  });
  await rm(path.dirname(fixerSummaryPath(opts.runDir, pass)), { recursive: true, force: true, ...RM_RETRY });
  const fixer = {
    round: pass,
    reports,
    specText: await readFile(opts.specPath, "utf8"),
    comments,
    integrationWorktree: ws.dir,
    vcs: ws,
    ...(ws.note ? { note: ws.note } : {}),
    provider: opts.provider,
    runDir: opts.runDir,
    checks: ws.checks,
    withLock: opts.withLock,
    attempts: config.attempts,
    signal,
    hint,
    model: opts.model,
    log: opts.log,
    names: Object.fromEntries(reviewers.map((r) => [r.id, r.name])),
    ...(decision ? { decision } : {}),
  };
  // One fixer node for the whole pass: each fixer run restarts it under its own label, the gate shows as validating.
  let label = fixerLabel(pass);
  const rounds = config.validationRounds;
  const fix = (extra: Partial<FixerOptions> = {}): Promise<FixerResult> => {
    label = fixerLabel(pass, extra.validationRound);
    const round = extra.validationRound;
    const runLabel = label;
    // A validation fix round shows as `fixing N/M` on the fixer node, its retries as usual.
    const onAttempt =
      round === undefined
        ? attemptEvents(opts, "fixer", runLabel)
        : (attempt: number, previous?: AttemptFailure): void => {
            if (!previous) opts.events?.emit("agent:status", { agent: "fixer", status: "fixing", round, rounds, label: runLabel });
            else attemptEvents(opts, "fixer", runLabel)(attempt, previous);
          };
    const escalation = opts.escalation;
    const escalate: Partial<FixerOptions> = escalation
      ? {
          escalationFile: (attempt) => inboxPath(opts.runDir, runLabel, attempt),
          // Without its own `findings`, the fixer's escalation is about the pass's open blocking findings.
          onEscalation: (file, attempt) =>
            escalation.record(
              { ...file, findings: file.findings ?? reports.flatMap((r) => openBlocking(r)).map((f) => f.id) },
              attempt,
              pass,
            ),
        }
      : {};
    return runFixer({ ...fixer, ...extra, ...escalate, onAttempt, ...trackChanges(opts, AGENT_NODE.fixer) });
  };
  let ok = false;
  let escalated = false;
  try {
    await fix();
    if (ws.checks.length > 0) {
      const step = `fix pass ${pass} validation`;
      for (let round = 1; ; round++) {
        opts.events?.emit("agent:status", {
          agent: "fixer",
          status: "validating",
          ...(round > 1 ? { round: round - 1, rounds } : {}),
        });
        opts.log(
          round === 1
            ? `validating ${ws.label} after fix pass ${pass}`
            : `validating ${ws.label} again after fixer round ${round - 1}/${rounds}`,
        );
        const result = await ws.validate(signal);
        if (signal.aborted) throw new InterruptedError(`${step} was interrupted`, { step, hint });
        if (result.ok) break;
        const failure = `\`${result.command}\` failed with exit code ${result.exitCode}`;
        const where = await writeValidationLog(path.join(opts.runDir, "logs"), `fix-pass${pass}-validate-${round}`, result);
        opts.log(`fix pass ${pass}: validation failed: ${where}`);
        if (round > rounds) {
          throw new AbortRunError(`validation failed after ${rounds} rounds: ${failure}`, { step, hint });
        }
        opts.log(`fix pass ${pass}: sent back to the fixer (round ${round}/${rounds})`);
        await onValidationRound(round);
        await fix({ validationFailure: result, validationRound: round });
      }
    }
    ok = true;
  } catch (err) {
    // An escalated fixer is neither done nor failed: it waits for a decision.
    if (err instanceof EscalatedError) escalated = true;
    throw err;
  } finally {
    if (!escalated) opts.events?.emit("agent:end", { agent: "fixer", label, ok });
  }
}

/**
 * The validation gate before the first review (PRD §7.4). A failure goes to the fixer with the failing output, for up
 * to `validationRounds` rounds that do not consume a fix pass; then the run aborts. The fixer's commits stay on the
 * integration branch and its summaries go to `reports/round0/`. `done` is the number of fix rounds a previous process
 * already started; a resume validates again before the next one.
 */
async function gate(opts: PhaseOptions, done: number, onValidationRound: (round: number) => Promise<void>): Promise<void> {
  const { config, signal, hint, workspace: ws } = opts;
  const commands = ws.checks;
  if (commands.length === 0) return;
  const step = "review round 0 validation";
  const rounds = config.validationRounds;
  const withLock = opts.withLock ?? (<T>(fn: () => Promise<T>) => fn());
  // A fixer interrupted before a resume may have left uncommitted changes behind; its committed rounds stay.
  if (done > 0) await withLock(async () => ws.resetTo(await ws.head()));

  let label: string | undefined;
  let ok = false;
  try {
    for (let round = done + 1; ; round++) {
      if (label) opts.events?.emit("agent:status", { agent: "gateFixer", status: "validating", round: round - 1, rounds });
      opts.log(
        round === 1
          ? `validating ${ws.label} before the review`
          : `validating ${ws.label} again after validation fix round ${round - 1}/${rounds}`,
      );
      const result = await ws.validate(signal);
      if (signal.aborted) throw new InterruptedError(`${step} was interrupted`, { step, hint });
      if (result.ok) {
        ok = true;
        return;
      }
      const name = round === 1 ? "review-validate" : `review-validate-${round}`;
      opts.log(`validation failed: ${await writeValidationLog(path.join(opts.runDir, "logs"), name, result)}`);
      if (round > rounds) {
        throw new AbortRunError(
          `validation of ${ws.label} failed before the review` +
            `${rounds > 0 ? ` after ${rounds} fix round(s)` : ""}: \`${result.command}\` exited with code ${result.exitCode}`,
          { step, hint },
        );
      }
      opts.log(`validation failed before the review: sent to the fixer (validation fix round ${round}/${rounds})`);
      await onValidationRound(round);
      const runLabel = (label = fixerLabel(0, round));
      await runFixer({
        round: 0,
        reports: [],
        specText: await readFile(opts.specPath, "utf8"),
        integrationWorktree: ws.dir,
        vcs: ws,
        ...(ws.note ? { note: ws.note } : {}),
        provider: opts.provider,
        runDir: opts.runDir,
        checks: commands,
        validationFailure: result,
        validationRound: round,
        withLock: opts.withLock,
        attempts: config.attempts,
        signal,
        hint,
        model: opts.model,
        log: opts.log,
        ...trackChanges(opts, AGENT_NODE.gateFixer),
        onAttempt: (attempt, previous) => {
          if (!previous) opts.events?.emit("agent:status", { agent: "gateFixer", status: "fixing", round, rounds, label: runLabel });
          else attemptEvents(opts, "gateFixer", runLabel)(attempt, previous);
        },
      });
    }
  } finally {
    if (label) opts.events?.emit("agent:end", { agent: "gateFixer", label, ok });
  }
}
