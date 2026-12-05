import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isFixerNode, isReviewNode, nodeLabel, testerEscalationFileSchema } from "./schema.js";
import { addWaivers, loadWaivers, waivedIds, waiversPath } from "./waivers.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("waivers.json", () => {
  it("is empty when missing, appends, and keeps a finding's first waiver", async () => {
    const runDir = await mkdtemp(path.join(os.tmpdir(), "waivers-"));
    dirs.push(runDir);
    expect(await loadWaivers(runDir)).toEqual([]);
    await addWaivers(runDir, [{ findingId: "plan-T1", escalationId: "E1", reason: "a", at: "t1" }]);
    const all = await addWaivers(runDir, [
      { findingId: "plan-T1", escalationId: "E2", reason: "b", at: "t2" },
      { findingId: "F2", escalationId: "E2", reason: "b", at: "t2" },
    ]);
    expect(all.map((w) => [w.findingId, w.escalationId])).toEqual([
      ["plan-T1", "E1"],
      ["F2", "E2"],
    ]);
    expect(JSON.parse(await readFile(waiversPath(runDir), "utf8"))).toEqual(all);
    expect(waivedIds(await loadWaivers(runDir))).toEqual(new Set(["plan-T1", "F2"]));
  });
});

describe("review nodes", () => {
  it("names and classifies the nodes, the legacy fixer node included", () => {
    expect([isFixerNode("@fixer"), isFixerNode("fixer"), isFixerNode("@review")]).toEqual([true, true, false]);
    expect(["@tester", "@fixer", "fixer", "@review", "2", "@other"].map(isReviewNode)).toEqual([true, true, true, true, false, false]);
    expect(["@tester", "@fixer", "@review", "3"].map(nodeLabel)).toEqual(["live tester", "fixer", "review", "task 3"]);
  });

  it("requires cases in the tester's escalation file", () => {
    const base = { reason: "r", evidence: "e", questions: [{ id: "q1", question: "?" }] };
    expect(testerEscalationFileSchema.safeParse(base).success).toBe(false);
    expect(testerEscalationFileSchema.safeParse({ ...base, cases: [] }).success).toBe(false);
    expect(testerEscalationFileSchema.parse({ ...base, cases: ["T1"] }).cases).toEqual(["T1"]);
  });
});
