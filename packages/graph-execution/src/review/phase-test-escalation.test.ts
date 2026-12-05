import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixture, repo, runReview } from "../__fixtures__/review-phase.js";
import { applyResolutionOffline } from "../escalation/resolve.js";
import { loadEscalations } from "../escalation/store.js";
import { loadWaivers, waiversPath } from "../escalation/waivers.js";
import { createFakeProvider, type FakeProvider, fakeScriptSchema } from "../providers/fake.js";
import { RunEmitter } from "../runner/events.js";
import { RetryHub } from "../runner/retry-hub.js";
import { resume } from "../runner/run.js";
import { reportSchema } from "./report.js";

// plan-ok: P1 (must) "Login works", P2 (should) "Expired token".
const tasksDir = fixture("plan-ok");

const QUESTION = [{ id: "q1", question: "Which card is right?" }];
const pass = (id: string) => ({ id, verdict: "pass", evidence: "ok" });
const failP1 = { report: { cases: [{ id: "P1", verdict: "fail", evidence: "shows the Paused card" }, pass("P2")] } };
const passing = { report: { cases: [pass("P1"), pass("P2")] } };
const testerEscalates = {
  report: { cases: [{ id: "P1", verdict: "blocked", evidence: "P1 says Waiting; spec §3 says Paused" }, pass("P2")] },
  escalate: { reason: "P1 contradicts the spec", evidence: "P1 vs spec §3", cases: ["P1"], questions: QUESTION },
};

const fixerCalls = (p: FakeProvider) => p.calls.filter((c) => c.role === "fixer" && /^fix-r\d+$/.test(c.label));
const runDirOf = async (): Promise<string> => {
  const root = path.join(repo, ".graph-execution");
  return path.join(root, (await readdir(root))[0]!);
};
const readState = async (runDir: string) => JSON.parse(await readFile(path.join(runDir, "state.json"), "utf8"));
const testerReport = async (runDir: string, round: number) =>
  reportSchema.parse(JSON.parse(await readFile(path.join(runDir, "reports", `round${round}`, "tester.json"), "utf8")));

/** The `@review` escalation flow: every tester round fails P1 (must). */
const exhausting = (rounds: number) =>
  Object.fromEntries([...Array(rounds).keys()].map((r) => [`tester:tester-r${r}`, { attempts: [failP1] }]));

describe("tester escalation (T1, T2)", () => {
  it("records @tester, waits before any fix pass, and a waive ends the review with exit 0", async () => {
    const hub = new RetryHub();
    const events = new RunEmitter();
    const opened: unknown[] = [];
    const statuses: string[] = [];
    events.on("escalation:open", (e) => opened.push(e));
    events.on("agent:status", ({ agent, status }) => agent === "tester" && statuses.push(status));
    const running = runReview({ "tester:tester-r0": { attempts: [testerEscalates] } }, { retry: hub, tasksDir, events });
    await hub.whenEscalationWaiting();
    const runDir = await runDirOf();
    const [record] = await loadEscalations(runDir);
    expect(record).toMatchObject({
      id: "E1",
      node: "@tester",
      source: "tester",
      status: "open",
      round: 0,
      cases: ["P1"],
      findings: ["plan-P1"],
    });
    expect(opened).toEqual([{ id: "E1", node: "@tester", source: "tester", findings: ["plan-P1"], cases: ["P1"] }]);
    expect(statuses).toEqual(["escalated"]);
    expect((await readState(runDir)).escalations).toEqual([{ id: "E1", node: "@tester", status: "open" }]);
    const report = await testerReport(runDir, 0);
    expect(report.cases?.find((c) => c.id === "P1")?.verdict).toBe("blocked");
    // Kept open but minor while it waits: the fixer doesn't work on it.
    expect(report.findings.find((f) => f.id === "plan-P1")).toMatchObject({ severity: "minor", status: "open" });

    expect(
      await hub.submitResolution({ escalationIds: ["E1"], action: "continue", waive: ["plan-P1"], guidance: "The Paused card is right" }),
    ).toEqual({ ok: true, requeued: [] });
    const { result, provider } = await running;
    expect(result.exitCode).toBe(0);
    expect(fixerCalls(provider)).toHaveLength(0);
    const final = await testerReport(runDir, 0);
    expect(final.cases?.find((c) => c.id === "P1")).toMatchObject({ verdict: "waived", evidence: "The Paused card is right" });
    expect(final.findings.some((f) => f.id === "plan-P1")).toBe(false);
    expect(await loadWaivers(runDir)).toEqual([
      { findingId: "plan-P1", escalationId: "E1", reason: "The Paused card is right", at: expect.any(String) },
    ]);
    expect(existsSync(waiversPath(runDir))).toBe(true);
  });

  it("continue with guidance sends the escalated case to the next fix pass, with the decision", async () => {
    const hub = new RetryHub();
    const running = runReview(
      { "tester:tester-r0": { attempts: [testerEscalates] }, "tester:tester-r1": { attempts: [passing] } },
      { retry: hub, tasksDir },
    );
    await hub.whenEscalationWaiting();
    await hub.submitResolution({ escalationIds: ["E1"], action: "continue", guidance: "Show the Waiting card" });
    const { result, provider, ctx } = await running;
    expect(result.exitCode).toBe(0);
    const calls = fixerCalls(provider);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain("## Decision");
    expect(calls[0]!.prompt).toContain("Show the Waiting card");
    expect((await testerReport(ctx.runDir, 0)).findings.find((f) => f.id === "plan-P1")?.severity).toBe("major");
  });

  it("abort ends the review exhausted (exit 1) without aborting the run", async () => {
    const hub = new RetryHub();
    const running = runReview({ "tester:tester-r0": { attempts: [testerEscalates] } }, { retry: hub, tasksDir });
    await hub.whenEscalationWaiting();
    await hub.submitResolution({ escalationIds: ["E1"], action: "abort" });
    const { result, provider, ctx } = await running;
    expect(result.exitCode).toBe(1);
    expect(fixerCalls(provider)).toHaveLength(0);
    const state = await readState(ctx.runDir);
    expect(state.status).not.toBe("aborted");
    expect(state.review).toMatchObject({ phase: "done", ended: "exhausted" });
  });

  it("ignores an invalid tester escalation file; the report still counts", async () => {
    const hub = new RetryHub();
    const { result, provider, ctx } = await runReview(
      { "tester:tester-r0": { attempts: [{ ...passing, escalate: { reason: "r", evidence: "e", questions: QUESTION } }] } },
      { retry: hub, tasksDir },
    );
    expect(result.exitCode).toBe(0);
    expect(await loadEscalations(ctx.runDir)).toEqual([]);
    expect(fixerCalls(provider)).toHaveLength(0);
    const tester = provider.calls.find((c) => c.role === "tester")!;
    expect(tester.prompt).toContain("contradicts the specification");
    expect(tester.escalationFile).toContain(path.join("escalations", "inbox"));
  });

  it("gives the tester no escalation path without a hub", async () => {
    const { result, provider } = await runReview({ "tester:tester-r0": { attempts: [passing] } }, { tasksDir });
    expect(result.exitCode).toBe(0);
    const tester = provider.calls.find((c) => c.role === "tester")!;
    expect(tester.prompt).not.toContain("contradicts the specification");
    expect(tester.escalationFile).toBeUndefined();
  });
});

describe("automatic @review escalation (T3, T4, T5)", () => {
  it("escalates when the passes are spent, gives exactly one more pass, then only waive or abort", async () => {
    const hub = new RetryHub();
    const running = runReview(exhausting(3), { retry: hub, tasksDir, config: { fixPasses: 1 } });
    await hub.whenEscalationWaiting();
    const runDir = await runDirOf();
    const [e1] = await loadEscalations(runDir);
    expect(e1).toMatchObject({ id: "E1", node: "@review", source: "review", round: 1, autoEscalation: 1, findings: ["plan-P1"] });
    expect(e1!.reason).toBe("1 blocking finding(s) still open after 1 fix pass(es)");
    expect(e1!.evidence).toContain("plan-P1");
    expect(e1!.evidence).toContain("shows the Paused card");
    expect(e1!.questions[0]!.suggestedOptions).toEqual(["Waive", "Fix with guidance", "Stop"]);
    const waiting = await readState(runDir);
    expect(waiting.status).not.toBe("failed");
    expect(waiting.review).toMatchObject({ phase: "review", round: 1, autoEscalations: 1 });

    await hub.submitResolution({ escalationIds: ["E1"], action: "continue", guidance: "Show the question inside the Paused card" });
    await hub.whenEscalationWaiting();
    const records = await loadEscalations(runDir);
    expect(records.map((r) => [r.id, r.node, r.status, r.autoEscalation])).toEqual([
      ["E1", "@review", "resolved", 1],
      ["E2", "@review", "open", 2],
    ]);
    expect((await readState(runDir)).review).toMatchObject({ round: 2, autoEscalations: 2 });

    expect(await hub.submitResolution({ escalationIds: ["E2"], action: "continue", guidance: "try again" })).toMatchObject({
      ok: false,
      status: 400,
      code: "fix_budget_spent",
    });
    await hub.submitResolution({ escalationIds: ["E2"], action: "abort" });
    const { result, provider, ctx } = await running;
    expect(result.exitCode).toBe(1);
    const fixes = fixerCalls(provider);
    expect(fixes.map((c) => c.label)).toEqual(["fix-r1", "fix-r2"]);
    expect(fixes[1]!.prompt).toContain("Show the question inside the Paused card");
    expect(fixes[0]!.prompt).not.toContain("Show the question inside the Paused card");
    expect(fixes[0]!.prompt).toContain("Don't spend more passes on it.");
    const state = await readState(ctx.runDir);
    expect(state.status).not.toBe("aborted");
    expect(state.review).toMatchObject({ phase: "done", ended: "exhausted" });
  });

  it("a waive on the second escalation ends the review with exit 0 and the case waived", async () => {
    const hub = new RetryHub();
    const running = runReview(exhausting(3), { retry: hub, tasksDir, config: { fixPasses: 1 } });
    await hub.whenEscalationWaiting();
    await hub.submitResolution({ escalationIds: ["E1"], action: "continue", guidance: "one more" });
    await hub.whenEscalationWaiting();
    await hub.submitResolution({ escalationIds: ["E2"], action: "continue", waive: ["plan-P1"], guidance: "accept it" });
    const { result, ctx } = await running;
    expect(result.exitCode).toBe(0);
    expect((await testerReport(ctx.runDir, 2)).cases?.find((c) => c.id === "P1")).toMatchObject({ verdict: "waived", evidence: "accept it" });
  });

  it("without a hub (escalation off), an exhausted review ends as before: exit 1, no escalation", async () => {
    const { result, provider, ctx } = await runReview(exhausting(2), { tasksDir, config: { fixPasses: 1 } });
    expect(result.exitCode).toBe(1);
    expect(fixerCalls(provider)).toHaveLength(1);
    expect(await loadEscalations(ctx.runDir)).toEqual([]);
    expect(existsSync(path.join(ctx.runDir, "escalations"))).toBe(false);
  });
});

describe("resume (T8)", () => {
  it("returns to the same @review wait and keeps the escalation count and waivers", async () => {
    const hub = new RetryHub();
    const running = runReview(exhausting(1), { retry: hub, tasksDir, config: { fixPasses: 0 } });
    await hub.whenEscalationWaiting();
    hub.quit();
    const { result, ctx } = await running;
    expect(result.exitCode).toBe(2);
    expect((await readState(ctx.runDir)).review).toMatchObject({ phase: "review", round: 0, autoEscalations: 1 });

    // A `continue` applied to the stopped run: the resumed run gives the one extra pass, with the guidance.
    await applyResolutionOffline(ctx.runDir, { escalationIds: ["E1"], action: "continue", guidance: "use the Paused card" });
    const provider = createFakeProvider(fakeScriptSchema.parse({ "tester:tester-r1": { attempts: [failP1] } }));
    const hub2 = new RetryHub();
    const resumed = resume({ cwd: repo, runId: ctx.runId, providerInstance: provider, retry: hub2, log: () => {} });
    await hub2.whenEscalationWaiting();
    expect(fixerCalls(provider).map((c) => c.label)).toEqual(["fix-r1"]);
    expect(fixerCalls(provider)[0]!.prompt).toContain("use the Paused card");
    const records = await loadEscalations(ctx.runDir);
    expect(records.map((r) => [r.id, r.node, r.status, r.autoEscalation])).toEqual([
      ["E1", "@review", "resolved", 1],
      ["E2", "@review", "open", 2],
    ]);
    expect((await readState(ctx.runDir)).review).toMatchObject({ autoEscalations: 2 });
    expect(await hub2.submitResolution({ escalationIds: ["E2"], action: "continue" })).toMatchObject({ ok: false, code: "fix_budget_spent" });
    hub2.quit();
    expect((await resumed).exitCode).toBe(2);

    // Waived while stopped: the resumed run keeps the waiver and ends with exit 0.
    await applyResolutionOffline(ctx.runDir, { escalationIds: ["E2"], action: "continue", waive: ["plan-P1"] });
    const again = await resume({ cwd: repo, runId: ctx.runId, providerInstance: createFakeProvider({}), retry: new RetryHub(), log: () => {} });
    expect(again.exitCode).toBe(0);
    expect((await testerReport(ctx.runDir, 1)).cases?.find((c) => c.id === "P1")).toMatchObject({
      verdict: "waived",
      evidence: "waived by the arbiter",
    });
    expect(await loadWaivers(ctx.runDir)).toHaveLength(1);
    expect((await readState(ctx.runDir)).review).toMatchObject({ phase: "done", autoEscalations: 2 });
  });

  it("returns to the same @tester wait after a resume", async () => {
    const hub = new RetryHub();
    const running = runReview({ "tester:tester-r0": { attempts: [testerEscalates] } }, { retry: hub, tasksDir });
    await hub.whenEscalationWaiting();
    hub.quit();
    const { ctx } = await running;
    const provider = createFakeProvider({});
    const hub2 = new RetryHub();
    const resumed = resume({ cwd: repo, runId: ctx.runId, providerInstance: provider, retry: hub2, log: () => {} });
    await hub2.whenEscalationWaiting();
    expect(provider.calls.filter((c) => c.role === "tester")).toHaveLength(0);
    expect((await loadEscalations(ctx.runDir)).map((r) => r.id)).toEqual(["E1"]);
    await hub2.submitResolution({ escalationIds: ["E1"], action: "continue", waive: ["plan-P1"] });
    expect((await resumed).exitCode).toBe(0);
  });
});
