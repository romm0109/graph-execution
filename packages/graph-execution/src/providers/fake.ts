import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { z } from "zod";
import { PLAN_CONTENT_PATH_PATTERN, PLAN_REFS_PATH_PATTERN, PLAN_RESULT_PATH_PATTERN } from "../plan/prompt.js";
import { REPORT_PATH_PATTERN, SUMMARY_PATH_PATTERN } from "../review/report.js";
import { spawnAgent } from "./spawn.js";
import type { AgentEvent, AgentRun, AgentRunOptions, InteractiveCommand, InteractiveOptions, Provider } from "./types.js";

/** Env var holding the path of the fake provider's JSON script. */
export const FAKE_SCRIPT_ENV = "GRAPH_EXECUTION_FAKE_SCRIPT";

/** Env var naming a file every run appends its `<role>:<label>` line to, so out-of-process tests can count runs. */
export const FAKE_LOG_ENV = "GRAPH_EXECUTION_FAKE_LOG";

/** Env var naming a directory every run writes its prompt to, as `<role>-<label>.md`, for out-of-process tests. */
export const FAKE_PROMPTS_ENV = "GRAPH_EXECUTION_FAKE_PROMPTS";

/** File a `hang` attempt's child process writes its pid to, in the agent's cwd. */
export const FAKE_PID_FILE = ".fake-agent.pid";

/** File an `orphan` attempt's agent writes the pid of the background process it leaves running to. */
export const FAKE_ORPHAN_PID_FILE = ".fake-orphan.pid";

/** One scripted agent run. Unknown keys are ignored so later issues can extend the format. */
const attemptSchema = z.looseObject({
  /** Files to write into the worktree; defaults to `<id>.txt`. */
  write: z.record(z.string(), z.string()).optional(),
  commit: z.boolean().default(true),
  exitCode: z.number().int().default(0),
  /** Simulates a provider error: the run rejects with this message instead of exiting. */
  throw: z.string().optional(),
  /** Spawns a real child process that runs until the signal aborts it; `exitCode` is then the kill's exit code. */
  hang: z.boolean().default(false),
  /** Spawns a real agent process that starts a background process in its group and exits without stopping it. */
  orphan: z.boolean().default(false),
  /**
   * Simulates a model stuck in a loop: emits this many identical `Bash` tool calls (only their `description` differs),
   * then runs until the signal aborts it, exiting 130.
   */
  loop: z.number().int().min(1).optional(),
  /**
   * Reviewer runs only: the report written to the path named in the prompt. An object is written as JSON, with
   * `round` and `reviewer` filled in from the label (`code-r<N>`); a string is written as is; `null` writes nothing.
   * Absent means a valid report without findings.
   */
  report: z.union([z.string(), z.record(z.string(), z.unknown()), z.null()]).optional(),
  /** Summarizer runs only: the failure summary written to the path named in the prompt; a string as is, an object as JSON, `null` nothing. */
  summary: z.union([z.string(), z.record(z.string(), z.unknown()), z.null()]).optional(),
  /**
   * Planner runs only: the result written to the path named in the prompt; a string as is, an object as JSON, `null`
   * nothing. Absent means the readiness the content's `NOT-READY` / `NOT-READY: <ref>` lines give: without refs
   * `{ "name": <name>, "ready": true, "questions": [] }`, with refs `{ "name": <name>, "ready": [...], "notReady": [...] }`.
   */
  result: z.union([z.string(), z.record(z.string(), z.unknown()), z.null()]).optional(),
  /**
   * Escalates: writes this object as JSON to the run's `escalationFile` (`"invalid"` writes `{}`), then exits 0
   * without writing or committing anything else. Ignored when the run gives no escalation file. The live tester
   * (role `tester`) escalates and still writes its `report`, as a real tester finishes the round.
   */
  escalate: z.union([z.literal("invalid"), z.record(z.string(), z.unknown())]).optional(),
});

/** `{ "<role>:<label>": { "attempts": [...] } }`; attempts are consumed in order per key. */
export const fakeScriptSchema = z.record(
  z.string(),
  z.looseObject({
    attempts: z.array(attemptSchema).default([]),
    /** `advisor:<id>` entries: the resolution the fake advisor writes to the draft file on the line `draft`. */
    draft: z.unknown().optional(),
  }),
);

export type FakeScript = z.infer<typeof fakeScriptSchema>;
export type FakeAttempt = z.infer<typeof attemptSchema>;

export interface FakeProvider extends Provider {
  /** Every run so far, in order, so tests can assert on prompts. */
  calls: AgentRunOptions[];
  /** Pids of the child processes spawned by `hang` attempts and of the background processes of `orphan` ones. */
  pids: number[];
}

export interface FakeProviderOptions {
  /** Called once a `hang` attempt's child process is running. */
  onSpawn?: (pid: number, opts: AgentRunOptions) => void;
}

export async function loadFakeScript(file: string | undefined = process.env[FAKE_SCRIPT_ENV]): Promise<FakeScript> {
  if (!file) return {};
  return fakeScriptSchema.parse(JSON.parse(await readFile(file, "utf8")));
}

async function writeReport(opts: AgentRunOptions, attempt: FakeAttempt): Promise<void> {
  const file = REPORT_PATH_PATTERN.exec(opts.prompt)?.[1];
  if (!file || attempt.report === null) return;
  let content: string;
  if (typeof attempt.report === "string") content = attempt.report;
  else {
    const [reviewer, round] = opts.label.split(/-r(?=\d+$)/);
    content = JSON.stringify({ round: Number(round), reviewer, findings: [], ...attempt.report });
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function writeSummary(opts: AgentRunOptions, attempt: FakeAttempt): Promise<void> {
  const file = SUMMARY_PATH_PATTERN.exec(opts.prompt)?.[1];
  if (!file || attempt.summary === null) return;
  const summary = attempt.summary ?? { cause: "the agent failed", verdict: "unclear", why: "nothing more is known" };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof summary === "string" ? summary : JSON.stringify(summary));
}

/** The name the fake planner gives its plan; `-2`, `-3`… when the repository has a spec of that name already. */
export const FAKE_PLAN_NAME = "fake-plan";

/** Reads a file named in the prompt by `pattern`; undefined when the prompt names none or it cannot be read. */
async function promptFile(prompt: string, pattern: RegExp): Promise<string | undefined> {
  const file = pattern.exec(prompt)?.[1];
  if (!file) return undefined;
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The fake planner's readiness, from the content: a line `NOT-READY: <ref>` marks that ref not ready, a line
 * `NOT-READY` (without refs) the whole content.
 */
async function fakeReadiness(prompt: string): Promise<{ refs: string[]; notReady: string[]; unitReady: boolean }> {
  const content = (await promptFile(prompt, PLAN_CONTENT_PATH_PATTERN)) ?? "";
  const refsText = await promptFile(prompt, PLAN_REFS_PATH_PATTERN);
  const refs = refsText ? (JSON.parse(refsText) as { ref: string }[]).map((r) => r.ref) : [];
  const lines = content.split("\n").map((l) => l.trim());
  const marked = new Set(lines.filter((l) => l.startsWith("NOT-READY:")).map((l) => l.slice("NOT-READY:".length).trim()));
  return { refs, notReady: refs.filter((r) => marked.has(r)), unitReady: !lines.includes("NOT-READY") };
}

/**
 * The fake planner: decides readiness from the content's `NOT-READY` lines; when something is ready, writes a spec and
 * a one-task folder under a free name, then `attempt.write` on top (so tests can break the folder), then the result
 * file. Never commits.
 */
async function fakePlan(opts: AgentRunOptions, attempt: FakeAttempt): Promise<AgentEvent[]> {
  const tracked = new Set(
    (await execa("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: opts.cwd })).stdout.split("\n").filter(Boolean),
  );
  let name = FAKE_PLAN_NAME;
  for (let n = 2; tracked.has(`docs/prd/${name}.md`); n++) name = `${FAKE_PLAN_NAME}-${n}`;
  const { refs, notReady, unitReady } = await fakeReadiness(opts.prompt);
  const ready = refs.filter((r) => !notReady.includes(r));
  const anythingReady = refs.length > 0 ? ready.length > 0 : unitReady;
  const files: Record<string, string> = {
    ...(anythingReady
      ? {
          [`docs/prd/${name}.md`]: "# Fake plan\n\n## Problem\n\nPlanned by the fake provider.\n",
          [`.agents/tasks/${name}/1.json`]: `${JSON.stringify({ id: "1", content: "# Write 1.txt\n\nCreate 1.txt.", dependencies: [] })}\n`,
        }
      : {}),
    ...attempt.write,
  };
  const events: AgentEvent[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(opts.cwd, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    events.push({ type: "output", text: `wrote ${rel}\n` });
  }
  const resultFile = PLAN_RESULT_PATH_PATTERN.exec(opts.prompt)?.[1];
  if (resultFile && attempt.result !== null) {
    const result =
      attempt.result ??
      (refs.length > 0
        ? {
            ...(anythingReady ? { name } : {}),
            ready,
            notReady: notReady.map((ref) => ({ ref, questions: [`What is missing for ${ref}?`] })),
          }
        : anythingReady
          ? { name, ready: true, questions: [] }
          : { ready: false, questions: ["What should be built?"] });
    await mkdir(path.dirname(resultFile), { recursive: true });
    await writeFile(resultFile, typeof result === "string" ? result : JSON.stringify(result));
  }
  if (attempt.throw !== undefined) throw new Error(attempt.throw);
  events.push({ type: "exit", code: attempt.exitCode });
  return events;
}

/**
 * The repos of a multi-repo suite's joint workspace (a git folder holding a checkout per repo at `repos/<name>`), in
 * name order; empty elsewhere. A fixer there works in the repos, as a real one is told to: the folder itself is not one.
 */
function jointRepos(cwd: string): string[] {
  const dir = path.join(cwd, "repos");
  if (!existsSync(path.join(cwd, ".git")) || !existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((name) => path.join(dir, name))
    .filter((repo) => existsSync(path.join(repo, ".git")));
}

/**
 * The built fake advisor program (`dist/providers/fake-advisor.js`). From `src` under vitest there is no `.js` next to
 * this file, so the build's copy is used (vitest's global setup builds `dist/` first).
 */
export function fakeAdvisorPath(): string {
  const here = fileURLToPath(new URL("./fake-advisor.js", import.meta.url));
  return existsSync(here) ? here : fileURLToPath(new URL("../../dist/providers/fake-advisor.js", import.meta.url));
}

/**
 * The fake advisor's command line: node running `fake-advisor.js <contextFile> <scriptFile> <id>`. The context file is
 * taken from the first message (`Read <file> and follow it.`), the id from its folder (`escalations/<id>/advisor.md`),
 * the script from GRAPH_EXECUTION_FAKE_SCRIPT (the advisor is a separate process).
 */
export function fakeInteractive(o: InteractiveOptions, env: NodeJS.ProcessEnv = process.env): InteractiveCommand {
  const contextFile = /^Read (.+) and follow it\.$/.exec(o.firstMessage)?.[1] ?? "";
  const id = contextFile ? path.basename(path.dirname(contextFile)) : "E?";
  return { file: process.execPath, args: [fakeAdvisorPath(), contextFile, env[FAKE_SCRIPT_ENV] ?? "", id] };
}

/** Deterministic provider for tests: writes files and commits as scripted instead of running an AI agent. */
export function createFakeProvider(script: FakeScript = {}, options: FakeProviderOptions = {}): FakeProvider {
  const consumed = new Map<string, number>();
  const calls: AgentRunOptions[] = [];
  const pids: number[] = [];

  const nextAttempt = (key: string): FakeAttempt | undefined => {
    const n = consumed.get(key) ?? 0;
    consumed.set(key, n + 1);
    return script[key]?.attempts[n];
  };

  const execute = async (opts: AgentRunOptions, key: string, attemptNo: number): Promise<AgentEvent[]> => {
    const attempt = nextAttempt(key) ?? attemptSchema.parse({});
    if (attempt.escalate !== undefined && opts.escalationFile) {
      await mkdir(path.dirname(opts.escalationFile), { recursive: true });
      await writeFile(opts.escalationFile, attempt.escalate === "invalid" ? "{}" : JSON.stringify(attempt.escalate));
      if (opts.role === "tester") {
        await writeReport(opts, attempt);
        return [
          { type: "output", text: "escalated\n" },
          { type: "exit", code: attempt.exitCode ?? 0 },
        ];
      }
      return [
        { type: "output", text: "escalated\n" },
        { type: "exit", code: 0 },
      ];
    }
    if (opts.role === "planner" && attempt.hang) {
      // A planner that never ends (until the signal stops it): holds a run in `planning`. Writes nothing.
      const agent = spawnAgent(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], opts);
      pids.push(agent.child.pid!);
      options.onSpawn?.(agent.child.pid!, opts);
      return [{ type: "exit", code: await agent.exitCode }];
    }
    if (opts.role === "planner") return fakePlan(opts, attempt);
    // A summarizer works in an empty directory outside any worktree: it writes only its summary.
    const summarizer = opts.role === "summarizer";
    const joint = opts.role === "fixer" ? jointRepos(opts.cwd) : [];
    const defaultFile = joint.length > 0 ? `${path.relative(opts.cwd, joint[0]!).split(path.sep).join("/")}/${opts.label}.txt` : `${opts.label}.txt`;
    const files = summarizer ? {} : (attempt.write ?? { [defaultFile]: `${opts.label}\n` });
    const events: AgentEvent[] = [];
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(opts.cwd, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
      events.push({ type: "output", text: `wrote ${name}\n` });
    }
    if (opts.role === "reviewer" || opts.role === "tester") await writeReport(opts, attempt);
    if (opts.role === "summarizer") await writeSummary(opts, attempt);
    if (attempt.throw !== undefined) throw new Error(attempt.throw);
    if (attempt.orphan) {
      const child = [
        `const bg = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });`,
        `require("fs").writeFileSync(${JSON.stringify(FAKE_ORPHAN_PID_FILE)}, String(bg.pid));`,
        "bg.unref();",
      ].join(" ");
      const code = await spawnAgent(process.execPath, ["-e", child], opts).exitCode;
      pids.push(Number(await readFile(path.join(opts.cwd, FAKE_ORPHAN_PID_FILE), "utf8")));
      events.push({ type: "exit", code });
      return events;
    }
    if (attempt.loop !== undefined) {
      for (let i = 1; i <= attempt.loop; i++) {
        events.push({ type: "tool", name: "Bash", input: { command: "npm test", description: `Run the tests (${i})` } });
      }
      events.push({ type: "exit", code: 130 });
      return events;
    }
    if (attempt.hang) {
      // The child records its pid in the worktree so out-of-process tests can find it.
      const child = `require("fs").writeFileSync(${JSON.stringify(FAKE_PID_FILE)}, String(process.pid)); setInterval(() => {}, 1 << 30);`;
      const agent = spawnAgent(process.execPath, ["-e", child], opts);
      pids.push(agent.child.pid!);
      options.onSpawn?.(agent.child.pid!, opts);
      events.push({ type: "exit", code: await agent.exitCode });
      return events;
    }
    if (attempt.commit && !summarizer) {
      const message = `fake: ${key} attempt ${attemptNo}`;
      if (joint.length > 0) {
        // Each repo that changed gets a commit; with none changed (a scripted write outside `repos/`), the joint
        // folder itself does, as a careless agent's would, and the fix pass sees no commit in any repo.
        let committed = false;
        for (const repo of joint) {
          await execa("git", ["add", "-A"], { cwd: repo });
          const staged = await execa("git", ["diff", "--cached", "--quiet"], { cwd: repo, reject: false });
          if (staged.exitCode === 0) continue;
          await execa("git", ["commit", "-m", message], { cwd: repo });
          committed = true;
        }
        if (!committed) {
          await execa("git", ["add", "-A"], { cwd: opts.cwd });
          await execa("git", ["commit", "--allow-empty", "-m", message], { cwd: opts.cwd });
        }
      } else {
        await execa("git", ["add", "-A"], { cwd: opts.cwd });
        await execa("git", ["commit", "--allow-empty", "-m", message], { cwd: opts.cwd });
      }
    }
    events.push({ type: "exit", code: attempt.exitCode });
    return events;
  };

  return {
    name: "fake",
    calls,
    pids,
    interactive: (o) => fakeInteractive(o),
    run(opts: AgentRunOptions): AgentRun {
      calls.push(opts);
      const key = `${opts.role}:${opts.label}`;
      const logFile = process.env[FAKE_LOG_ENV];
      if (logFile) appendFileSync(logFile, `${key}\n`);
      const promptsDir = process.env[FAKE_PROMPTS_ENV];
      if (promptsDir) {
        mkdirSync(promptsDir, { recursive: true });
        writeFileSync(path.join(promptsDir, `${opts.role}-${opts.label.replace(/[^\w.-]+/g, "-")}.md`), opts.prompt);
      }
      // A looping attempt's events come out at once, but its process runs until it is stopped.
      const looping = script[key]?.attempts[consumed.get(key) ?? 0]?.loop !== undefined;
      const work = execute(opts, key, (consumed.get(key) ?? 0) + 1);
      const done = work.then(async (events) => {
        if (looping && !opts.signal.aborted) {
          await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
        }
        const exit = events.at(-1);
        return { exitCode: exit?.type === "exit" ? exit.code : 0 };
      });
      async function* events(): AsyncIterable<AgentEvent> {
        yield* await work;
      }
      return { events: events(), done };
    },
  };
}
