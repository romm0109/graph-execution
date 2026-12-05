# Test escalation: the review asks for a decision instead of failing

## Summary

In the review phase, a test plan case that keeps failing used to end the run as failed, even when the case itself contradicted the spec. Now the live tester escalates such a case (`@tester`), the fixer escalates a finding it can't fix (`@fixer`), and when the fix passes are spent with a blocking finding open the engine escalates on its own (`@review`). The arbiter (or the user, through `graph-execution resolve` or the run page) waives findings, gives the fixer a direction for one more pass, or stops the review. A waived case is reported as `waived`, never as `pass`. User docs: "Escalation › Review escalations" in `packages/graph-execution/README.md`. Spec: `docs/prd/done/test-escalation.md`. It builds on [Escalation](escalation.md).

## Decisions

| Decision | Why | Ticket |
| --- | --- | --- |
| The tester escalates only for spec problems: a case that contradicts the spec, or needs behaviour the spec doesn't describe. Never for an ordinary failure. | The tester reads the spec against the running app, so it sees a contradiction first. Ordinary failures stay with the fixer. | test-escalation spec |
| The tester doesn't stop when it escalates: it finishes the round, reports every case, and reports the escalated ones `blocked`. Their findings stay open but minor until the decision. | The other verdicts are still useful; the fixer must not work on a case that waits. | test-escalation spec |
| The fixer escalates when it can't make a case pass, with the finding ids in `findings` (the engine fills in the pass's open blocking findings otherwise). | The fixer knows whether a fix is possible. | test-escalation spec |
| When the last fix pass ends with a blocking finding open and escalation is on (and `--human` is off), the engine opens `@review` (`source: "review"`) instead of ending the review failed. | A failing review should end only after a decision; agents may not escalate on their own. | test-escalation spec |
| `waive: ["plan-T1", …]` in a `continue` resolution. A waived finding never blocks; a waived case gets the verdict `waived` and the waiver's reason (the guidance, or "waived by the arbiter"). A tester that reports `waived` itself gets `fail`. | Accepting the current behaviour must not be reported as a pass. | test-escalation spec |
| "Fix with guidance" after an automatic escalation gives exactly 1 more fix pass (`budgetBase = round + 1 - fixPasses`). At most 2 `@review` escalations per review phase; after the second only `waive` or `abort` (`fix_budget_spent`). | Bounds the extra time to 2 passes. | test-escalation spec |
| `abort` on `@tester` or `@review` ends the review exhausted (exit 1, `review.ended: "exhausted"`), not the run as `aborted`. `abort` on `@fixer` or a task still aborts the run. | The user chose this: stopping a review is a failed review, as before; the fixer and tasks keep their behaviour. | test-escalation spec |
| The fixer node is renamed from `fixer` to `@fixer`, matching the graph's node ids; records saved as `fixer` are still read (`isFixerNode`). | The spec names the three review nodes `@tester`, `@fixer`, `@review`, and `waive` is allowed only on them. | test-escalation spec |
| Waivers live in `<runDir>/reviews/waivers.json`, written atomically with `renameReplacing`; `review.autoEscalations` is saved in the state. Both survive `--resume`. A resumed run finds the round's `@tester`/`@review` record by its `round` and waits on it again, or applies its stored resolution. | After a resume, a waived case stays waived and the limit isn't reset. | test-escalation spec |
| With escalation off (no hub: `--no-escalation`, suite review phases), nothing changes. | Existing hosts and local runs keep their behaviour. | test-escalation spec |

## The three review escalation nodes

| Node | Opened by | `source` | `findings` | Extra |
| --- | --- | --- | --- | --- |
| `@tester` | the live tester's escalation file (`escalations/inbox/<label>-a0.json`), read after it exits | `tester` | `plan-<case>` for each escalated case | `cases`, `round` |
| `@fixer` | the fix pass's fixer | `agent` | the fixer's, or the pass's open blocking findings | `round` |
| `@review` | the engine, when the fix passes are spent | `review` | the open blocking finding ids | `round`, `autoEscalation` (1 or 2) |

## Known follow-ups

- gx Cloud (`romm0109/graph-execution-cloud`): bump the bundled engine, add a `waive_cases` answer for the arbiter and the no-AI question, treat `waived` like `pass` when deciding whether a repo is done, show `Waived — <reason>` in the PR's test plan table, and name the steps in questions.
- graph-manager's run view counts only `pass`/`fail`/`blocked` from the tester node (`apps/graph-manager/src/server/viewcache.ts`); a waived case is in the total but not in a bucket.
- Two testers (the built-in one and a custom one) escalating in the same round: only the first escalation is recorded.

## Code references

- `packages/graph-execution/src/escalation/schema.ts`: `source` `tester`/`review`, `findings`, `cases`, `autoEscalation`, `testerEscalationFileSchema`, `REVIEW_NODE`, `isFixerNode`, `isReviewNode`, `nodeLabel`.
- `packages/graph-execution/src/escalation/waivers.ts`: `waivers.json`.
- `packages/graph-execution/src/escalation/resolve.ts`: `waive`, `invalid_waive`, `unknown_finding`, `fix_budget_spent`, `isReviewAbort`, `waiversOf`.
- `packages/graph-execution/src/review/report.ts`: the `waived` verdict, `openBlocking(report, waived)`, `planStats.waived`, `applyTestPlan(…, { escalated, waivers })`, `applyWaivers`, `restoreEscalated`.
- `packages/graph-execution/src/review/phase.ts`: `takeTesterEscalation`, `decideReview`, `reviewEscalation`, `settleRound`, `MAX_AUTO_ESCALATIONS`, the decision of the previous round's escalation in the fix pass.
- `packages/graph-execution/src/runner/run.ts`: `recordTester`, `recordReview`, `next` on the review phase's escalation host; review aborts in `handleResolution`.
- `packages/graph-execution/src/agents/tester.ts`, `src/agents/fixer.ts`: the prompt paragraphs.
- `packages/graph-execution/src/web/assets/escalation.js`: node names, the findings checkboxes and **Waive selected**.
- Tests: `src/review/phase-test-escalation.test.ts`, `src/escalation/resolve.test.ts`, `src/escalation/waivers.test.ts`, `src/review/report.test.ts`.
