import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MergeLock } from "../git/mutex.js";
import type { Provider } from "../providers/types.js";
import { type Finding, openBlocking, type Report } from "../review/report.js";
import { type FixerVcs, worktreeVcs } from "../review/workspace.js";
import { type Comment, commentFindingId, commentWhere, fixerCommentsPath, parseSuggestion, REMOVED_NOTE } from "../review/human.js";
import { COMMIT_INSTRUCTION, escalationInstruction, PROCESS_INSTRUCTION } from "./task.js";
import { readInbox, removeInbox } from "../escalation/store.js";
import type { EscalationFile, EscalationRecord } from "../escalation/schema.js";
import { EscalatedError } from "../state/errors.js";
import { fence } from "./reviewer.js";
import { type AttemptFailure, type CheckResult, withRetries } from "./retry.js";

/** A failing validation command after a fixer commit, fed back to the fixer (PRD §7.4). */
export interface ValidationFailure {
  command: string;
  output: string;
}

export interface FixerOptions {
  /** The fix pass, 1-based; it is also the round of the re-review that follows. 0 for the gate before the first review. */
  round: number;
  /** The previous review round's reports: the code reviewer's and the live tester's; none before the first review. */
  reports: readonly Report[];
  /** Full text of the `--spec` file. */
  specText: string;
  integrationWorktree: string;
  provider: Provider;
  /** `.graph-execution/<run-id>`; the commit summary goes to `reports/round<round>/`. */
  runDir: string;
  /** The config's validation commands, named in the prompt as the project's checks. */
  checks?: readonly string[];
  /** Set for a validation fix round after the pass's fixer commit failed the gate. */
  validationFailure?: ValidationFailure;
  /** 1-based validation fix round; only with `validationFailure`. */
  validationRound?: number;
  /** The run's integration-worktree lock; held for the whole fixer run, retries included. */
  withLock?: MergeLock;
  attempts?: number;
  signal: AbortSignal;
  hint: string;
  model?: string;
  /** The open human review comments, listed before the findings. */
  comments?: readonly Comment[];
  /** Called before attempt `attempt` starts, with the previous attempt's failure on a retry. */
  onAttempt?: (attempt: number, previous?: AttemptFailure) => void;
  /** The fixer agent starts in `cwd`; `base` is the head it started from, `exclude` what was already dirty. */
  onAgentStart?: (cwd: string, base: string, exclude: string[]) => void;
  /** The fixer agent stopped, whatever the outcome; `commit` is the head it ended on when the attempt succeeded. */
  onAgentEnd?: (commit?: string) => void;
  log?: (line: string) => void;
  /** The reviewers' names by id, for the findings and reports in the prompt; the built-in names otherwise. */
  names?: Record<string, string>;
  /** The git side of `integrationWorktree`; that one worktree when omitted (a multi-repo workspace gives its own). */
  vcs?: FixerVcs;
  /** Extra text for the prompt, under `## Repositories` (a multi-repo workspace). */
  note?: string;
  /**
   * Where the fixer may write an escalation, per attempt (the review-pass fixer only; never the gate's). With it the
   * prompt carries the escalation instruction and a valid file throws `EscalatedError` with `onEscalation`'s record.
   */
  escalationFile?: (attempt: number) => string;
  /** Saves the escalation record of a valid escalation file written during `attempt`. */
  onEscalation?: (file: EscalationFile, attempt: number) => Promise<EscalationRecord>;
  /** The `## Decision` lines of a resolved fixer escalation, added after the reports. */
  decision?: string[];
}

export interface FixerResult {
  commit: string;
  /** `git log -1 --format=%B` of the fixer's commit, passed to the next round's reviewers. */
  summary: string;
}

/** The fix pass's extra escalation paragraph (docs/prd/test-escalation.md): a case it can't fix goes to a decision. */
export const FIXER_ESCALATION_INSTRUCTION =
  "If a finding or a failing test case can't be fixed without contradicting the spec, or the spec is wrong or missing " +
  'what the case expects, escalate now with the finding ids in `"findings"`. Don\'t spend more passes on it.';

export const fixerLabel = (round: number, validationRound?: number): string =>
  validationRound === undefined ? `fix-r${round}` : `fix-r${round}-v${validationRound}`;

export const fixerSummaryPath = (runDir: string, round: number, validationRound?: number): string =>
  path.join(runDir, "reports", `round${round}`, `${fixerLabel(round, validationRound)}-summary.txt`);

const NAME: Record<string, string> = { code: "Code review", tester: "Live test" };

/** A reviewer's display name: from `names` (reviewer id → name), else the built-in name, else its id. */
const nameOf = (id: string, names?: Record<string, string>): string => names?.[id] ?? NAME[id] ?? id;

const renderFinding = (f: Finding, reviewer: string): string => {
  const where = f.file ? ` \`${f.file}${f.line !== undefined ? `:${f.line}${f.endLine && f.endLine !== f.line ? `-${f.endLine}` : ""}` : ""}\`` : "";
  const out = [`- **${f.id}** (${f.severity}, ${reviewer})${where}: ${f.description}`];
  if (f.failureScenario) out.push(`  - Failure scenario: ${f.failureScenario}`);
  if (f.suggestedFix) out.push(`  - Suggested fix: ${f.suggestedFix}`);
  return out.join("\n");
};

const repositories = (note?: string): string[] => (note ? ["## Repositories", "", note.trimEnd(), ""] : []);

const humanSection = (comments: readonly Comment[]): string[] =>
  comments.length === 0
    ? []
    : [
        "## Human review comments (fix all of them)",
        "",
        "The user reviewed the result and asked for these changes. They come first.",
        "",
        ...comments.flatMap((c) => {
          const out = [`- **${commentFindingId(c.id)}**${commentWhere(c)}: ${[c.body, ...c.followUps].join("\n  Follow-up: ")}`];
          if (c.side === "old" && c.startLine) out.push(`  ${REMOVED_NOTE}`);
          if (c.snippet) out.push(`  Code: ${fence(c.snippet)}`);
          const suggestion = parseSuggestion(c.body);
          if (suggestion !== undefined) {
            out.push("  Suggested replacement for these lines (apply it exactly unless that breaks the build; if you deviate, say why in your note):", fence(suggestion));
          }
          return out;
        }),
        "",
      ];

/**
 * The fixer's prompt (PRD §7.6): the spec, then the open blocker and major findings of both reports, then the
 * minors as lower priority, then the full reports. A validation fix round adds the failing command's output.
 */
export function fixerPrompt(
  specText: string,
  reports: readonly Report[],
  checks: readonly string[] = [],
  validationFailure?: ValidationFailure,
  comments: readonly Comment[] = [],
  notesPath?: string,
  names?: Record<string, string>,
  note?: string,
  extra: { escalationFile?: string; decision?: readonly string[] } = {},
): string {
  if (reports.length === 0 && validationFailure) return gateFixerPrompt(specText, validationFailure, note);
  const blocking = reports.flatMap((r) => openBlocking(r).map((f) => renderFinding(f, nameOf(r.reviewer, names))));
  const minors = reports.flatMap((r) =>
    r.findings.filter((f) => f.severity === "minor" && f.status !== "fixed").map((f) => renderFinding(f, nameOf(r.reviewer, names))),
  );
  const out = [
    "You are the fixer of a change set built by AI coding agents from the specification below. Reviewers found the",
    "problems listed further down. Fix them in the current directory, which is the integration branch.",
    "",
    "## Specification",
    "",
    specText.trimEnd(),
    "",
    ...repositories(note),
    ...humanSection(comments),
    "## Blocker and major findings (fix all of them)",
    "",
    ...(blocking.length === 0 ? ["(none)"] : blocking),
    "",
    "## Minor findings (lower priority)",
    "",
    ...(minors.length === 0 ? ["(none)"] : minors),
    "",
    "## Full reports",
    "",
    ...reports.flatMap((r) => [`### ${nameOf(r.reviewer, names)}`, "", fence(JSON.stringify(r, null, 2)), ""]),
    ...(extra.decision && extra.decision.length > 0 ? [...extra.decision, ""] : []),
    "## Instructions",
    "",
    "- Fix every blocker and major finding. You cannot decline a finding.",
    "- Keep each fix consistent with the specification: when a suggested fix contradicts it, fix the problem in a",
    "  way the specification allows instead.",
    "- Fix the minor findings too when it is cheap and safe; they never block the run.",
    checks.length > 0
      ? `- Run the project's checks before you commit: ${checks.map((c) => `\`${c}\``).join(", ")}.`
      : "- Run the project's checks (tests, type checks, linters) before you commit.",
    "- Write a commit message that lists, per finding id, what you changed; the reviewers read it next round.",
    ...(comments.length > 0
      ? [`- List, per comment id (${comments.map((c) => commentFindingId(c.id)).join(", ")}), what you changed in the commit message.`]
      : []),
    ...(comments.some((c) => parseSuggestion(c.body) !== undefined)
      ? ["- A suggested replacement replaces exactly the commented lines (new side), nothing more."]
      : []),
    ...(comments.length > 0 && notesPath
      ? [
          `- After committing, write a JSON array to \`${notesPath}\` with one { "id": "H1-1", "note": "<one or two sentences on what you changed>" } per comment.`,
        ]
      : []),
    "",
  ];
  if (validationFailure) {
    out.push(
      "## Validation failure",
      "",
      "Your committed fix fails a validation command.",
      `Failing command(s): ${validationFailure.command}`,
      "Output (tail):",
      fence(validationFailure.output),
      "Fix the code so this command succeeds, without weakening or skipping the check.",
      "",
    );
  }
  if (extra.escalationFile) {
    out.push(escalationInstruction(extra.escalationFile), "");
    if (!validationFailure) out.push(FIXER_ESCALATION_INSTRUCTION, "");
  }
  out.push(COMMIT_INSTRUCTION, PROCESS_INSTRUCTION, "");
  return out.join("\n");
}

/**
 * The fixer's prompt for the validation gate before the first review: there are no findings yet, only the merged
 * tasks failing a validation command.
 */
function gateFixerPrompt(specText: string, validationFailure: ValidationFailure, note?: string): string {
  return [
    "You are the fixer of a change set built by AI coding agents from the specification below. Every task is merged",
    "into the current directory, which is the integration branch, and the result fails a validation command.",
    "",
    "## Specification",
    "",
    specText.trimEnd(),
    "",
    ...repositories(note),
    "## Validation failure",
    "",
    `Failing command(s): ${validationFailure.command}`,
    "Output (tail):",
    fence(validationFailure.output),
    "",
    "## Instructions",
    "",
    "- Fix the code so this command succeeds, without weakening or skipping the check.",
    "- Keep each fix consistent with the specification.",
    "- Write a commit message that says what you changed and why; the reviewers read it.",
    "",
    COMMIT_INSTRUCTION,
    PROCESS_INSTRUCTION,
    "",
  ].join("\n");
}

/** The fixer's step name in logs and errors: `validation fix round V` before the first review. */
const fixerStep = (round: number, validationRound?: number): string =>
  validationRound === undefined
    ? `fix pass ${round}`
    : round === 0
      ? `validation fix round ${validationRound}`
      : `fix pass ${round} validation round ${validationRound}`;

/**
 * Runs the fixer agent (PRD §7.6) in the integration worktree itself, under the integration lock, with retries: a
 * crash or a run without a new commit is retried from the head the fixer started at. The commit summary is
 * persisted next to the following round's reports. Only call it once both reviewers of the round have finished.
 */
export async function runFixer(opts: FixerOptions): Promise<FixerResult> {
  const { round, integrationWorktree: cwd, signal, hint } = opts;
  const log = opts.log ?? (() => undefined);
  const attempts = opts.attempts ?? 3;
  const label = fixerLabel(round, opts.validationRound);
  const step = fixerStep(round, opts.validationRound);
  const promptFor = (attempt: number): string =>
    fixerPrompt(
      opts.specText,
      opts.reports,
      opts.checks,
      opts.validationFailure,
      opts.comments,
      fixerCommentsPath(path.resolve(opts.runDir), round),
      opts.names,
      opts.note,
      {
        ...(opts.escalationFile ? { escalationFile: opts.escalationFile(attempt) } : {}),
        ...(opts.decision ? { decision: opts.decision } : {}),
      },
    );
  const vcs = opts.vcs ?? worktreeVcs(cwd);
  const withLock = opts.withLock ?? (<T>(fn: () => Promise<T>) => fn());

  return withLock(async () => {
    const before = await vcs.head();
    /** What was already dirty when the attempt's fixer started (validation output), kept out of its leftovers. */
    let dirtyAtStart: string[] = [];
    const check = async (exitCode: number, attempt: number): Promise<CheckResult<string>> => {
      let result: CheckResult<string>;
      try {
        result = (await checkInbox(attempt)) ?? (await checkAttempt(exitCode));
      } catch (err) {
        opts.onAgentEnd?.();
        throw err;
      }
      opts.onAgentEnd?.(result.ok ? result.value : undefined);
      return result;
    };
    /** A valid escalation file stops the fixer (its work is dropped); an invalid one is a failed attempt. */
    const checkInbox = async (attempt: number): Promise<CheckResult<string> | undefined> => {
      if (!opts.escalationFile) return undefined;
      const file = opts.escalationFile(attempt);
      const inbox = await readInbox(file);
      if (inbox.kind === "none") return undefined;
      await removeInbox(file);
      if (inbox.kind === "invalid") {
        return { ok: false, reason: { class: "bad_escalation", message: `escalation file is invalid: ${inbox.message}` } };
      }
      await vcs.resetTo(before);
      if (!opts.onEscalation) throw new Error("the fixer escalated without an escalation handler");
      const record = await opts.onEscalation(inbox.file, attempt);
      log(`${step}: escalated (${record.id}): ${record.reason}`);
      throw new EscalatedError(record);
    };
    const checkAttempt = async (exitCode: number): Promise<CheckResult<string>> => {
      if (exitCode !== 0) return { ok: false, reason: { class: "crash", message: `fixer exited with code ${exitCode}` } };
      if (await vcs.commitLeftovers(`Fixer (${step}): changes the agent left uncommitted`, dirtyAtStart)) {
        log(`${step}: committed changes the fixer left uncommitted`);
      }
      if (!(await vcs.hasNewCommit(before))) {
        return { ok: false, reason: { class: "no_commit", message: "the fixer made no commit" } };
      }
      return { ok: true, value: await vcs.head() };
    };

    const commit = await withRetries({
      attempts,
      label: step,
      hint,
      signal,
      onAttempt: (attempt, previous) => {
        if (previous) log(`${step}: ${previous.message}; retry ${attempt}/${attempts}`);
        else log(`${step}: running the fixer`);
        opts.onAttempt?.(attempt, previous);
      },
      // A retry drops whatever the failed attempt left behind, committed or not.
      prepare: async (attempt) => {
        if (attempt > 1) await vcs.resetTo(before);
      },
      execute: async (attempt) => {
        // A file left by an earlier, killed run of this attempt must not count as this run's escalation.
        const escalationFile = opts.escalationFile?.(attempt);
        if (escalationFile) await removeInbox(escalationFile);
        dirtyAtStart = await vcs.dirty();
        opts.onAgentStart?.(cwd, before, dirtyAtStart);
        try {
          const agent = opts.provider.run({
            role: "fixer",
            prompt: promptFor(attempt),
            cwd,
            signal,
            model: opts.model,
            label,
            ...(escalationFile ? { escalationFile } : {}),
          });
          for await (const event of agent.events) {
            if (event.type === "output") log(`[fixer ${label}] ${event.text.trimEnd()}`);
          }
          return (await agent.done).exitCode;
        } catch (err) {
          // `check` reports the end of an agent that returned.
          opts.onAgentEnd?.();
          throw err;
        }
      },
      check,
    });

    // Every commit of the attempt, newest first: a leftover commit by the tool must not hide the fixer's own message.
    const summary = await vcs.messages(before, commit);
    const file = fixerSummaryPath(opts.runDir, round, opts.validationRound);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${summary}\n`);
    return { commit, summary };
  });
}
