import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { writeFakeBin } from "./__fixtures__/fake-bin.js";
import { gitOut, tempRepo } from "./__fixtures__/repo.js";
import { addRepoTasks, withProject } from "./__fixtures__/suite.js";
import { FAKE_PID_FILE } from "./providers/fake.js";
import { findOnPath } from "./providers/index.js";

// Runs the built entry; vitest.global-setup.ts builds dist/ before the suite.
const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.join(root, "dist", "cli.js");
const fixture = (name: string): string => path.join(root, "src", "__fixtures__", name);
const spec = fixture("spec.md");

const run = (args: string[], cwd = root, env: Record<string, string> = {}) =>
  execa("node", [cli, ...args], { cwd, env, reject: false });

/** Runs the CLI with human review and answers the pause with Apply on the in-process web server. */
async function runReviewed(args: string[], cwd: string, action = "apply") {
  const child = execa("node", [cli, ...args], { cwd, reject: false });
  let out = "";
  let posted = false;
  child.stdout?.on("data", async (chunk: Buffer) => {
    out += chunk.toString();
    const url = /waiting for your review: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out)?.[1];
    if (!url || posted) return;
    posted = true;
    const origin = url.replace(/\/$/, "");
    await fetch(`${url}review/${action}`, { method: "POST", headers: { origin } });
  });
  return child;
}

/**
 * A PATH on which only `node` and `git` can be found, so no provider CLI is. Their own directories are not enough: a
 * provider installed globally with npm sits next to `node`. POSIX gets a folder of symlinks; Windows, where symlinks
 * need extra rights, falls back to the two directories.
 */
async function onlyNodeAndGit(repo: string): Promise<string> {
  const git = findOnPath("git", repo)!;
  if (process.platform === "win32") return [path.dirname(process.execPath), path.dirname(git)].join(path.delimiter);
  const bin = await mkdtemp(path.join(repo, ".bin-"));
  await symlink(process.execPath, path.join(bin, "node"));
  await symlink(git, path.join(bin, "git"));
  return bin;
}

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const repo = await tempRepo();
  try {
    await fn(repo);
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe("graph-execution CLI", () => {
  it("lists in RUN_VALUE_OPTIONS every run option that takes a value (KAN-88 F6)", async () => {
    const { RUN_VALUE_OPTIONS } = await import("./state/paths.js");
    const res = await run(["--help"]);
    const options = res.stdout.split("Commands:")[0] ?? "";
    const valued = [...options.matchAll(/(--[a-z][a-z-]*) [<[]/g)].map((m) => m[1]);
    expect(valued.length).toBeGreaterThan(0);
    expect([...valued].sort()).toEqual([...RUN_VALUE_OPTIONS].sort());
  });

  it("prints the layers of a valid graph, runs it with the fake provider and exits 0", () =>
    withRepo(async (repo) => {
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("1 | 2 3 | 4");
      expect(res.stdout).toContain("1. 1");
      expect(res.stdout).toContain("2. 2 3");
      expect(res.stdout).toContain("3. 4");
      const runId = /Run (\S+):/.exec(res.stdout)?.[1];
      expect(runId).toBeDefined();
      expect((await gitOut(repo, ["ls-tree", "--name-only", `graph/${runId}`])).split("\n")).toEqual(
        expect.arrayContaining(["1.txt", "2.txt", "3.txt", "4.txt"]),
      );
      // The result is left on main as uncommitted changes, nothing committed.
      await gitOut(repo, ["add", "-A"]);
      expect(await gitOut(repo, ["diff", "--cached", "--name-only", `graph/${runId}`])).toBe("");
      expect(await gitOut(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
      expect(res.stdout).toContain("as uncommitted changes");
    }));

  it("exits 2 when a scripted task makes no commit three times", () =>
    withRepo(async (repo) => {
      const script = path.join(repo, ".git", "fake-script.json");
      await writeFile(
        script,
        JSON.stringify({
          "task:1": {
            attempts: [{ commit: false, write: {} }, { commit: false, write: {} }, { commit: false, write: {} }],
          },
        }),
      );
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo, {
        GRAPH_EXECUTION_FAKE_SCRIPT: script,
      });
      expect(res.exitCode).toBe(2);
      expect(res.stdout).toContain("aborted at task 1");
      expect(res.stdout).toMatch(/to resume: graph-execution --resume --run \d{8}-\d{6}-[0-9a-f]{4}/);
    }));

  it("exits 2 with a clear error for an unknown config key, before creating a run", () =>
    withRepo(async (repo) => {
      await writeFile(path.join(repo, "graph-execution.config.json"), JSON.stringify({ setpu: ["npm ci"] }));
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("graph-execution.config.json");
      expect(res.stderr).toContain("setpu");
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("exits 2 for a missing --reviewers file, before creating a run", () =>
    withRepo(async (repo) => {
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--reviewers", "nope.json"], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("reviewers file not found");
      expect(res.stderr).toContain("nope.json");
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("exits 2 for suite --project with --feature", () =>
    withProject(["api", "web"], async (p) => {
      await addRepoTasks(p.dir, "api", ["api1"]);
      const res = await run(["suite", "--project", ".", "--feature", "a:b", "--provider", "fake"], p.dir);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("--project takes no --feature");
      expect(existsSync(path.join(p.dir, ".graph-execution"))).toBe(false);
    }));

  it("exits 2 for a project.json with one repo, before creating a suite", () =>
    withProject(["api"], async (p) => {
      await addRepoTasks(p.dir, "api", ["api1"]);
      const res = await run(["suite", "--project", ".", "--provider", "fake"], p.dir);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("repos: at least 2 repos");
      expect(existsSync(path.join(p.dir, ".graph-execution"))).toBe(false);
    }));

  it("exits 2 for a project repo with uncommitted changes, naming the repo", () =>
    withProject(["api", "web"], async (p) => {
      await addRepoTasks(p.dir, "api", ["api1"]);
      await writeFile(path.join(p.repos.api!, "untracked.txt"), "x\n");
      const res = await run(["suite", "--project", p.dir, "--provider", "fake"], p.repos.web);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("api: working tree has uncommitted changes");
      expect(existsSync(path.join(p.dir, ".graph-execution"))).toBe(false);
    }));

  it("exits 2 for an invalid suite --reviewers file, before creating a suite", () =>
    withRepo(async (repo) => {
      const res = await run(["suite", "--feature", "a:PRD-a.md", "--feature", "b:PRD-b.md", "--provider", "fake", "--reviewers", "nope.json"], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("reviewers file not found");
      expect(res.stderr).toContain("nope.json");
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("exits 2 for suite --resume with --reviewers", () =>
    withRepo(async (repo) => {
      const res = await run(["suite", "--resume", "--reviewers", "x.json"], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("--resume takes no --reviewers");
    }));

  // Windows has no SIGINT one process can send another: child.kill("SIGINT") terminates it without running handlers.
  it.skipIf(process.platform === "win32")("on SIGINT kills the running agent, keeps the worktree and exits 2", () =>
    withRepo(async (repo) => {
      const script = path.join(repo, ".git", "fake-script.json");
      await writeFile(script, JSON.stringify({ "task:1": { attempts: [{ hang: true }] } }));
      const child = execa("node", [cli, fixture("diamond"), "--spec", spec, "--provider", "fake"], {
        cwd: repo,
        env: { GRAPH_EXECUTION_FAKE_SCRIPT: script },
        reject: false,
      });
      const runsDir = path.join(repo, ".graph-execution");
      let pidFile: string | undefined;
      while (!pidFile) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const runIds = await readdir(runsDir).catch(() => []);
        const candidate = runIds[0] && path.join(runsDir, runIds[0], "worktrees", "task-1-a1", FAKE_PID_FILE);
        if (candidate && existsSync(candidate)) pidFile = candidate;
      }
      const agentPid = Number(await readFile(pidFile, "utf8"));
      child.kill("SIGINT");
      const res = await child;

      expect(res.exitCode).toBe(2);
      expect(res.stdout).toContain("aborted at task 1: task 1 was interrupted");
      expect(res.stdout).toContain("to resume: graph-execution --resume --run");
      expect(() => process.kill(agentPid, 0)).toThrow();
      expect(existsSync(path.dirname(pidFile))).toBe(true);
      const state = JSON.parse(
        await readFile(path.join(path.dirname(path.dirname(path.dirname(pidFile))), "state.json"), "utf8"),
      );
      expect(state.tasks["1"]).toMatchObject({
        status: "running",
        attempts: 1,
      });
    }));

  /** Starts a run whose task 1 hangs, waits for its agent, SIGKILLs the CLI and returns the orphaned agent. */
  async function killedRun(repo: string): Promise<{ script: string; runDir: string; agentPid: number }> {
    const script = path.join(repo, ".git", "fake-script.json");
    await writeFile(script, JSON.stringify({ "task:1": { attempts: [{ hang: true }] } }));
    const child = execa("node", [cli, fixture("diamond"), "--spec", spec, "--provider", "fake"], {
      cwd: repo,
      env: { GRAPH_EXECUTION_FAKE_SCRIPT: script },
      reject: false,
    });
    const runsDir = path.join(repo, ".graph-execution");
    let pidFile: string | undefined;
    while (!pidFile) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const runIds = await readdir(runsDir).catch(() => []);
      const candidate = runIds[0] && path.join(runsDir, runIds[0], "worktrees", "task-1-a1", FAKE_PID_FILE);
      if (candidate && existsSync(candidate)) pidFile = candidate;
    }
    const agentPid = Number(await readFile(pidFile, "utf8"));
    const runDir = path.dirname(path.dirname(path.dirname(pidFile)));
    // The CLI writes the record right after the spawn, but on macOS only after a synchronous `ps` for the start time,
    // so the agent's own pid file can appear first: wait for the record before killing the CLI.
    const record = path.join(runDir, "pids", `${agentPid}.json`);
    for (const until = Date.now() + 5000; !existsSync(record) && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(existsSync(record)).toBe(true);
    child.kill("SIGKILL");
    await child;
    expect(() => process.kill(agentPid, 0)).not.toThrow();
    return { script, runDir, agentPid };
  }

  /** Polls until `pid` is gone; a zombie (reparented to PID 1, not yet reaped) counts as gone. */
  async function gone(pid: number): Promise<boolean> {
    for (const until = Date.now() + 5000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
      try {
        process.kill(pid, 0);
        if (process.platform === "linux") {
          const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
          if (stat === "" || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return true;
        }
      } catch {
        return true;
      }
      if (Date.now() > until) return false;
    }
  }

  const killQuietly = (pid: number | undefined): void => {
    try {
      if (pid !== undefined) process.kill(-pid, "SIGKILL");
    } catch {
      // gone
    }
  };

  it.skipIf(process.platform === "win32")("after a SIGKILL, --resume stops the agent the killed run left running", () =>
    withRepo(async (repo) => {
      let agentPid: number | undefined;
      try {
        const killed = await killedRun(repo);
        agentPid = killed.agentPid;
        await writeFile(killed.script, "{}");
        const res = await run(["--resume"], repo, { GRAPH_EXECUTION_FAKE_SCRIPT: killed.script });
        expect(res.stdout).toContain(`stopped agent 1 (pid ${agentPid})`);
        expect(res.exitCode).toBe(0);
        expect(await gone(agentPid)).toBe(true);
        const left = (await readdir(path.join(killed.runDir, "pids")).catch(() => [])).filter((n) => n.endsWith(".json"));
        expect(left).toEqual([]);
      } finally {
        killQuietly(agentPid);
      }
    }));

  it.skipIf(process.platform === "win32")("after a SIGKILL, clean --yes stops the agent before deleting the run", () =>
    withRepo(async (repo) => {
      let agentPid: number | undefined;
      try {
        const killed = await killedRun(repo);
        agentPid = killed.agentPid;
        const res = await run(["clean", "--yes"], repo);
        expect(res.exitCode).toBe(0);
        expect(await gone(agentPid)).toBe(true);
        expect(existsSync(killed.runDir)).toBe(false);
      } finally {
        killQuietly(agentPid);
      }
    }));

  it("exits 2 outside a git repository", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "graph-execution-"));
    try {
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], dir);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("not inside a git repository");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("reports a cycle and exits 2", async () => {
    const res = await run([fixture("cycle"), "--spec", spec, "--provider", "fake"]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("a -> b -> a");
  });

  it("reports duplicate id, unknown and self dependency in one run", async () => {
    const res = await run([fixture("invalid-mix"), "--spec", spec, "--provider", "fake"]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('duplicate task id "2"');
    expect(res.stderr).toContain('task "1" depends on itself');
    expect(res.stderr).toContain('task "2" depends on unknown task "missing"');
  });

  it("exits 2 for invalid JSON and an empty folder", async () => {
    const bad = await run([fixture("bad-json"), "--spec", spec, "--provider", "fake"]);
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr).toContain("invalid JSON");
    const empty = await run([fixture("empty"), "--spec", spec, "--provider", "fake"]);
    expect(empty.exitCode).toBe(2);
    expect(empty.stderr).toContain("no task files found");
  });

  it("exits 2 when the spec is missing", async () => {
    const res = await run([fixture("diamond"), "--spec", fixture("nope.md"), "--provider", "fake"]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("spec file not found");
  });

  it("exits 2 when the spec is empty", async () => {
    const res = await run([fixture("diamond"), "--spec", fixture("spec-empty.md"), "--provider", "fake"]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("spec file is empty");
  });

  // On Windows chmod only sets the read-only flag: the file stays readable.
  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("exits 2 when the spec is unreadable", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "graph-execution-"));
    const file = path.join(dir, "spec.md");
    try {
      await writeFile(file, "# spec");
      await chmod(file, 0o000);
      const res = await run([fixture("diamond"), "--spec", file, "--provider", "fake"]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("not readable");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("exits 2 when --spec is omitted", async () => {
    const res = await run([fixture("diamond"), "--provider", "fake"]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("--spec");
  });

  it("prints the package version for --version and -v and exits 0 (GE-18)", async () => {
    const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { version: string };
    for (const flag of ["--version", "-v"]) {
      const res = await run([flag]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe(version);
    }
  });

  it("exits 2 for an unknown provider", async () => {
    const res = await run([fixture("diamond"), "--spec", spec, "--provider", "nope"]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("claude, codex, opencode, qwen");
  });

  it("exits 2 at startup when --provider claude is not on the PATH", () =>
    withRepo(async (repo) => {
      const PATH = await onlyNodeAndGit(repo);
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "claude"], repo, { PATH });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('"claude" CLI was not found on the PATH');
    }));

  it("exits 2 at startup when --provider codex is not on the PATH", () =>
    withRepo(async (repo) => {
      const PATH = await onlyNodeAndGit(repo);
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "codex"], repo, { PATH });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('"codex" CLI was not found on the PATH');
    }));

  it("exits 2 at startup when a reviewer's provider is not on the PATH, before creating the run", () =>
    withRepo(async (repo) => {
      const PATH = await onlyNodeAndGit(repo);
      const file = path.join(repo, ".git", "reviewers.json");
      const security = { id: "security", type: "diff", name: "Security", repoFile: "SECURITY_REVIEW.md", provider: "codex" };
      await writeFile(file, JSON.stringify({ reviewers: [security] }));
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--reviewers", file], repo, { PATH });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('reviewer "security"');
      expect(res.stderr).toContain("codex");
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("runs the diamond graph end to end through the codex adapter with a fake codex", () =>
    withRepo(async (repo) => {
      // Fake `codex`: writes a file named after the task's first prompt line and commits it, or an empty report for the reviewer named by the report file.
      const bin = await mkdtemp(path.join(tmpdir(), "graph-execution-bin-"));
      try {
        const fake = path.join(bin, "codex");
        await writeFakeBin(
          fake,
          `#!/usr/bin/env node
const { execFileSync } = require("child_process");
const fs = require("fs");
const argv = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
if (argv[0] !== "exec" || !argv.includes("--dangerously-bypass-approvals-and-sandbox")) process.exit(9);
const report = /absolute path: \`([^\`]+)\`/.exec(prompt);
if (report) {
  fs.writeFileSync(report[1], JSON.stringify({ round: 0, reviewer: require("path").basename(report[1], ".json"), findings: [] }));
  process.exit(0);
}
const name = prompt.split("\\n")[0].replace(/[^A-Za-z]+/g, "-") + ".txt";
fs.writeFileSync(name, "done\\n");
execFileSync("git", ["add", "-A"]);
execFileSync("git", ["commit", "-m", "codex: " + name]);
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "wrote " + name } }));
`,
        );
        const res = await run([fixture("diamond"), "--spec", spec, "--provider", "codex"], repo, {
          PATH: [bin, process.env.PATH ?? ""].join(path.delimiter),
        });
        expect(res.exitCode, res.stdout + res.stderr).toBe(0);
        expect(res.stdout).toContain("wrote Set-up-the-base-.txt");
        const runId = /Run (\S+):/.exec(res.stdout)?.[1];
        expect((await gitOut(repo, ["ls-tree", "--name-only", `graph/${runId}`])).split("\n")).toEqual(
          expect.arrayContaining([
            "Set-up-the-base-.txt",
            "Build-feature-A-.txt",
            "Build-feature-B-.txt",
            "Integrate-A-and-B-.txt",
          ]),
        );
      } finally {
        await rm(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }));

  it("exits 2 at startup when --provider opencode is not on the PATH", () =>
    withRepo(async (repo) => {
      const PATH = await onlyNodeAndGit(repo);
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "opencode"], repo, { PATH });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('"opencode" CLI was not found on the PATH');
    }));

  it("runs the diamond graph end to end through the opencode adapter with a fake opencode", () =>
    withRepo(async (repo) => {
      // Fake `opencode`: writes a file named after the task's first prompt line and commits it, or an empty report for the reviewer named by the report file.
      const bin = await mkdtemp(path.join(tmpdir(), "graph-execution-bin-"));
      try {
        const fake = path.join(bin, "opencode");
        await writeFakeBin(
          fake,
          `#!/usr/bin/env node
const { execFileSync } = require("child_process");
const fs = require("fs");
const argv = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
if (argv[0] !== "run" || !argv.includes("--auto")) process.exit(9);
const report = /absolute path: \`([^\`]+)\`/.exec(prompt);
if (report) {
  fs.writeFileSync(report[1], JSON.stringify({ round: 0, reviewer: require("path").basename(report[1], ".json"), findings: [] }));
  process.exit(0);
}
const name = prompt.split("\\n")[0].replace(/[^A-Za-z]+/g, "-") + ".txt";
fs.writeFileSync(name, "done\\n");
execFileSync("git", ["add", "-A"]);
execFileSync("git", ["commit", "-m", "opencode: " + name]);
console.log(JSON.stringify({ type: "text", part: { type: "text", text: "wrote " + name } }));
`,
        );
        const res = await run([fixture("diamond"), "--spec", spec, "--provider", "opencode"], repo, {
          PATH: [bin, process.env.PATH ?? ""].join(path.delimiter),
        });
        expect(res.exitCode, res.stdout + res.stderr).toBe(0);
        expect(res.stdout).toContain("wrote Set-up-the-base-.txt");
        const runId = /Run (\S+):/.exec(res.stdout)?.[1];
        expect((await gitOut(repo, ["ls-tree", "--name-only", `graph/${runId}`])).split("\n")).toEqual(
          expect.arrayContaining([
            "Set-up-the-base-.txt",
            "Build-feature-A-.txt",
            "Build-feature-B-.txt",
            "Integrate-A-and-B-.txt",
          ]),
        );
      } finally {
        await rm(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }));

  it("exits 2 at startup when --provider qwen is not on the PATH", () =>
    withRepo(async (repo) => {
      const PATH = await onlyNodeAndGit(repo);
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "qwen"], repo, { PATH });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('"qwen" CLI was not found on the PATH');
    }));

  it("runs the diamond graph end to end through the qwen adapter with a fake qwen", () =>
    withRepo(async (repo) => {
      // Fake `qwen`: writes a file named after the task's first prompt line and commits it, or an empty report for the reviewer named by the report file.
      const bin = await mkdtemp(path.join(tmpdir(), "graph-execution-bin-"));
      try {
        const fake = path.join(bin, "qwen");
        await writeFakeBin(
          fake,
          `#!/usr/bin/env node
const { execFileSync } = require("child_process");
const fs = require("fs");
const argv = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
if (!argv.includes("--yolo") || !argv.includes("stream-json")) process.exit(9);
const report = /absolute path: \`([^\`]+)\`/.exec(prompt);
if (report) {
  fs.writeFileSync(report[1], JSON.stringify({ round: 0, reviewer: require("path").basename(report[1], ".json"), findings: [] }));
  process.exit(0);
}
const name = prompt.split("\\n")[0].replace(/[^A-Za-z]+/g, "-") + ".txt";
fs.writeFileSync(name, "done\\n");
execFileSync("git", ["add", "-A"]);
execFileSync("git", ["commit", "-m", "qwen: " + name]);
console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "wrote " + name }] } }));
`,
        );
        const res = await run([fixture("diamond"), "--spec", spec, "--provider", "qwen"], repo, {
          PATH: [bin, process.env.PATH ?? ""].join(path.delimiter),
        });
        expect(res.exitCode, res.stdout + res.stderr).toBe(0);
        expect(res.stdout).toContain("wrote Set-up-the-base-.txt");
        const runId = /Run (\S+):/.exec(res.stdout)?.[1];
        expect((await gitOut(repo, ["ls-tree", "--name-only", `graph/${runId}`])).split("\n")).toEqual(
          expect.arrayContaining([
            "Set-up-the-base-.txt",
            "Build-feature-A-.txt",
            "Build-feature-B-.txt",
            "Integrate-A-and-B-.txt",
          ]),
        );
      } finally {
        await rm(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }));

  it("saves the effective humanReview in state.json and rejects the flags on --resume", () =>
    withRepo(async (repo) => {
      const saved = async (res: { stdout: string }): Promise<boolean> => {
        const id = /Run (\S+):/.exec(res.stdout)![1]!;
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
        return state.humanReview;
      };
      const a = await runReviewed([fixture("diamond"), "--spec", spec, "--provider", "fake", "--human-review"], repo);
      expect(await saved(a)).toBe(true);
      await writeFile(path.join(repo, "graph-execution.config.json"), JSON.stringify({ humanReview: true }));
      const b = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--no-human-review"], repo);
      expect(await saved(b)).toBe(false);
      const r = await run(["--resume", "--human-review"], repo);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain("--resume takes no --human-review or --no-human-review");
    }));

  it("saves the effective escalation in state.json and rejects the flags on --resume", () =>
    withRepo(async (repo) => {
      const saved = async (res: { stdout: string }): Promise<boolean> => {
        const id = /Run (\S+):/.exec(res.stdout)![1]!;
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
        return state.escalation;
      };
      const a = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo);
      expect(a.exitCode).toBe(0);
      expect(await saved(a)).toBe(true);
      // A run without escalations prints no web view line.
      expect(a.stdout).not.toContain("web view:");
      const b = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--no-escalation"], repo);
      expect(await saved(b)).toBe(false);
      await writeFile(path.join(repo, "graph-execution.config.json"), JSON.stringify({ escalation: false }));
      const c = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--escalation"], repo);
      expect(await saved(c)).toBe(true);
      for (const flag of ["--escalation", "--no-escalation"]) {
        const r = await run(["--resume", flag], repo);
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("--resume takes no --escalation or --no-escalation: the setting comes from the saved run");
      }
    }));

  it("runs with --fix-passes 0 --attempts 1, saves the overrides and leaves the config alone (KAN-89)", () =>
    withRepo(async (repo) => {
      const res = await run(
        [fixture("diamond"), "--spec", spec, "--provider", "fake", "--fix-passes", "0", "--attempts", "1"],
        repo,
      );
      expect(res.exitCode).toBe(0);
      const id = /Run (\S+):/.exec(res.stdout)![1]!;
      const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
      expect(state.overrides).toEqual({ fixPasses: 0, attempts: 1 });
      expect(existsSync(path.join(repo, "graph-execution.config.json"))).toBe(false);
    }));

  it("applies --attempts to the run and refuses it on --resume", () =>
    withRepo(async (repo) => {
      const script = path.join(repo, ".git", "fake-script.json");
      await writeFile(
        script,
        JSON.stringify({ "task:1": { attempts: [{ commit: false, write: {} }, { commit: false, write: {} }] } }),
      );
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--attempts", "1"], repo, {
        GRAPH_EXECUTION_FAKE_SCRIPT: script,
      });
      expect(res.exitCode).toBe(2);
      const id = /Run (\S+):/.exec(res.stdout)![1]!;
      const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
      expect(state.tasks["1"].attempts).toBe(1);
      const r = await run(["--resume", "--attempts", "2"], repo);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain("cannot change --attempts on --resume: the run keeps the options it started with");
    }));

  it("reads --config on start, saves it with the run, reads it again on --resume and refuses the flag there", () =>
    withRepo(async (repo) => {
      const script = path.join(repo, ".git", "fake-script.json");
      await writeFile(
        script,
        JSON.stringify({ "task:1": { attempts: [{ commit: false, write: {} }, { commit: false, write: {} }] } }),
      );
      // Outside the repo, so it never shows in the run's changes; attempts 1 makes task 1 fail at once.
      const config = path.join(repo, ".git", "cloud-config.json");
      await writeFile(config, JSON.stringify({ attempts: 1 }));
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--config", config], repo, {
        GRAPH_EXECUTION_FAKE_SCRIPT: script,
      });
      expect(res.exitCode).toBe(2);
      const id = /Run (\S+):/.exec(res.stdout)![1]!;
      const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
      expect(state.configFile).toBe(config);
      expect(state.tasks["1"].attempts).toBe(1);

      const refused = await run(["--resume", "--config", config], repo);
      expect(refused.exitCode).toBe(2);
      expect(refused.stderr).toContain("cannot change --config on --resume: the run keeps the options it started with");

      // The resume hashes and reads the saved file: the repo root has no config, so reading it would refuse the resume.
      const resumed = await run(["--resume"], repo);
      expect(resumed.stderr).not.toContain("changed since the run started");
      expect(resumed.exitCode).toBe(0);

      // The ended run's graph.json, read from this (another) process through the public API.
      const { readRunGraph } = await import("./api.js");
      const graph = await readRunGraph(path.join(repo, ".graph-execution", id));
      expect(graph.nodes.filter((n) => !n.id.startsWith("@")).map((n) => [n.id, n.status])).toEqual([
        ["1", "merged"],
        ["2", "merged"],
        ["3", "merged"],
        ["4", "merged"],
      ]);
      expect(graph.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(["@gate", "@reviewer", "@tester", "@fixer", "@merge"]));
    }));

  it("exits 2 on an invalid --config file", () =>
    withRepo(async (repo) => {
      const config = path.join(repo, ".git", "bad-config.json");
      await writeFile(config, JSON.stringify({ attempt: 1 }));
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--config", config], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain(`invalid config ${config}`);
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("rejects a bad --validate-at before creating a run", () =>
    withRepo(async (repo) => {
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--validate-at", "sometimes"], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("--validate-at");
      expect(res.stderr).toContain("must be task or end");
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("rejects a negative --idle-timeout", () =>
    withRepo(async (repo) => {
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--idle-timeout", "-1"], repo);
      expect(res.exitCode).toBe(2);
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("serves the human review next to the terminal view and ends on Apply", () =>
    withRepo(async (repo) => {
      const res = await runReviewed([fixture("diamond"), "--spec", spec, "--provider", "fake", "--human-review"], repo);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("web view: http://127.0.0.1:");
      expect(res.stdout).toContain("waiting for your review:");
      expect(existsSync(path.join(repo, "4.txt"))).toBe(true);
    }));

  it("starts no web server without human review", () =>
    withRepo(async (repo) => {
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--no-human-review"], repo);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).not.toContain("web view:");
      expect(res.stdout).not.toContain("waiting for your review");
    }));

  describe("--content", () => {
    const content = async (repo: string): Promise<string> => {
      const file = path.join(repo, ".git", "c.md");
      await writeFile(file, "# Build 1.txt\n");
      return file;
    };

    it("plans, runs the plan with --no-plan-gate and applies it", () =>
      withRepo(async (repo) => {
        const res = await run(["--content", await content(repo), "--provider", "fake", "--no-plan-gate"], repo);
        expect(res.exitCode).toBe(0);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        expect(await gitOut(repo, ["log", "--format=%s", `graph/${runId}`])).toContain("Plan: fake-plan");
        expect(await gitOut(repo, ["status", "--porcelain", "--untracked-files=all"])).toContain("?? docs/prd/fake-plan.md");
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", runId, "state.json"), "utf8"));
        expect(state.status).toBe("applied");
      }));

    it("stops at awaiting-approval with exit 5, and refuses --resume of that run", () =>
      withRepo(async (repo) => {
        const res = await run(["--content", await content(repo), "--provider", "fake"], repo);
        expect(res.exitCode).toBe(5);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", runId, "state.json"), "utf8"));
        expect(state.status).toBe("awaiting-approval");
        expect(state.plan.name).toBe("fake-plan");
        const resumed = await run(["--resume", "--run", runId], repo);
        expect(resumed.exitCode).toBe(2);
        expect(resumed.stderr).toContain("--approve-plan");
        expect(resumed.stderr).toContain("--replan <file>");
      }));

    it("runs an approved plan with --resume --approve-plan", () =>
      withRepo(async (repo) => {
        const res = await run(["--content", await content(repo), "--provider", "fake"], repo);
        expect(res.exitCode).toBe(5);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const ok = await run(["--resume", "--run", runId, "--approve-plan"], repo);
        expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", runId, "state.json"), "utf8"));
        expect(state.status).toBe("applied");
        expect((await gitOut(repo, ["ls-tree", "--name-only", `graph/${runId}`])).split("\n")).toContain("1.txt");
        // A finished run is not waiting for approval any more.
        const again = await run(["--resume", "--run", runId, "--approve-plan"], repo);
        expect(again.exitCode).toBe(2);
      }));

    it("plans again with the feedback on --resume --replan", () =>
      withRepo(async (repo) => {
        const res = await run(["--content", await content(repo), "--provider", "fake"], repo);
        expect(res.exitCode).toBe(5);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const fb = path.join(repo, ".git", "fb.md");
        await writeFile(fb, "Split it in two");
        const prompts = await mkdtemp(path.join(tmpdir(), "replan-prompts-"));
        try {
          const again = await run(["--resume", "--run", runId, "--replan", fb], repo, { GRAPH_EXECUTION_FAKE_PROMPTS: prompts });
          expect(again.exitCode, again.stdout + again.stderr).toBe(5);
          const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", runId, "state.json"), "utf8"));
          expect(state.status).toBe("awaiting-approval");
          expect(state.plan.feedback).toEqual(["Split it in two"]);
          const subjects = (await gitOut(repo, ["log", "--format=%s", `graph/${runId}`])).split("\n");
          expect(subjects.filter((l) => l === "Plan: fake-plan")).toHaveLength(1);
          const prompt = await readFile(path.join(prompts, "planner-plan.md"), "utf8");
          expect(prompt).toContain("Split it in two");
          expect(prompt).toContain("git show");
        } finally {
          await rm(prompts, { recursive: true, force: true });
        }
      }));

    it("refuses --approve-plan and --replan in the wrong places", () =>
      withRepo(async (repo) => {
        const file = await content(repo);
        const fb = path.join(repo, ".git", "fb.md");
        await writeFile(fb, "Split it in two");
        const without = await run(["--content", file, "--provider", "fake", "--approve-plan"], repo);
        expect(without.exitCode).toBe(2);
        expect(without.stderr).toContain("--approve-plan can only be used with --resume");
        expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);

        const res = await run(["--content", file, "--provider", "fake"], repo);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const both = await run(["--resume", "--run", runId, "--approve-plan", "--replan", fb], repo);
        expect(both.exitCode).toBe(2);
        expect(both.stderr).toContain("--approve-plan and --replan cannot be used together");
        const missing = await run(["--resume", "--run", runId, "--replan", path.join(repo, "missing.md")], repo);
        expect(missing.exitCode).toBe(2);
        expect(missing.stderr).toContain("feedback file not found");

        const script = path.join(repo, ".git", "fake-script.json");
        await writeFile(script, JSON.stringify({ "task:1": { attempts: [{ commit: false, write: {} }] } }));
        const other = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--attempts", "1"], repo, {
          GRAPH_EXECUTION_FAKE_SCRIPT: script,
        });
        expect(other.exitCode).toBe(2);
        const otherId = /Run (\S+):/.exec(other.stdout)![1]!;
        const notWaiting = await run(["--resume", "--run", otherId, "--approve-plan"], repo);
        expect(notWaiting.exitCode).toBe(2);
        expect(notWaiting.stderr).toContain(`--approve-plan: run ${otherId} is not waiting for approval`);
      }));

    it("approves a sandboxed plan only with GRAPH_EXECUTION_SANDBOX=1", () =>
      withRepo(async (repo) => {
        const res = await run(["--content", await content(repo), "--provider", "fake"], repo, { GRAPH_EXECUTION_SANDBOX: "1" });
        expect(res.exitCode).toBe(5);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const plain = await run(["--resume", "--run", runId, "--approve-plan"], repo);
        expect(plain.exitCode).toBe(2);
        expect(plain.stderr).toContain(`run ${runId} ran in a sandbox`);
        const ok = await run(["--resume", "--run", runId, "--approve-plan"], repo, { GRAPH_EXECUTION_SANDBOX: "1" });
        expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
      }));

    it("exits 2 when the planned task folder is invalid after --plan-attempts rounds, and refuses --plan-attempts on --resume", () =>
      withRepo(async (repo) => {
        const script = path.join(repo, ".git", "fake-script.json");
        const bad = JSON.stringify({ id: "1", content: "x", dependencies: ["1"] });
        await writeFile(script, JSON.stringify({ "planner:plan": { attempts: [{ write: { ".agents/tasks/fake-plan/1.json": bad } }] } }));
        const res = await run(["--content", await content(repo), "--provider", "fake", "--plan-attempts", "1"], repo, {
          GRAPH_EXECUTION_FAKE_SCRIPT: script,
        });
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("planning failed after 1 attempt(s)");
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", runId, "state.json"), "utf8"));
        expect(state.status).toBe("failed");
        expect(state.overrides).toEqual({ planAttempts: 1 });
        expect(state.plan.attempts).toBe(1);
        expect(state.plan.error).toContain("depends on itself");
        const resumed = await run(["--resume", "--run", runId, "--plan-attempts", "2"], repo);
        expect(resumed.exitCode).toBe(2);
        expect(resumed.stderr).toContain("cannot change --plan-attempts on --resume");
      }));

    it("exits 4 with the questions in state.json when the content is not ready", () =>
      withRepo(async (repo) => {
        const file = path.join(repo, ".git", "c.md");
        await writeFile(file, "# Build\nNOT-READY\n");
        const res = await run(["--content", file, "--provider", "fake"], repo);
        expect(res.exitCode).toBe(4);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", runId, "state.json"), "utf8"));
        expect(state.status).toBe("needs-info");
        expect(state.plan.questions).toEqual([{ questions: ["What should be built?"] }]);
      }));

    it("drops the refs that are not ready", () =>
      withRepo(async (repo) => {
        const file = path.join(repo, ".git", "c.md");
        await writeFile(file, "# Build\nNOT-READY: KAN-2\n");
        const refs = path.join(repo, ".git", "refs.json");
        await writeFile(refs, JSON.stringify([{ ref: "KAN-1", title: "One" }, { ref: "KAN-2" }]));
        const res = await run(["--content", file, "--refs", refs, "--provider", "fake"], repo);
        expect(res.exitCode).toBe(5);
        const runId = /Run (\S+):/.exec(res.stdout)![1]!;
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", runId, "state.json"), "utf8"));
        expect(state.plan.dropped).toEqual(["KAN-2"]);
        expect(state.plan.refs).toEqual([{ ref: "KAN-1", title: "One" }, { ref: "KAN-2" }]);
      }));

    it("refuses --refs without --content and a missing, invalid or duplicate refs file before creating a run", () =>
      withRepo(async (repo) => {
        const file = await content(repo);
        const refs = path.join(repo, ".git", "refs.json");
        await writeFile(refs, "[]");
        const without = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--refs", refs], repo);
        expect(without.exitCode).toBe(2);
        expect(without.stderr).toContain("--refs needs --content");
        const cases: [string | undefined, string][] = [
          [undefined, "refs file not found"],
          ["{", "is not valid JSON"],
          [JSON.stringify([{ url: "x" }]), "is invalid"],
          [JSON.stringify([{ ref: "A" }, { ref: "A" }]), "lists A twice"],
        ];
        for (const [text, message] of cases) {
          const f = path.join(repo, ".git", `refs-${message.length}.json`);
          if (text !== undefined) await writeFile(f, text);
          const res = await run(["--content", file, "--refs", f, "--provider", "fake"], repo);
          expect(res.exitCode).toBe(2);
          expect(res.stderr).toContain(message);
        }
        const resumed = await run(["--resume", "--refs", refs], repo);
        expect(resumed.exitCode).toBe(2);
        expect(resumed.stderr).toContain("--resume takes no tasks folder, --spec, --content, --refs or --provider");
        expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
      }));

    it("refuses a tasks folder, --spec, and --no-plan-gate without --content before creating a run", () =>
      withRepo(async (repo) => {
        const file = await content(repo);
        for (const args of [
          [fixture("diamond"), "--content", file, "--provider", "fake"],
          ["--content", file, "--spec", spec, "--provider", "fake"],
        ]) {
          const res = await run(args, repo);
          expect(res.exitCode).toBe(2);
          expect(res.stderr).toContain("--content cannot be used with a tasks folder or --spec: the planner writes them");
        }
        const gate = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--no-plan-gate"], repo);
        expect(gate.exitCode).toBe(2);
        expect(gate.stderr).toContain("--no-plan-gate needs --content");
        const missing = await run(["--content", path.join(repo, "nope.md"), "--provider", "fake"], repo);
        expect(missing.exitCode).toBe(2);
        expect(missing.stderr).toContain("content file not found");
        expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
      }));
  });

  it("refuses --sandbox outside graph-manager before creating a run (KAN-88)", () =>
    withRepo(async (repo) => {
      const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake", "--sandbox"], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("error: --sandbox needs graph-manager");
      expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
    }));

  it("records the sandbox in state.json only when GRAPH_EXECUTION_SANDBOX=1 (KAN-88)", () =>
    withRepo(async (repo) => {
      const state = async (res: { stdout: string }) => {
        const id = /Run (\S+):/.exec(res.stdout)![1]!;
        return JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
      };
      const a = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo, {
        GRAPH_EXECUTION_SANDBOX: "1",
        GRAPH_EXECUTION_SANDBOX_IMAGE: "node:22-bookworm",
      });
      expect(a.exitCode).toBe(0);
      expect((await state(a)).sandbox).toEqual({ image: "node:22-bookworm" });
    }).then(() =>
      withRepo(async (repo) => {
        const b = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo);
        expect(b.exitCode).toBe(0);
        const id = /Run (\S+):/.exec(b.stdout)![1]!;
        const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
        expect(state).not.toHaveProperty("sandbox");
      }),
    ));

  it("resumes a sandboxed run only with GRAPH_EXECUTION_SANDBOX=1 (KAN-88)", () =>
    withRepo(async (repo) => {
      const script = path.join(repo, ".git", "fake-script.json");
      await writeFile(
        script,
        JSON.stringify({
          "task:1": {
            attempts: [{ commit: false, write: {} }, { commit: false, write: {} }, { commit: false, write: {} }],
          },
        }),
      );
      const first = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo, {
        GRAPH_EXECUTION_FAKE_SCRIPT: script,
        GRAPH_EXECUTION_SANDBOX: "1",
      });
      expect(first.exitCode).toBe(2);
      const id = /Run (\S+):/.exec(first.stdout)![1]!;
      const hint = `run ${id} ran in a sandbox: resume it from graph-manager, or with graph-execution --resume --run ${id} --sandbox in a graph-manager terminal`;

      const plain = await run(["--resume"], repo);
      expect(plain.exitCode).toBe(2);
      expect(plain.stderr).toContain(hint);

      const web = await run(["--resume", "--web"], repo, { GRAPH_EXECUTION_HANDOFF: "detached", SSH_CONNECTION: "1" });
      expect(web.exitCode).toBe(2);
      expect(web.stderr).toContain(hint);
      expect(existsSync(path.join(repo, ".graph-execution", id, "web.json"))).toBe(false);

      const empty = path.join(repo, ".git", "empty-script.json");
      await writeFile(empty, "{}");
      const ok = await run(["--resume"], repo, { GRAPH_EXECUTION_SANDBOX: "1", GRAPH_EXECUTION_FAKE_SCRIPT: empty });
      expect(ok.stderr).not.toContain("ran in a sandbox");
      expect(ok.exitCode).toBe(0);
      const state = JSON.parse(await readFile(path.join(repo, ".graph-execution", id, "state.json"), "utf8"));
      expect(state.sandbox).toEqual({ image: "" });
    }));

  it("accepts --resume without --spec and exits 2 when the run does not exist", () =>
    withRepo(async (repo) => {
      const res = await run(["--resume", "--run", "abc"], repo);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("no run abc to resume");
    }));

  it("exits 2 before starting any task when git has no identity", () =>
    withRepo(async (repo) => {
      const home = await mkdtemp(path.join(tmpdir(), "no-identity-home-"));
      try {
        await execa("git", ["config", "--unset", "user.name"], { cwd: repo });
        await execa("git", ["config", "--unset", "user.email"], { cwd: repo });
        await execa("git", ["config", "user.useConfigOnly", "true"], { cwd: repo });
        const res = await execa("node", [cli, fixture("diamond"), "--spec", spec, "--provider", "fake"], {
          cwd: repo,
          reject: false,
          env: {
            HOME: home,
            XDG_CONFIG_HOME: home,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: undefined,
            GIT_AUTHOR_EMAIL: undefined,
            GIT_COMMITTER_NAME: undefined,
            GIT_COMMITTER_EMAIL: undefined,
            EMAIL: undefined,
          },
        });
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("git has no commit identity");
        expect(res.stderr).toContain("git config --global user.name");
        expect(existsSync(path.join(repo, ".graph-execution"))).toBe(false);
        expect(await gitOut(repo, ["for-each-ref", "refs/heads/graph", "refs/heads/graph-task"])).toBe("");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }));

  it("exits 2 at startup for a leftover worktree of a forced run id", () =>
    withRepo(async (repo) => {
      const rid = "20260101-000000-abcd";
      const outside = await mkdtemp(path.join(tmpdir(), "leftover-"));
      await rm(outside, { recursive: true });
      try {
        await execa("git", ["worktree", "add", "-q", "-b", `graph-task/${rid}/2`, outside], { cwd: repo });
        const res = await run([fixture("diamond"), "--spec", spec, "--provider", "fake"], repo, {
          GRAPH_EXECUTION_RUN_ID: rid,
        });
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("cannot start");
        expect(res.stderr).toContain("git worktree remove --force");
        expect(existsSync(path.join(repo, ".graph-execution", rid, "state.json"))).toBe(false);
        expect(await gitOut(repo, ["for-each-ref", `refs/heads/graph/${rid}`])).toBe("");
        expect(existsSync(outside)).toBe(true);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    }));
});
