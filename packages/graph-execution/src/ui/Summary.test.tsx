import path from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { RunEnd } from "../runner/events.js";
import type { Report } from "../review/report.js";
import { shellPath, Summary, summaryLines } from "./Summary.js";

const runDir = "/repo/.graph-execution/r1";
const blocker = {
  id: "F1",
  severity: "blocker" as const,
  file: "src/a.ts",
  line: 3,
  description: "Crashes on empty input.",
  failureScenario: "Calling parse('') throws.",
  status: "not_fixed" as const,
};
const minor = { id: "F2", severity: "minor" as const, description: "Naming could be clearer.", status: "open" as const };
const reports = (code: Report["findings"]): Report[] => [
  { round: 1, reviewer: "code", findings: code },
  { round: 1, reviewer: "tester", notes: ["live test not performed: no start script"], findings: [{ ...minor, id: "T1" }] },
];
const end = (change: Partial<RunEnd>): RunEnd => ({
  runId: "r1",
  branch: "graph/r1",
  exitCode: 0,
  reports: reports([minor]),
  fixPasses: 3,
  runDir,
  ...change,
});

describe("summaryLines", () => {
  it("names the reports by the reviewers' names from a reviewers file", () => {
    const security: Report = { round: 1, reviewer: "security", findings: [{ ...blocker, id: "security-F1" }] };
    const lines = summaryLines(
      end({ exitCode: 1, reports: [...reports([minor]), security], reviewerNames: { code: "Code review", tester: "Live test", security: "Security checks" } }),
    );
    expect(lines.some((l) => /^ {2}Security checks +1 +0 +0/.test(l))).toBe(true);
    expect(lines.some((l) => /^ {2}Code review +0/.test(l))).toBe(true);
    expect(lines).toContain("  - [Security checks] security-F1 (blocker) src/a.ts:3: Crashes on empty input.");
    expect(lines).toContain("  - [Code review] F2 (minor): Naming could be clearer.");
  });

  it("counts waived test cases apart and lists them with their reasons", () => {
    const tester: Report = {
      round: 2,
      reviewer: "tester",
      findings: [],
      cases: [
        { id: "P1", verdict: "waived", evidence: "The Paused card is right", title: "Login works" },
        { id: "P2", verdict: "pass", evidence: "ok" },
      ],
    };
    const lines = summaryLines(end({ reports: [tester] }));
    expect(lines).toContain("Test plan: 1/2 passed (1 waived)");
    expect(lines).toContain("Waived test cases:");
    expect(lines).toContain("  - P1 (Login works): The Paused card is right");
  });

  it("lists the loop stops, and has no such section without any", () => {
    const stops = [
      { label: "2", why: "it made the same tool call 5 times in a row: Bash" },
      { label: "fix-1", why: "it made the same tool call 5 times in a row: Read" },
    ];
    const lines = summaryLines(end({ loopStops: stops }));
    expect(lines).toContain("Loop stops:");
    expect(lines).toContain("  2: it made the same tool call 5 times in a row: Bash");
    expect(lines).toContain("  fix-1: it made the same tool call 5 times in a row: Read");
    expect(summaryLines(end({})).join("\n")).not.toContain("Loop stops");
  });

  it("shows zeros in the findings table when every finding is fixed", () => {
    const fixed = { ...blocker, status: "fixed" as const };
    const lines = summaryLines(end({ reports: reports([fixed]).slice(0, 1) }));
    expect(lines).toContain("  code review          0        0        0");
  });

  it("exit 0: branch, counts by severity, minors, tester notes and how to merge", () => {
    const lines = summaryLines(end({}));
    expect(lines[0]).toBe("Run r1 finished: no open blocker or major finding");
    expect(lines).toContain("branch graph/r1");
    expect(lines).toContain("exit code 0 (clean)");
    expect(lines).toContain("Findings of the last review (round 1):");
    expect(lines.find((l) => l.includes("blocker") && l.includes("minor"))).toMatch(/blocker +major +minor$/);
    expect(lines).toContain("  code review          0        0        1");
    expect(lines).toContain("  live test            0        0        1");
    expect(lines).toContain("  - [code review] F2 (minor): Naming could be clearer.");
    expect(lines).toContain("  - [live test] T1 (minor): Naming could be clearer.");
    expect(lines).toContain("Notes:");
    expect(lines).toContain("  - live test not performed: no start script");
    expect(lines).not.toContain("Open blockers and majors:");
    expect(lines).toContain("  - inspect the commits: git log graph/r1");
    expect(lines).toContain("  - bring it into your branch: git merge --squash --no-commit graph/r1");
    expect(lines.join("\n")).not.toContain("--resume");
  });

  it("exit 1: the open blockers and majors, where the reports are, and no merge before fixing them", () => {
    const lines = summaryLines(end({ exitCode: 1, reports: reports([blocker, minor]) }));
    expect(lines[0]).toBe("Run r1 finished with 1 open blocker/major finding(s) after 3 fix pass(es)");
    expect(lines).toContain("exit code 1 (review loop exhausted)");
    expect(lines).toContain("  code review          1        0        1");
    expect(lines).toContain("Open blockers and majors:");
    expect(lines).toContain("  - [code review] F1 (blocker) src/a.ts:3: Crashes on empty input.");
    expect(lines).toContain("  - [code review] F2 (minor): Naming could be clearer.");
    expect(lines).toContain(`  - read the open findings in ${path.join(runDir, "reports")}`);
    expect(lines).toContain("  - fix the remaining findings on graph/r1 before merging it: git merge --no-ff graph/r1");
  });

  it("exit 2: the failing step and the exact resume command", () => {
    const lines = summaryLines(
      end({
        exitCode: 2,
        reports: [],
        abort: { step: "task 2", message: "task 2 failed after 3 attempts", hint: "graph-execution --resume --run r1" },
      }),
    );
    expect(lines[0]).toBe("Run r1 aborted at task 2: task 2 failed after 3 attempts");
    expect(lines).toContain("exit code 2 (aborted)");
    expect(lines).toContain("  no review has run yet");
    expect(lines).not.toContain("Minor findings:");
    expect(lines).toContain("  - resume the run: graph-execution --resume --run r1");
    expect(lines).toContain(`  - state, worktrees and logs are kept in ${runDir}`);
    expect(lines.join("\n")).not.toContain("git merge");
  });
});

describe("Summary", () => {
  it("renders the same content in the terminal", () => {
    const app = render(<Summary end={end({ exitCode: 1, reports: reports([blocker]) })} />);
    const frame = app.lastFrame()!;
    expect(frame).toContain("branch graph/r1");
    expect(frame).toContain("Open blockers and majors");
    expect(frame).toContain("F1 (blocker) src/a.ts:3");
    expect(frame).toContain("live test not performed: no start script");
    expect(frame).toContain("git log graph/r1");
    app.unmount();
  });
});

describe("shellPath", () => {
  it("leaves plain paths alone", () => {
    expect(shellPath("src/a.ts", "darwin")).toBe("src/a.ts");
    expect(shellPath("src/a.ts", "win32")).toBe("src/a.ts");
  });

  it("uses POSIX single quotes off Windows and double quotes on it", () => {
    expect(shellPath("my file's.ts", "darwin")).toBe("'my file'\\''s.ts'");
    expect(shellPath("my file's.ts", "win32")).toBe('"my file\'s.ts"');
  });
});

describe("test plan line", () => {
  const tester = (verdicts: Array<"pass" | "fail" | "blocked">): Report => ({
    round: 1,
    reviewer: "tester",
    findings: [],
    cases: verdicts.map((verdict, i) => ({ id: `P${i + 1}`, verdict, priority: "must" as const, title: `case ${i + 1}` })),
  });
  const withTester = (t: Report): RunEnd => end({ reports: [{ round: 1, reviewer: "code", findings: [] }, t] });

  it("shows all passed", () => {
    expect(summaryLines(withTester(tester(["pass", "pass"])))).toContain("Test plan: 2/2 passed");
  });
  it("shows failed and blocked counts", () => {
    expect(summaryLines(withTester(tester(["pass", "fail", "fail", "blocked"])))).toContain(
      "Test plan: 1/4 passed (2 failed, 1 blocked)",
    );
    expect(summaryLines(withTester(tester(["pass", "blocked"])))).toContain("Test plan: 1/2 passed (1 blocked)");
  });
  it("is absent without cases or without a tester report", () => {
    expect(summaryLines(end({})).join("\n")).not.toContain("Test plan");
    expect(summaryLines(end({ reports: [{ round: 1, reviewer: "code", findings: [] }] })).join("\n")).not.toContain("Test plan");
  });
  it("is in the Ink render", () => {
    const { lastFrame } = render(<Summary end={withTester(tester(["pass", "blocked"]))} />);
    expect(lastFrame()).toContain("Test plan: 1/2 passed (1 blocked)");
  });
});
