import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { Waiver } from "../escalation/waivers.js";
import type { TestPlan } from "../graph/testPlan.js";

export const severitySchema = z.enum(["blocker", "major", "minor"]);
export type Severity = z.infer<typeof severitySchema>;

/** A reviewer's id: `code`, `tester`, or the id of a reviewer from the reviewers file (`security`). */
export const reviewerKindSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
export type ReviewerKind = string;

export const findingSchema = z.object({
  id: z.string().min(1),
  severity: severitySchema,
  file: z.string().optional(),
  line: z.number().int().optional(),
  endLine: z.number().int().optional(),
  side: z.enum(["new", "old"]).optional(),
  description: z.string().min(1),
  /** A concrete scenario in which the defect shows; blockers and majors without one are downgraded to minor. */
  failureScenario: z.string().optional(),
  suggestedFix: z.string().optional(),
  status: z.enum(["open", "fixed", "not_fixed"]),
});
export type Finding = z.infer<typeof findingSchema>;

/** `waived` is set by the tool only, for a case a resolution waived; a tester that reports it gets `fail`. */
export const verdictSchema = z.enum(["pass", "fail", "blocked", "waived"]);
export type Verdict = z.infer<typeof verdictSchema>;
export const caseResultSchema = z.object({
  id: z.string().min(1),
  verdict: verdictSchema,
  evidence: z.string().optional(),
  // Filled in by the tool from the plan, never by the tester:
  title: z.string().optional(),
  priority: z.enum(["must", "should"]).optional(),
});
export type CaseResult = z.infer<typeof caseResultSchema>;

export const commentVerdictSchema = z.object({
  id: z.string().min(1),
  verdict: z.enum(["addressed", "not_addressed"]),
  evidence: z.string().optional(),
});
export type CommentVerdict = z.infer<typeof commentVerdictSchema>;

/** A reviewer's report, `.graph-execution/<run-id>/reports/round<N>/<reviewer>.json` (PRD §7.5). */
export const reportSchema = z.object({
  round: z.number().int().min(0),
  reviewer: reviewerKindSchema,
  summary: z.string().optional(),
  /** Informational notes, e.g. "live test not performed". */
  notes: z.array(z.string()).optional(),
  findings: z.array(findingSchema),
  /** The live tester's verdict for each test plan case. */
  cases: z.array(caseResultSchema).optional(),
  /** The code reviewer's verdict for each open human review comment. */
  comments: z.array(commentVerdictSchema).optional(),
  /** Set by the tool from the reviewer's `blockAt` when it is `blocker`: only blockers keep the loop going. */
  blockAt: z.enum(["blocker"]).optional(),
});
export type Report = z.infer<typeof reportSchema>;

export const SEVERITIES: readonly Severity[] = severitySchema.options;

const SEVERITY_ALIASES: Record<string, Severity> = {
  critical: "blocker",
  high: "major",
  medium: "minor",
  low: "minor",
};
const STATUS_ALIASES: Record<string, Finding["status"]> = {
  "not fixed": "not_fixed",
  "not-fixed": "not_fixed",
  unfixed: "not_fixed",
};

const VERDICT_ALIASES: Record<string, Verdict> = {
  passed: "pass",
  failed: "fail",
  skipped: "blocked",
};

const COMMENT_VERDICT_ALIASES: Record<string, CommentVerdict["verdict"]> = {
  fixed: "addressed",
  done: "addressed",
  yes: "addressed",
  resolved: "addressed",
  not_fixed: "not_addressed",
  open: "not_addressed",
  no: "not_addressed",
  missing: "not_addressed",
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const lower = (v: unknown): unknown => (typeof v === "string" ? v.trim().toLowerCase() : v);
const toInt = (v: unknown): unknown => (typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v);

/**
 * Parses a report file's text: the JSON itself, or the JSON inside a Markdown code fence, which agents sometimes
 * write. Throws on anything else.
 */
export function parseReportText(text: string): unknown {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/.exec(text);
  return JSON.parse(fenced ? fenced[1]! : text);
}

/**
 * Repairs the unambiguous slips agents make in a report before the strict schema check: a bare findings array,
 * missing `round`/`reviewer` (the tool knows them), severity and status in another case or a common alias
 * (`critical`, `high`, `not fixed`), a missing status (`open`), numeric strings for `line`, and numbered finding ids
 * when they are missing. Anything it cannot repair is left for the schema to reject.
 */
export function coerceReport(raw: unknown, round: number, kind: ReviewerKind): unknown {
  const report = Array.isArray(raw) ? { findings: raw } : raw;
  if (!isRecord(report)) return raw;
  const findings = Array.isArray(report.findings)
    ? report.findings.map((f, i) => {
        if (!isRecord(f)) return f;
        const severity = lower(f.severity);
        const status = lower(f.status ?? "open");
        return {
          ...f,
          id: f.id ?? `F${i + 1}`,
          severity: typeof severity === "string" ? (SEVERITY_ALIASES[severity] ?? severity) : severity,
          status: typeof status === "string" ? (STATUS_ALIASES[status] ?? status) : status,
          ...(f.line === undefined || f.line === null ? { line: undefined } : { line: toInt(f.line) }),
          ...(f.endLine === undefined || f.endLine === null ? { endLine: undefined } : { endLine: toInt(f.endLine) }),
          ...(f.file === null ? { file: undefined } : {}),
        };
      })
    : report.findings;
  const cases = Array.isArray(report.cases)
    ? report.cases.map((c) => {
        if (!isRecord(c)) return c;
        const verdict = lower(c.verdict);
        return {
          ...c,
          verdict: typeof verdict === "string" ? (VERDICT_ALIASES[verdict] ?? verdict) : verdict,
        };
      })
    : report.cases;
  const comments = Array.isArray(report.comments)
    ? report.comments.map((c) => {
        if (!isRecord(c)) return c;
        const verdict = lower(c.verdict);
        return {
          ...c,
          verdict: typeof verdict === "string" ? (COMMENT_VERDICT_ALIASES[verdict] ?? verdict) : verdict,
        };
      })
    : report.comments;
  return {
    ...report,
    ...(report.cases !== undefined ? { cases } : {}),
    ...(report.comments !== undefined ? { comments } : {}),
    round: toInt(report.round ?? round),
    reviewer: lower(report.reviewer ?? kind),
    findings,
  };
}

/** Downgrades every blocker or major finding without a concrete failure scenario to minor (PRD §7.5). */
export function normalizeReport(report: Report): Report {
  return {
    ...report,
    findings: report.findings.map((f) =>
      f.severity !== "minor" && !f.failureScenario?.trim() ? { ...f, severity: "minor" } : f,
    ),
  };
}

// Must match `NOT_PERFORMED` in agents/tester.ts (importing it would make an import cycle).
const NOT_PERFORMED_PREFIX = "live test not performed";

/** Why a tester report does not cover the plan (PRD 05 §7.4); empty when it does. */
export function checkPlanCases(report: Report, plan: TestPlan): string[] {
  if (report.notes?.some((n) => n.startsWith(NOT_PERFORMED_PREFIX))) return [];
  const cases = report.cases ?? [];
  const planIds = new Set(plan.cases.map((c) => c.id));
  const count = new Map<string, number>();
  for (const c of cases) count.set(c.id, (count.get(c.id) ?? 0) + 1);
  const missing = plan.cases.filter((c) => !count.has(c.id)).map((c) => c.id);
  const unknown = [...count.keys()].filter((id) => !planIds.has(id));
  const twice = [...count].filter(([, n]) => n > 1).map(([id]) => id);
  const noEvidence = [...new Set(cases.filter((c) => c.verdict !== "pass" && !c.evidence?.trim()).map((c) => c.id))];
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`the report has no verdict for case(s) ${missing.join(", ")}`);
  if (unknown.length > 0) problems.push(`the report has verdicts for unknown case(s) ${unknown.join(", ")}`);
  if (twice.length > 0) problems.push(`case(s) ${twice.join(", ")} are reported more than once`);
  if (noEvidence.length > 0)
    problems.push(`case(s) ${noEvidence.join(", ")} have a fail or blocked verdict without evidence`);
  return problems;
}

/** Why a code report does not give every open comment exactly one verdict with evidence; empty when it does. */
export function checkCommentVerdicts(report: Report, comments: readonly { id: string }[]): string[] {
  const verdicts = report.comments ?? [];
  const ids = new Set(comments.map((c) => c.id));
  const count = new Map<string, number>();
  for (const v of verdicts) count.set(v.id, (count.get(v.id) ?? 0) + 1);
  const missing = comments.filter((c) => !count.has(c.id)).map((c) => c.id);
  const unknown = [...count.keys()].filter((id) => !ids.has(id));
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`the report has no verdict for comment(s) ${missing.join(", ")}`);
  if (unknown.length > 0) problems.push(`unknown comment id(s) ${unknown.join(", ")}`);
  for (const [id, n] of count) if (n > 1) problems.push(`comment ${id} has two verdicts`);
  const noEvidence = [...new Set(verdicts.filter((v) => ids.has(v.id) && !v.evidence?.trim()).map((v) => v.id))];
  for (const id of noEvidence) problems.push(`comment ${id} has no evidence`);
  return problems;
}

/** Counts the open findings (`open` or `not_fixed`) by severity; findings a re-review marked `fixed` are skipped. */
export function countBySeverity(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { blocker: 0, major: 0, minor: 0 };
  for (const f of findings) if (f.status !== "fixed") counts[f.severity]++;
  return counts;
}

/** Counts the findings a re-review marked `fixed`. */
export const countFixed = (findings: readonly Finding[]): number => findings.filter((f) => f.status === "fixed").length;

export interface PlanStats { total: number; passed: number; failed: number; blocked: number; waived: number }

/** Counts of a tester report's test plan verdicts; undefined when the report has no cases. */
export function planStats(report: Report | undefined): PlanStats | undefined {
  const cases = report?.cases;
  if (!cases || cases.length === 0) return undefined;
  const count = (v: CaseResult["verdict"]): number => cases.filter((c) => c.verdict === v).length;
  return { total: cases.length, passed: count("pass"), failed: count("fail"), blocked: count("blocked"), waived: count("waived") };
}

/**
 * Unresolved blocker and major findings: the ones that keep the review loop going (PRD §7.6). A previous finding the
 * reviewer verified as `not_fixed` is still open; only `fixed` resolves one. A finding whose id is in `waived` (a
 * resolution waived it, `reviews/waivers.json`) never blocks.
 */
export const openBlocking = (report: Report, waived?: ReadonlySet<string>): Finding[] =>
  report.findings.filter(
    (f) =>
      f.status !== "fixed" &&
      !waived?.has(f.id) &&
      (report.blockAt === "blocker" ? f.severity === "blocker" : f.severity !== "minor"),
  );

/**
 * Applies a reviewer's own rules to its report: ids of reviewers other than `code` and `tester` get `<id>-` prepended
 * (idempotent; `plan-*` and `human-*` ids stay), `blockAt: never` makes every finding minor (except `human-*` ones) and `blockAt: blocker`
 * marks the report so only blockers keep the loop going. Returns `report` itself when nothing changes.
 */
export function applyReviewerRules(report: Report, r: { id: string; blockAt: "major" | "blocker" | "never" }): Report {
  const prefix = r.id === "code" || r.id === "tester" ? undefined : `${r.id}-`;
  let changed = false;
  const findings = report.findings.map((f) => {
    let next = f;
    if (prefix && !f.id.startsWith(prefix) && !f.id.startsWith(PLAN_PREFIX) && !f.id.startsWith("human-")) {
      next = { ...next, id: `${prefix}${f.id}` };
    }
    // Human comment findings are the user's, not the reviewer's: `never` does not downgrade them.
    if (r.blockAt === "never" && next.severity !== "minor" && !f.id.startsWith("human-")) next = { ...next, severity: "minor" };
    if (next !== f) changed = true;
    return next;
  });
  const wantBlockAt = r.blockAt === "blocker" ? "blocker" : undefined;
  if (!changed && report.blockAt === wantBlockAt) return report;
  const next: Report = { ...report, findings };
  if (wantBlockAt) next.blockAt = wantBlockAt;
  else delete next.blockAt;
  return next;
}

export const PLAN_PREFIX = "plan-";
export const planFindingId = (caseId: string): string => `${PLAN_PREFIX}${caseId}`;

export interface TestPlanOptions {
  /** Case ids the tester escalated this round: their findings stay open but minor while the escalation waits. */
  escalated?: ReadonlySet<string>;
  /** The run's waivers: a waived case gets the verdict `waived` with the waiver's reason, and no finding. */
  waivers?: readonly Waiver[];
}

/**
 * Applies the test plan to a tester report (PRD 05 §6): fills case titles/priorities, drops unknown cases,
 * replaces `plan-*` findings with ones made from the verdicts. `previous` is the previous round's tester report.
 * A `waived` verdict the tester reported itself counts as `fail`; only a waiver in `opts.waivers` waives a case.
 */
export function applyTestPlan(report: Report, plan: TestPlan, previous?: Report, opts: TestPlanOptions = {}): Report {
  const own = report.findings.filter((f) => !f.id.startsWith(PLAN_PREFIX));
  const waiverOf = new Map((opts.waivers ?? []).map((w) => [w.findingId, w]));
  const escalated = opts.escalated ?? new Set<string>();
  const note = report.notes?.find((n) => n.startsWith(NOT_PERFORMED_PREFIX));
  if (note) {
    const cases: CaseResult[] = plan.cases.map((c) => {
      const w = waiverOf.get(planFindingId(c.id));
      return { id: c.id, verdict: w ? "waived" : "blocked", evidence: w ? w.reason : note, title: c.title, priority: c.priority };
    });
    // Nothing was verified: previous plan findings that are not fixed stay open, as ordinary findings do.
    const planIds = new Set(plan.cases.map((c) => planFindingId(c.id)));
    const carried = (previous?.findings ?? []).filter(
      (f) => f.id.startsWith(PLAN_PREFIX) && planIds.has(f.id) && f.status !== "fixed" && !waiverOf.has(f.id),
    );
    return { ...report, findings: [...own, ...carried], cases };
  }
  const reported = new Map((report.cases ?? []).map((c) => [c.id, c]));
  const wasFailing = new Map(
    (previous?.findings ?? [])
      .filter((f) => f.id.startsWith(PLAN_PREFIX) && (f.status === "open" || f.status === "not_fixed"))
      .map((f) => [f.id, f]),
  );
  const cases: CaseResult[] = [];
  const planFindings: Finding[] = [];
  for (const c of plan.cases) {
    const given = reported.get(c.id);
    if (!given) continue;
    const id = planFindingId(c.id);
    const waiver = waiverOf.get(id);
    if (waiver) {
      cases.push({ ...given, verdict: "waived", evidence: waiver.reason, title: c.title, priority: c.priority });
      continue;
    }
    // Only the tool waives a case: a tester's own `waived` is a failure.
    const r: CaseResult = given.verdict === "waived" ? { ...given, verdict: "fail" } : given;
    cases.push({ ...r, title: c.title, priority: c.priority });
    const before = wasFailing.get(id);
    const evidence = r.evidence?.trim() ? r.evidence : (before?.failureScenario ?? `case ${c.id} is ${r.verdict}`);
    if (r.verdict === "pass") {
      if (before)
        planFindings.push({ ...before, description: c.title, failureScenario: evidence, status: "fixed" });
      continue;
    }
    planFindings.push({
      id,
      // An escalated case waits for a decision: kept open, but the fixer doesn't work on it meanwhile.
      severity: escalated.has(c.id) ? "minor" : r.verdict === "fail" && c.priority === "must" ? "blocker" : "major",
      description: c.title,
      failureScenario: evidence,
      status: before ? "not_fixed" : "open",
    });
  }
  return { ...report, findings: [...own, ...planFindings], cases };
}

/**
 * Applies the run's waivers to a finished report: a waived case gets the verdict `waived` with the waiver's reason
 * and loses its `plan-` finding; any other waived finding becomes minor, its description noting the waiver. Returns
 * `report` itself when no waiver applies.
 */
export function applyWaivers(report: Report, waivers: readonly Waiver[]): Report {
  const waiverOf = new Map(waivers.map((w) => [w.findingId, w]));
  const applies =
    report.findings.some((f) => waiverOf.has(f.id) && !(f.severity === "minor" && !f.id.startsWith(PLAN_PREFIX) && f.description.includes("(waived:"))) ||
    (report.cases ?? []).some((c) => c.verdict !== "waived" && waiverOf.has(planFindingId(c.id)));
  if (!applies) return report;
  const findings = report.findings.flatMap((f): Finding[] => {
    const w = waiverOf.get(f.id);
    if (!w) return [f];
    if (f.id.startsWith(PLAN_PREFIX)) return [];
    if (f.severity === "minor" && f.description.includes("(waived:")) return [f];
    return [{ ...f, severity: "minor", description: `${f.description} (waived: ${w.reason})` }];
  });
  const next: Report = { ...report, findings };
  if (report.cases) {
    next.cases = report.cases.map((c) => {
      const w = waiverOf.get(planFindingId(c.id));
      return w ? { ...c, verdict: "waived", evidence: w.reason } : c;
    });
  }
  return next;
}

/**
 * After a tester escalation was resolved without waiving them: the escalated cases' findings (kept minor while the
 * escalation waited) block again, as their verdicts and priorities say. Returns `report` itself when nothing changes.
 */
export function restoreEscalated(report: Report, caseIds: readonly string[]): Report {
  const byId = new Map((report.cases ?? []).map((c) => [planFindingId(c.id), c]));
  const ids = new Set(caseIds.map(planFindingId));
  let changed = false;
  const findings = report.findings.map((f) => {
    const c = byId.get(f.id);
    if (!ids.has(f.id) || !c || f.severity !== "minor" || f.status === "fixed") return f;
    if (c.verdict !== "fail" && c.verdict !== "blocked") return f;
    changed = true;
    return { ...f, severity: c.verdict === "fail" && c.priority === "must" ? ("blocker" as const) : ("major" as const) };
  });
  return changed ? { ...report, findings } : report;
}

/** Markdown rendering of a report, for the TUI. */
export function renderMarkdown(report: Report): string {
  const title = report.reviewer === "code" ? "Code review" : report.reviewer === "tester" ? "Live test" : report.reviewer;
  const counts = countBySeverity(report.findings);
  const fixed = countFixed(report.findings);
  const countsLine = SEVERITIES.map((s) => `${counts[s]} ${s}`).join(", ") + (fixed > 0 ? ` (${fixed} fixed)` : "");
  const out = [`# ${title} — round ${report.round}`, "", countsLine, ""];
  if (report.summary) out.push(report.summary, "");
  for (const note of report.notes ?? []) out.push(`> ${note}`, "");
  for (const severity of SEVERITIES) {
    const findings = report.findings.filter((f) => f.severity === severity);
    if (findings.length === 0) continue;
    out.push(`## ${severity[0]!.toUpperCase()}${severity.slice(1)}`, "");
    for (const f of findings) {
      const where = f.file ? ` \`${f.file}${f.line !== undefined ? `:${f.line}${f.endLine && f.endLine !== f.line ? `-${f.endLine}` : ""}` : ""}\`` : "";
      out.push(`- **${f.id}** (${f.status})${where}: ${f.description}`);
      if (f.failureScenario) out.push(`  - Failure scenario: ${f.failureScenario}`);
      if (f.suggestedFix) out.push(`  - Suggested fix: ${f.suggestedFix}`);
    }
    out.push("");
  }
  if (report.cases) {
    out.push("## Test plan", "");
    for (const c of report.cases) out.push(`- ${c.id} (${c.priority ?? "?"}) ${c.verdict}: ${c.title ?? ""}`);
    out.push("");
  }
  return out.join("\n");
}

/** The prompt line that tells a reviewer where to write its report; the fake provider parses it back. */
export const reportPathLine = (file: string): string => `Write the JSON report to this absolute path: \`${file}\``;
export const summaryPathLine = (file: string): string => `Write the JSON summary to this absolute path: \`${file}\``;
export const SUMMARY_PATH_PATTERN = /Write the JSON summary to this absolute path: `([^`]+)`/;
export const REPORT_PATH_PATTERN = /Write the JSON report to this absolute path: `([^`]+)`/;

/** Reads a report file back; `undefined` unless it exists, matches the schema and belongs to `round` and `kind`. */
export async function readReport(file: string, round: number, kind: ReviewerKind): Promise<Report | undefined> {
  let raw: unknown;
  try {
    raw = coerceReport(parseReportText(await readFile(file, "utf8")), round, kind);
  } catch {
    return undefined;
  }
  const parsed = reportSchema.safeParse(raw);
  if (!parsed.success || parsed.data.round !== round || parsed.data.reviewer !== kind) return undefined;
  return normalizeReport(parsed.data);
}
