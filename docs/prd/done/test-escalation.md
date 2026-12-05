# Spec: Escalate test failures to the arbiter instead of failing the review

## Problem

In the review phase, a test plan case that keeps failing ends the run as failed. Nobody is asked about it, even when the
case itself is wrong.

- **The live tester can't escalate.** It reports `pass`, `fail` or `blocked` for each case. When a case contradicts the
  spec, or needs behaviour the spec never describes, all it can do is report `fail`. The fixer then spends its fix passes
  on a case that can never pass.
- **The fixer can escalate, but rarely does.** Its prompt says not to escalate "for ordinary bugs, or for failures you
  can fix", so it treats a failing case as a bug and keeps trying.
- **An exhausted review just ends.** When `config.fixPasses` passes are used up with a `must` case still failing, the
  phase saves `done` and the run ends `exhausted` (exit 1). No decision is asked for unless `--human` is on, and headless
  hosts (gx Cloud) never turn it on.

Real example: gx Cloud run `01a2426e` ("Run bug fixes…", 2026-12-04).
- All 5 tasks of slice 1 merged in an hour.
- The tester then spent 1 h 47 min on 8 cases. 7 passed.
- T1 expected the "Waiting for you" card after a mid-run question. The sandbox pauses 171 ms after the question opens,
  so the page shows the "Paused" card, which is what T15 and bug 15 of the same spec ask for.
- The spec contradicted itself, and the fixer could not change that. After 3 fix passes the slice failed, and the 8
  tasks of the next two slices were skipped. One question to the user would have settled it.

## Goals

1. **The tester escalates spec problems.** When a test plan case contradicts the spec, or needs behaviour the spec
   doesn't describe, the live tester escalates to the arbiter. It doesn't just report `fail`.
2. **The fixer escalates a case it can't make pass.** When a case keeps failing and the fixer can't fix it, it
   escalates. It doesn't burn its remaining passes.
3. **An exhausted review escalates.** When the last fix pass ends with a blocking finding still open, the engine
   escalates on its own (when escalation is on), instead of ending the review failed.
4. **The arbiter's decision is applied.** The arbiter (or the user, through the host) can:
   - accept the current behaviour and waive the case;
   - give the fixer a direction for one more pass;
   - stop the review as failed.
5. **A waived case is reported as `waived`, never as passed.** It doesn't block, so the review can end successfully.

## Flow

```mermaid
flowchart TD
    R["Review round<br/>(tester + reviewers)"] --> T{"Tester: case contradicts<br/>or isn't in the spec?"}
    T -- yes --> ET["Tester escalation<br/>(node @tester)"]
    T -- no --> O{"Blocking findings open?"}
    O -- no --> D["Review done: success"]
    O -- yes --> B{"Fix passes left?"}
    B -- yes --> F["Fix pass"]
    F --> FC{"Fixer can make it pass?"}
    FC -- yes --> R
    FC -- no --> EF["Fixer escalation<br/>(node @fixer)"]
    B -- no --> EA["Automatic escalation<br/>(node @review)"]
    ET --> A["Arbiter decides<br/>(asks the user per autonomy)"]
    EF --> A
    EA --> A
    A -- "waive" --> W["Mark the cases waived"] --> O
    A -- "fix with guidance" --> F1["One more fix pass<br/>with the guidance"] --> R
    A -- "abort" --> X["Review ends failed<br/>(exhausted)"]
```

## Decisions

| Decision | Why |
| --- | --- |
| The tester escalates only for spec problems: a case that contradicts the spec, or needs behaviour the spec doesn't describe. It never escalates for an ordinary failure. | The tester reads the spec against the running app, so it sees a contradiction first. Escalating at once saves the fix passes. Ordinary failures stay with the fixer. |
| The tester doesn't stop when it escalates. It finishes the round and reports every case. The escalated cases get `verdict: "blocked"` and `escalation: "E<n>"`. | One tester run costs minutes. The other cases' verdicts are still useful, and the round's report stays complete. |
| The fixer escalates when it can't make a case pass. It should not burn its remaining passes. | The fixer is the agent that knows whether a fix is possible. |
| When the last fix pass ends with a blocking finding open and escalation is on, the engine opens an escalation itself (`source: "review"`, node `@review`). | A failing review should never end without someone deciding. Agents may not escalate on their own, so the engine needs this backstop. |
| A resolution can waive findings: `waive: ["plan-T1", …]`. A waived finding never blocks. A waived case gets the new verdict `waived` and its reason. | "Accept the current behaviour" must not be reported as a pass. `waived` keeps the result honest and lets the review succeed. |
| "Fix with guidance" after the automatic escalation gives exactly **1** more fix pass. When that pass also fails, the engine escalates again. After the second automatic escalation of the review, only `waive` or `abort` are accepted. | This bounds the extra time: at most 2 more passes, compared with `fixPasses` (3) for every escalation. |
| With escalation off (no hub, as in `--no-escalation` or suite review phases), nothing changes. The tester gets no escalation path, and an exhausted review ends as it does today. | Existing hosts and local runs keep their behaviour. |
| Waivers are recorded in the run directory (`reviews/waivers.json`) and survive a resume. | After a resume, the review must not block on a case that was already waived. |

These three were defaults, not confirmed choices. Change them here if you want something else:
- the verdict `waived`, instead of counting the case as passed;
- 1 extra fix pass after the automatic escalation;
- engine now, gx Cloud as a follow-up.

## Non-goals

- **No change to the arbiter.** The engine only opens escalations and applies resolutions. Deciding is the host's job:
  gx Cloud's arbiter, or `graph-execution resolve` / the web page locally.
- **The code reviewer and custom reviewers get no escalation path.** Their blocking findings still go to the fixer. If
  they are still open when the passes run out, the automatic escalation covers them.
- **No editing of test cases during a run.** A waiver removes a case from blocking, but the case text in
  `test-plan.json` doesn't change.
- **No change to the gate (`validate`) or its fixer.** Failing validation commands keep their current handling.
- **gx Cloud's own multi-repo joint phase (`runJointTests`) is out of scope.** gx Cloud changes come in a separate spec
  in that repo (see Requirements › gx Cloud follow-up).

## User stories

- As a user running a spec with a contradicting test case, I'm asked which behaviour is right, and the run goes on. The
  slice doesn't fail.
- As the arbiter, I get the tester's evidence and the two quoted spec parts, so I can usually decide without the user.
- As a user, I see a waived case as `waived` with its reason in the run's results and the PR. I never see it as `pass`.
- As a user, I know a failing review ends only after a decision: mine, the arbiter's, or an `abort`.
- As a user running locally with escalation off, I see no change.

## Requirements

### Escalation records (`src/escalation/schema.ts`, `src/escalation/store.ts`)

- `escalationRecordSchema.source`: add `"tester"` and `"review"`. The full enum becomes
  `["agent", "validation", "tester", "review"]`.
- `node` values for review escalations:
  - `@tester`: written by the live tester;
  - `@fixer`: unchanged;
  - `@review`: opened by the engine.
- New optional field `findings: string[]`: the finding ids the escalation is about, for example `["plan-T1"]`.
  - Required for `@tester` and `@review`.
  - Optional for `@fixer`. When the fixer omits it, the engine fills it with the open blocking findings of the pass.
- New optional field `cases: string[]` for `@tester`: the escalated case ids.

### Resolution (`src/escalation/resolve.ts`)

- `resolutionSchema`: add `waive: z.array(z.string()).optional()`. Each entry is a finding id, such as `plan-T1`, `T3`
  or `security-S2`.
- Checks, each refused with `ResolutionError(400, …)`:
  - `waive` only on escalations whose node starts with `@`: `invalid_waive`, "only review escalations can waive
    findings".
  - Every waived id must be in one of the resolved escalations' `findings`: `unknown_finding`.
  - After a review's second `@review` escalation, `action: "continue"` without `waive`: `fix_budget_spent`, "the fix
    budget is spent: waive the findings or abort".
- Applying `waive`:
  - Append `{ findingId, escalationId, reason: guidance ?? "waived by the arbiter", at }` to
    `<runDir>/reviews/waivers.json`. Write it atomically, with `renameReplacing`.
  - Then continue the review as described below.

### Tester (`src/agents/tester.ts`)

- `LiveTesterOptions`: add `escalationFile?: string`. It is set only when the run's escalation is on, the round has a
  test plan, and the tester is the built-in one or a custom tester with a plan.
- `testerPrompt`: when `escalationFile` is set, add this instruction after the plan lines:
  > If a test plan case contradicts the specification, or needs behaviour the specification doesn't describe, don't
  > report it as `fail`. Report it as `blocked`, with evidence that quotes both conflicting parts (the case and the
  > spec, with their headings), and escalate it: write this JSON to `<file>`:
  > `{"reason": …, "evidence": …, "cases": ["T1"], "questions": [{"id": "q1", "question": …, "suggestedOptions": […]}]}`.
  > Escalate only for this. A case that fails because the code is wrong is a `fail`, as before. Keep testing every
  > other case, and finish the report.
- After the tester exits, the review phase:
  1. reads the inbox;
  2. validates it with `escalationFileSchema` extended with `cases: z.array(z.string()).min(1)`;
  3. records `E<n>` (source `tester`, node `@tester`, `round`, `cases`, `findings: cases.map(planFindingId)`).

  If the file is invalid, the escalation is ignored and the run log says `tester escalation file is invalid: <reason>`.
  The report still counts.
- `applyTestPlan` (`src/review/report.ts`): a case that is escalated in this round or waived (in `waivers.json`) gets
  no blocking `plan-` finding.
  - Escalated: its finding is kept with `severity: "minor"` and `status: "open"`, so the fixer doesn't work on it while
    it waits.
  - Waived: `verdict: "waived"` and `evidence: <waiver reason>`.

### Report (`src/review/report.ts`)

- `verdictSchema`: `["pass", "fail", "blocked", "waived"]`. Only the tool sets `waived`; a tester that reports it gets
  it treated as `fail`.
- `openBlocking(report, waived?: ReadonlySet<string>)`: skip findings whose id is in `waived`.
- `planStats`: add `waived: number`.

### Review phase (`src/review/phase.ts`)

- Load `waivers.json` at the start of the phase and after each resolution. Pass the waived ids to every `openBlocking`
  call.
- **After a review round** that recorded a tester escalation: wait for its resolution before deciding on a fix pass.
  Use the same hub as `FixerEscalation`, and name the waiting state `agent:status` `{ agent: "tester", status:
  "escalated" }`.
  - `waive`: record it, then re-evaluate `openBlocking` on this round.
  - `continue` with guidance: the next fix pass gets the guidance in its `decision`. The pass budget doesn't change.
  - `abort`: the review ends exhausted.
- **When the fix passes are spent** (`round - budgetBase >= fixPasses`) and blocking findings are still open, and
  `opts.escalation` is set and `opts.human` is not: open an `@review` escalation. Give it:
  - `source: "review"`;
  - `reason`: `"<n> blocking finding(s) still open after <fixPasses> fix pass(es)"`;
  - `evidence`: each finding's id, description and `failureScenario`, plus the last fixer summary;
  - one question `q1`: "Waive these findings, give the fixer a direction for one more pass, or stop?", with
    `suggestedOptions: ["Waive", "Fix with guidance", "Stop"]`;
  - `findings`: the open ids.

  Then wait for the resolution:
  - `waive`: record it. When nothing blocks any more, the review is done with exit 0.
  - `continue`: save `{ phase: "fix", round: round + 1, budgetBase: round + 1 - fixPasses }`, so exactly one pass
    runs, with the guidance as `decision`.
  - `abort`: done, exhausted (exit 1), as today.

  At most 2 `@review` escalations per review phase (`review.autoEscalations` in the review state). After the second, the
  resolution may only waive or abort (see Resolution).
- `--human` keeps its current path. When `opts.human` is set, a spent budget goes to the human phase, not to `@review`.
- `ReviewState` gets `autoEscalations: number`, defaulting to 0. It is saved with the progress, so a resume doesn't
  reset the limit.

### Fixer prompt (`src/agents/fixer.ts`)

- The fixer gets an extra paragraph when its escalation is on, in the fix pass only:
  > If a finding or a failing test case can't be fixed without contradicting the spec, or the spec is wrong or missing
  > what the case expects, escalate now with the finding ids in `"findings"`. Don't spend more passes on it.

### Events and API (`src/runner/events.ts`, `src/api.ts`)

- The `escalation` event carries `source` (now possibly `tester` or `review`), `node`, `findings` and `cases`. Hosts
  read `node` to name the step: `@tester`, `@fixer` or `@review`.
- The final verdicts (`finished.testPlan`) count `waived` separately, and each waived case carries its reason.
- `graph-execution resolve` and the web page's resolution form accept `waive` (a list of finding ids, checkboxes in the
  form).

### Docs

- `docs/prd/done/escalation.md` stays as it is. Add `docs/wiki/features/test-escalation.md`, linked from
  `docs/wiki/index.md`, with:
  - the decision table above;
  - the three escalation nodes;
  - `waivers.json`;
  - the 2-escalation limit.
- README: under Escalation, add one paragraph on review escalations and `waived`.

### gx Cloud follow-up (separate spec in `romm0109/graph-execution-cloud`, after this ships in a release)

- Name the steps in questions:
  - `@tester`: "The tester found a test case that conflicts with the spec";
  - `@review`: "The review ran out of fix passes".
- Add a `waive_cases` answer for the arbiter and for the no-AI question: "Accept how it works now", mapped to `waive`
  with the escalation's `findings`.
- Treat `waived` like `pass` when deciding whether a repo is done. Show it in the PR's Test plan table as `Waived —
  <reason>`.
- Bump the bundled engine.

## Acceptance criteria

- [ ] With the fake provider, a test plan whose case T1 contradicts the spec makes the tester write an escalation:
  - the run gets `E1` with `node: "@tester"`, `source: "tester"` and `cases: ["T1"]`;
  - the round's report has T1 `blocked`;
  - no fix pass starts before the resolution.
- [ ] Resolving `E1` with `{"action": "continue", "waive": ["plan-T1"]}` ends the review with exit 0. T1's final verdict
  is `waived` with the reason, and `reviews/waivers.json` holds one entry.
- [ ] A `must` case that keeps failing through every fix pass opens `E<n>` with `node: "@review"` and the open finding
  ids. The run's `state.json` shows the review waiting, not `failed`.
- [ ] Resolving that escalation with `continue` and guidance runs exactly one more fix pass, whose fixer prompt contains
  the guidance.
- [ ] When that pass also fails, a second `@review` escalation opens.
  - Resolving the second one with `continue` and no `waive` is refused: HTTP 400, `fix_budget_spent`.
  - `abort` ends the run `exhausted` with exit 1.
- [ ] `waive` on a task escalation is refused with `invalid_waive`. Waiving an id that isn't in the escalation's
  `findings` is refused with `unknown_finding`.
- [ ] A tester that reports `waived` itself has the case treated as `fail`.
- [ ] After a resume during an open `@tester` or `@review` escalation:
  - the run waits for the same escalation;
  - `autoEscalations` and `waivers.json` are kept;
  - a waived case stays waived.
- [ ] With escalation off, or with `--human`, the review behaves as before. The existing review-phase tests pass
  unchanged.
- [ ] `npm run typecheck && npm run lint && npm test` pass.

## Test plan

Each scenario runs the built CLI with `--provider fake` on the diamond fixture with a `test-plan.json` (see `TESTING.md`
› Fake provider scripts and › Escalation).
- The fake script is `GRAPH_EXECUTION_FAKE_SCRIPT=$REPO/.git/fake.json`.
- Script keys are the agent labels: `tester-r<N>` for the tester of round N, and the fixer's label for each fix pass.
- An attempt's `escalate` writes the escalation file. This already works for the fixer; this change gives the tester an
  escalation file too, so the same `escalate` field works there.
- Use `--web` and read `/state` and `<runDir>/escalations/` for evidence.

### T1: The tester escalates a case that contradicts the spec

- **Steps:**
  1. Write a plan with a `must` case T1.
  2. Script `tester-r0` with a `report` giving T1 `blocked` with evidence, and
     `escalate: {"reason": "T1 contradicts the spec", "evidence": "…", "cases": ["T1"], "questions": [{"id": "q1", "question": "Which is right?"}]}`.
  3. Run with `--web`.
- **Expected:**
  - `<runDir>/escalations/E1.json` has `node: "@tester"`, `source: "tester"`, `cases: ["T1"]` and
    `findings: ["plan-T1"]`.
  - `/state` shows the review waiting on E1.
  - No fix pass starts: no fixer label appears in the run log.

### T2: Waiving the case ends the review successfully

- **Steps:**
  1. Continue T1.
  2. Run `graph-execution resolve` with `{"escalationIds": ["E1"], "action": "continue", "waive": ["plan-T1"], "guidance": "The Paused card is right"}`.
- **Expected:**
  - The run applies with exit 0.
  - T1's final verdict is `waived` with evidence "The Paused card is right".
  - `<runDir>/reviews/waivers.json` has one entry for `plan-T1`.
  - The verdict summary counts 1 waived and 0 failed.

### T3: An exhausted review escalates instead of failing

- **Steps:**
  1. Write a plan with a `must` case T1.
  2. Script every tester round (`tester-r0` … `tester-r3`) to report T1 `fail` with evidence. With the default
     `fixPasses: 3`, the fixer runs 3 passes and the escalations stay on.
  3. Run with `--web`.
- **Expected:**
  - After the third fix pass, `E1` opens with `node: "@review"`, `source: "review"` and `findings: ["plan-T1"]`.
  - Its `evidence` names T1's failure.
  - The run waits. `state.json` isn't `failed`.

### T4: "Fix with guidance" gets exactly one more pass, then a second escalation

- **Steps:**
  1. Continue T3, with `tester-r4` also reporting T1 `fail`.
  2. Resolve E1 with `{"action": "continue", "guidance": "Show the question inside the Paused card"}`.
- **Expected:**
  - Exactly one more fix pass runs.
  - Its prompt (in the run's agent log) contains "Show the question inside the Paused card".
  - After round 4, `E2` opens with `node: "@review"`.

### T5: After the second automatic escalation, only waive or abort

- **Steps:**
  1. Continue T4.
  2. Resolve E2 with `{"action": "continue", "guidance": "try again"}`.
  3. Then resolve it with `{"action": "abort"}`.
- **Expected:**
  - The first resolution is refused: HTTP 400 `fix_budget_spent` on the web API, and a non-zero exit from
    `graph-execution resolve` with that message.
  - After `abort`, the run ends `exhausted` with exit 1, as an exhausted review does today.

### T6: Bad waivers are refused

- **Steps:**
  1. In a run with a task escalation (the `TESTING.md` › Escalation script), resolve it with `"waive": ["plan-T1"]`.
  2. In a run waiting on a `@tester` escalation for T1, resolve it with `"waive": ["plan-T9"]`.
- **Expected:**
  - The first is refused with `invalid_waive`.
  - The second is refused with `unknown_finding`.
  - Both escalations stay open.

### T7: Escalation off, or `--human`: nothing changes

- **Steps:**
  1. Run the T3 script with `--no-escalation`.
  2. Run it again with `--human`.
- **Expected:**
  - With `--no-escalation`, the run ends `exhausted` (exit 1) after 3 fix passes, with no escalation files.
  - With `--human`, it reaches the human review phase as today, with no `@review` escalation.

### T8: A resume keeps waivers and the escalation limit

- **Steps:**
  1. Reach E1 (`@review`) as in T3.
  2. Resolve it with `continue`, stop the run during the extra pass, then `--resume`.
  3. Let `E2` open.
- **Expected:**
  - The resumed run opens `E2`, not a new `E1`-style first escalation: `autoEscalations` is 2.
  - Resolving E2 with `continue` and no waive is refused with `fix_budget_spent`.
  - A case waived before the stop stays `waived`.
