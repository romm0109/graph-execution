import { z } from "zod";

/** One question an escalation asks; `suggestedOptions` are answers a UI can offer as choices. */
export const escalationQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  context: z.string().min(1).optional(),
  suggestedOptions: z.array(z.string().min(1)).optional(),
});

/** What a task agent (or the fixer) writes to its inbox path to escalate. */
export const escalationFileSchema = z
  .object({
    reason: z.string().min(1),
    evidence: z.string().min(1),
    questions: z.array(escalationQuestionSchema).min(1),
    /** The finding ids the escalation is about, e.g. `plan-T1`: the ids a resolution may waive. */
    findings: z.array(z.string().min(1)).optional(),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.questions.forEach((q, i) => {
      if (seen.has(q.id)) {
        ctx.addIssue({ code: "custom", message: `duplicate question id ${q.id}`, path: ["questions", i, "id"] });
      }
      seen.add(q.id);
    });
  });
export type EscalationFile = z.infer<typeof escalationFileSchema>;

/** What the engine stores at `<runDir>/escalations/E<n>.json`. */
export const escalationRecordSchema = escalationFileSchema.safeExtend({
  id: z.string().regex(/^E\d+$/),
  source: z.enum(["agent", "validation", "tester", "review"]),
  /** The task id, or a review node: `@tester`, `@fixer` (`fixer` in records saved before 2.1) or `@review`. */
  node: z.string(),
  attempt: z.number().int().min(0),
  createdAt: z.string(),
  status: z.enum(["open", "resolved"]),
  /** The task branch holding the escalated attempt's commits, when there is one. */
  branch: z.string().optional(),
  /** The review round of a review escalation (`@tester`, `@fixer`, `@review`). */
  round: z.number().int().min(0).optional(),
  /** The test plan case ids a `@tester` escalation is about. */
  cases: z.array(z.string().min(1)).optional(),
  /** Of an `@review` escalation: 1 for the review phase's first automatic escalation, 2 for its second. */
  autoEscalation: z.number().int().min(1).optional(),
  resolvedAt: z.string().optional(),
  resolution: z.unknown().optional(),
});
export type EscalationRecord = z.infer<typeof escalationRecordSchema>;

/** What the live tester writes to escalate test plan cases that contradict the spec, or that it doesn't describe. */
export const testerEscalationFileSchema = escalationFileSchema.safeExtend({
  cases: z.array(z.string().min(1)).min(1),
});
export type TesterEscalationFile = z.infer<typeof testerEscalationFileSchema>;

/** The review-phase escalation nodes; a task escalation's node is its task id. */
export const REVIEW_NODE = { tester: "@tester", fixer: "@fixer", review: "@review" } as const;

/** The fixer's node; records saved before the `@` prefix say `fixer`. */
export const isFixerNode = (node: string): boolean => node === REVIEW_NODE.fixer || node === "fixer";

/** True for the review-phase nodes (`@tester`, `@fixer`, `@review`; legacy `fixer`), false for task ids. */
export const isReviewNode = (node: string): boolean =>
  node === REVIEW_NODE.tester || node === REVIEW_NODE.review || isFixerNode(node);

/** How a node is named in log lines and lists: `fixer`, `live tester`, `review`, or `task <id>`. */
export function nodeLabel(node: string): string {
  if (isFixerNode(node)) return "fixer";
  if (node === REVIEW_NODE.tester) return "live tester";
  if (node === REVIEW_NODE.review) return "review";
  return `task ${node}`;
}
