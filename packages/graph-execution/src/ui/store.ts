import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { AGENT_NODE, GATE_NODE, MERGE_NODE, agentNode } from "../runner/nodes.js";
import { BUILTIN_REVIEWERS, reviewerAgent, reviewerNode } from "../review/reviewers.js";
import type { Finding } from "../review/report.js";
import type { NodeChanges, PhaseChange, PipelineAgent, PlanView, ReviewAgent, RunEmitter, RunEnd, RunEventMap } from "../runner/events.js";

/** `done` is a review-phase agent's success, `merged` a task's; `skipped` a pipeline step that was not needed. */
export type NodeStatus =
  | "pending"
  | "running"
  | "validating"
  | "fixing"
  | "merging"
  | "merged"
  | "done"
  | "failed"
  | "skipped"
  /** The task escalated: it and its dependents wait for a decision ("needs decision"). */
  | "escalated";

/** The live tester's verdict per test plan case in the latest finished review round. */
export interface TestPlanView {
  round: number;
  cases: Array<{
    id: string;
    title?: string;
    priority?: "must" | "should";
    verdict: "pass" | "fail" | "blocked" | "waived";
    evidence?: string;
  }>;
}

export interface NodeView {
  status: NodeStatus;
  /** The current attempt, 0 before the task starts. */
  attempt: number;
  /** The attempt budget, for `retry N/M`. */
  attempts: number;
  /** The agent label of this node: the task id, or the review agent's current run (`code-r1`). */
  label: string;
  /** The validation fix round (`fixing`), or the one just finished (`validating` again). */
  round?: number;
  /** The validation fix round budget (`config.validationRounds`). */
  rounds?: number;
  /** What the node changed so far; absent before its first snapshot. */
  changes?: NodeChanges;
  /** The tester's test plan verdicts; set by `review:end`. */
  testPlan?: TestPlanView;
  /** ms epoch, the first time the node became running. */
  startedAt?: number;
  /** ms epoch, when the node reached done/merged/failed/skipped; cleared when it runs again. */
  endedAt?: number;
  /** How many attempts of this node were stopped for repeating the same tool calls (`reason.class === "loop"`). */
  loops?: number;
  /** The message of the latest loop stop. */
  lastLoop?: string;
  /** After a resume (KAN-97): the node kept its earlier result, or ran again. */
  resumed?: "reused" | "reran";
}

const FINISHED: ReadonlySet<NodeStatus> = new Set(["done", "merged", "failed", "skipped"]);

/** Applies `change` to `node` and stamps `startedAt` (first run only) and `endedAt` from the new status. */
function stamped(node: NodeView, change: Partial<NodeView>, now = Date.now()): NodeView {
  const next = { ...node, ...change };
  if (next.status === "running" && next.startedAt === undefined) next.startedAt = now;
  if (FINISHED.has(next.status)) {
    if (next.endedAt === undefined || node.status !== next.status) next.endedAt = now;
  } else if (next.endedAt !== undefined) delete next.endedAt;
  return next;
}

/** One line of the run's log, for the events panel. */
export interface RunEvent {
  /** `HH:MM:SS` */
  time: string;
  text: string;
}

/** How many run events the store keeps. */
export const EVENTS_KEPT = 20;

/** The review-phase nodes under the task graph, in display order. */
export const REVIEW_AGENTS: readonly PipelineAgent[] = ["gateFixer", "reviewer", "tester", "fixer"];

export interface ViewState {
  /** Task nodes by task id. */
  nodes: Record<string, NodeView>;
  /** The code reviewer, live tester and fixer nodes, and the validation fixer of the gate before the review. */
  agents: Record<PipelineAgent, NodeView> & Record<string, NodeView>;
  /** One entry per enabled reviewer, in order: its id, run-event agent key, node id and title. */
  reviewers: { id: string; agent: string; node: string; title: string }[];
  /** The validation gate before the first review. */
  gate: NodeView;
  /** The final merge into the starting branch. */
  merge: NodeView;
  phase: PhaseChange;
  /** Set once the run is over: the final summary shows under the graph. */
  summary?: RunEnd;
  /** The latest lines of the run's own log (not the agents' output), oldest first. */
  events: RunEvent[];
  /** Nodes the run waits to retry (`retry:available`); empty while it is going. */
  retryable: string[];
  /** The run also offers to merge what was done so far into the starting branch (`retry:available`). */
  mergeable: boolean;
  /** Set while the run waits for the human's review (`review:waiting`); `waiting` turns false on `review:decided`. */
  review?: {
    waiting: boolean;
    round: number;
    reviewRound?: number;
    blocking: Finding[];
    comments?: { total: number; open: number; addressed: number };
    /** The human's last decision, once the run left the wait. */
    decision?: "apply" | "drop" | "changes";
  };
  /** The failed nodes' errors and AI summaries, by node id (task id, or `@gate`, `@reviewer`, ...). */
  failures: Record<string, { error: string; summary: RunEventMap["failure:info"]["summary"] }>;
  /** The plan stage of a `--content` run (`plan:update`); absent for a run from a task folder. */
  plan?: PlanView;
  /** The run's escalations so far, in order of arrival; absent before the first. */
  escalations?: { id: string; node: string; status: "open" | "resolved" }[];
  /** The task graph after the latest resolution that changed it (`graph:changed`); the static one before. */
  graph?: { layers: string[][]; parents: Record<string, string[]> };
}

export interface RunStoreOptions {
  /** Ids of the task nodes, in display order. */
  taskIds: readonly string[];
  /** Tasks already merged before this run (a resume). */
  merged?: readonly string[];
  /** Attempt budget per task (`config.attempts`). */
  attempts: number;
  /** The run's enabled reviewers, in order; the built-ins when omitted. */
  reviewers?: readonly { id: string; name: string }[];
  /** True when they come from a reviewers file: nodes are titled with their names. */
  customReviewers?: boolean;
  /** The plan stage's last view, for a planned run's store created once its tasks exist. */
  plan?: PlanView;
}

/** The view of `agent` (a pipeline agent or a reviewer's agent key), or undefined when the run has no such node. */
export const agentView = (state: Pick<ViewState, "agents">, agent: string): NodeView | undefined =>
  Object.prototype.hasOwnProperty.call(state.agents, agent) ? (state.agents as Record<string, NodeView | undefined>)[agent] : undefined;

/**
 * The `ViewState.reviewers` entries of a run's reviewers (the built-ins when omitted). Built-in nodes keep their
 * historic titles (`code reviewer`, `live tester`) unless the reviewers come from a reviewers file.
 */
export function reviewerViews(reviewers?: readonly { id: string; name: string }[], custom?: boolean): ViewState["reviewers"] {
  return (reviewers ?? BUILTIN_REVIEWERS).map(({ id, name }) => ({
    id,
    agent: reviewerAgent(id),
    node: reviewerNode(id),
    title: custom ? name : id === "code" ? "code reviewer" : id === "tester" ? "live tester" : name,
  }));
}

/**
 * Event-sourced view model of a run for the terminal UI: folds the runner events into per-node states and the phase.
 * Every change produces a new `ViewState` object, so it can back `useSyncExternalStore`.
 */
export class RunStore {
  private state: ViewState;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: (() => void)[];

  constructor(events: RunEmitter, opts: RunStoreOptions) {
    const merged = new Set(opts.merged);
    const reviewers = reviewerViews(opts.reviewers, opts.customReviewers);
    const pipeline: Record<PipelineAgent, NodeView> = {
      reviewer: { status: "pending", attempt: 0, attempts: opts.attempts, label: "reviewer" },
      tester: { status: "pending", attempt: 0, attempts: opts.attempts, label: "tester" },
      fixer: { status: "pending", attempt: 0, attempts: opts.attempts, label: "fixer" },
      gateFixer: { status: "pending", attempt: 0, attempts: opts.attempts, label: "validation fixer" },
    };
    const extra: Record<string, NodeView> = Object.fromEntries(
      reviewers
        .filter((r) => !(r.agent in pipeline))
        .map((r) => [r.agent, { status: "pending", attempt: 0, attempts: opts.attempts, label: r.id }]),
    );
    this.state = {
      nodes: Object.fromEntries(
        opts.taskIds.map((id) => [
          id,
          { status: merged.has(id) ? "merged" : "pending", attempt: 0, attempts: opts.attempts, label: id },
        ]),
      ),
      agents: { ...extra, ...pipeline },
      reviewers,
      gate: { status: "pending", attempt: 0, attempts: 1, label: "validate" },
      merge: { status: "pending", attempt: 0, attempts: 1, label: "merge" },
      phase: { phase: "tasks" },
      events: [],
      retryable: [],
      mergeable: false,
      failures: {},
      ...(opts.plan ? { plan: opts.plan } : {}),
    };
    this.unsubscribe = [
      events.on("plan:update", (plan) => this.patch({ plan })),
      events.on("task:start", ({ taskId }) =>
        this.setNode(taskId, { status: "running", attempt: 1, round: undefined, rounds: undefined }),
      ),
      events.on("nodeChanges", ({ nodeId, changes }) => {
        if (nodeId in this.state.nodes) this.setNode(nodeId, { changes });
        else {
          const agent = Object.keys(this.state.agents).find((a) => agentNode(a) === nodeId);
          if (agent) this.setAgent(agent, { changes });
        }
      }),
      events.on("review:end", ({ round, reports }) => {
        const cases = reports.find((r) => r.reviewer === "tester")?.cases;
        if (reports.some((r) => r.reviewer === "tester"))
          this.setAgent("tester", { testPlan: cases ? { round, cases } : undefined });
      }),
      events.on("task:retry", ({ taskId, attempt, attempts, reason }) =>
        this.setNode(taskId, { status: "running", attempt, attempts, ...this.loopStop(this.state.nodes[taskId], reason) }),
      ),
      events.on("task:status", ({ taskId, status, round, rounds }) => this.setNode(taskId, { status, round, rounds })),
      events.on("task:merged", ({ taskId }) => this.setNode(taskId, { status: "merged" })),
      events.on("node:resumed", ({ taskId, reviewerId, origin }) => {
        if (taskId !== undefined && taskId in this.state.nodes) this.setNode(taskId, { resumed: origin });
        if (reviewerId !== undefined) this.setAgent(reviewerAgent(reviewerId), { resumed: origin });
      }),
      events.on("task:failed", ({ taskId }) => this.setNode(taskId, { status: "failed" })),
      events.on("escalation:open", ({ id, node }) =>
        this.patch({ escalations: [...(this.state.escalations ?? []).filter((e) => e.id !== id), { id, node, status: "open" }] }),
      ),
      events.on("escalation:resolved", ({ ids }) =>
        this.patch({
          escalations: (this.state.escalations ?? []).map((e) => (ids.includes(e.id) ? { ...e, status: "resolved" } : e)),
        }),
      ),
      events.on("graph:changed", ({ taskIds, layers, parents, requeued }) => {
        const nodes: Record<string, NodeView> = {};
        for (const id of taskIds) {
          const node = this.state.nodes[id];
          nodes[id] = !node
            ? { status: "pending", attempt: 0, attempts: opts.attempts, label: id }
            : requeued?.includes(id)
              ? stamped(node, { status: "pending", attempt: 0, round: undefined, rounds: undefined })
              : node;
        }
        // Removed tasks are dropped: `nodes` holds only the new task set.
        this.patch({ nodes, graph: { layers, parents } });
      }),
      events.on("phase:change", (phase) => {
        const gate = this.state.gate.status;
        if (phase.phase === "validate") this.patch({ phase, gate: stamped(this.state.gate, { status: "running" }) });
        else if (phase.phase !== "tasks" && (gate === "pending" || gate === "running")) {
          this.patch({ phase, gate: stamped(this.state.gate, { status: "done" }) });
        } else this.patch({ phase });
      }),
      events.on("merge:status", ({ status }) => this.patch({ merge: { ...this.state.merge, status } })),
      events.on("agent:start", ({ agent, label }) =>
        this.setAgent(agent, { status: "running", attempt: 1, label, round: undefined, rounds: undefined }),
      ),
      events.on("agent:retry", ({ agent, label, attempt, attempts, reason }) =>
        this.setAgent(agent, { status: "running", attempt, attempts, label, ...this.loopStop(agentView(this.state, agent), reason) }),
      ),
      events.on("agent:status", ({ agent, status, round, rounds, label }) =>
        this.setAgent(agent, { status, round, rounds, ...(label ? { label } : {}) }),
      ),
      events.on("agent:end", ({ agent, label, ok }) => this.setAgent(agent, { status: ok ? "done" : "failed", label })),
      events.on("retry:available", ({ nodes, merge }) => this.patch({ retryable: [...nodes], mergeable: merge === true })),
      events.on("review:waiting", ({ round, reviewRound, blocking }) => {
        this.reviewFindings = blocking;
        this.patch({ review: { waiting: true, round, ...(reviewRound !== undefined ? { reviewRound } : {}), blocking } });
      }),
      events.on("review:decided", ({ decision }) =>
        this.patch({ review: this.state.review ? { ...this.state.review, waiting: false, decision } : undefined }),
      ),
      events.on("failure:info", ({ nodeId, error, summary }) =>
        this.patch({ failures: { ...this.state.failures, [nodeId]: { error, summary } } }),
      ),
      events.on("run:restart", () => {
        // Everything that did not finish goes back to pending: the retried node, killed siblings, settled steps.
        const reset = (node: NodeView): NodeView =>
          node.status === "merged" || node.status === "done" || node.status === "escalated"
            ? node
            : stamped(node, { status: "pending", attempt: 0, round: undefined, rounds: undefined });
        const { agents } = this.state;
        this.patch({
          summary: undefined,
          retryable: [],
          mergeable: false,
          failures: {},
          nodes: Object.fromEntries(Object.entries(this.state.nodes).map(([id, node]) => [id, reset(node)])),
          agents: Object.fromEntries(Object.entries(agents).map(([id, node]) => [id, reset(node)])) as ViewState["agents"],
          gate: reset(this.state.gate),
          merge: reset(this.state.merge),
        });
      }),
      events.on("run:end", (summary) => {
        // Whatever was still waiting or in progress did not happen: an abort fails the running step.
        const settle = (node: NodeView): NodeView =>
          node.status === "pending"
            ? stamped(node, { status: "skipped" })
            : node.status === "running" ||
                node.status === "validating" ||
                node.status === "fixing" ||
                node.status === "merging"
              ? stamped(node, { status: "failed" })
              : node;
        const agents = {
          ...this.state.agents,
          fixer: settle(this.state.agents.fixer),
          gateFixer: settle(this.state.agents.gateFixer),
        };
        this.patch({ summary, agents, gate: settle(this.state.gate), merge: settle(this.state.merge) });
      }),
    ];
  }

  getState = (): ViewState => this.state;

  /** Adds a line of the run's own log to the events panel; a multi-line entry keeps its first line. */
  addEvent(text: string, now = new Date()): void {
    const first = text.split("\n").find((l) => l.trim() !== "");
    if (first === undefined) return;
    const lines = text.trim().split("\n").length;
    const event = { time: now.toTimeString().slice(0, 8), text: lines > 1 ? `${first.trimEnd()} …` : first.trimEnd() };
    this.patch({ events: [...this.state.events, event].slice(-EVENTS_KEPT) });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.listeners.clear();
  }

  /** The `loops`/`lastLoop` change for a retry; empty unless the attempt was stopped for a loop. */
  private loopStop(node: NodeView | undefined, reason?: { class: string; message: string }): Partial<NodeView> {
    return reason?.class === "loop" ? { loops: (node?.loops ?? 0) + 1, lastLoop: reason.message } : {};
  }

  private setNode(id: string, change: Partial<NodeView>): void {
    const node = this.state.nodes[id] ?? { status: "pending", attempt: 0, attempts: 1, label: id };
    this.patch({ nodes: { ...this.state.nodes, [id]: stamped(node, change) } });
  }

  private setAgent(agent: ReviewAgent, change: Partial<NodeView>): void {
    // Agents the run has no node for (not an enabled reviewer) are ignored.
    const node = agentView(this.state, agent);
    if (!node) return;
    this.patch({ agents: { ...this.state.agents, [agent]: stamped(node, change) } });
  }

  /** Drops findings whose ids are in `resolved` from the pause's open findings (all of them come back when nothing is resolved). */
  setReviewResolved(resolved: ReadonlySet<string>, comments?: { total: number; open: number; addressed: number }): void {
    const review = this.state.review;
    if (!review?.waiting) return;
    const all = this.reviewFindings;
    this.patch({ review: { ...review, blocking: all.filter((f) => !resolved.has(f.id)), ...(comments ? { comments } : {}) } });
  }

  private reviewFindings: Finding[] = [];

  private patch(change: Partial<ViewState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}

/** Ids of the failed nodes: tasks first in key order, then the gate, the review agents and the apply step. */
export function failedNodeIds(state: ViewState): string[] {
  const tasks = Object.keys(state.nodes).filter((id) => state.nodes[id]!.status === "failed");
  const pipeline: [string, NodeView][] = [
    [GATE_NODE, state.gate],
    [AGENT_NODE.gateFixer, state.agents.gateFixer],
    ...state.reviewers.flatMap((r): [string, NodeView][] => {
      const view = agentView(state, r.agent);
      return view ? [[r.node, view]] : [];
    }),
    [AGENT_NODE.fixer, state.agents.fixer],
    [MERGE_NODE, state.merge],
  ];
  return [...tasks, ...pipeline.filter(([, node]) => node.status === "failed").map(([id]) => id)];
}

/** File name for an agent label: anything but letters, digits, `.`, `_` and `-` becomes `-`. */
export const logFileName = (label: string): string => `${label.replace(/[^\w.-]+/g, "-")}.log`;

/**
 * Appends every agent's output to `<logsDir>/<label>.log` (PRD §7.9: full output is always kept, whatever the UI
 * shows). Returns a function that stops writing.
 */
export function writeAgentLogs(events: RunEmitter, logsDir: string): () => void {
  mkdirSync(logsDir, { recursive: true });
  return events.on("output", ({ label, text }) => {
    appendFileSync(path.join(logsDir, logFileName(label)), text.endsWith("\n") ? text : `${text}\n`);
  });
}
