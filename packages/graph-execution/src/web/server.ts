import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import { AdvisorError } from "../agents/advisor.js";
import { bridgeSocket, type BridgeTarget } from "../terminal/socket.js";
import { ASSETS_DIR, serveAsset } from "./assets.js";
import { labelsForNode, LogTail, validLabel } from "./logtail.js";
import { rangeChanges, rangeFileDiff } from "../git/git.js";
import { checkAnchor } from "../review/anchor.js";
import { allComments, commentFindingId, commentOutcomes, HumanReviewError, HumanReviewStore, loadHumanRound, openComments } from "../review/human.js";
import { z } from "zod";
import { capDiff, type ChangeTracker, type FileDiff, type FileLines, gitFileLines } from "../runner/changes.js";
import { execa } from "execa";
import type { RetryHub } from "../runner/retry-hub.js";
import { graphModel } from "../ui/model.js";
import { liveGraph } from "../ui/rungraph.js";
import type { Finding } from "../review/report.js";
import type { RunStore } from "../ui/store.js";
import { loadEscalations } from "../escalation/store.js";
import { currentTasks, readDraft, watchDrafts } from "../escalation/draft.js";
import type { Task } from "../graph/task.js";
import { summaryContent } from "../ui/Summary.js";

export interface WebMeta {
  /** Task ids per execution layer. */
  layers: string[][];
  parents: Record<string, readonly string[]>;
  mergeTarget?: string;
  runId: string;
  provider: string;
  startedAt: number;
  /** The run pauses for a human review before applying: the page draws a human review node. */
  humanReview?: boolean;
}

const NOT_WAITING = { error: "the run is not waiting for your review" };

/** Reads a JSON request body; an empty body is `{}`. Throws when it is over `limit` bytes or not JSON. */
export async function readJson(req: http.IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("request body is not valid JSON");
  }
}

/** The final diff of one file, with the same binary and size handling as a node's diff. */
export async function finalFileDiff(repo: string, from: string, to: string, file: string): Promise<FileDiff> {
  const { stdout } = await execa("git", ["--no-optional-locks", "diff", "--no-renames", "--numstat", from, to, "--", file], { cwd: repo });
  if (stdout.trim().startsWith("-\t-")) return { path: file, diff: "", truncated: false, binary: true };
  return capDiff(file, await rangeFileDiff(repo, from, to, file));
}

/** Lines [from, to] of one file at the review's final commit. */
export function finalFileLines(repo: string, ref: string, file: string, from: number, to: number): Promise<FileLines> {
  return gitFileLines(repo, ref, file, from, to);
}

export const MAX_FILE_LINES = 500;

/** Parses `from`/`to` of a `/file` request; `undefined` when they are not positive integers with to >= from. */
export function lineRange(params: URLSearchParams): { from: number; to: number } | undefined {
  const num = (v: string | null): number => (v !== null && /^\d+$/.test(v) ? Number(v) : NaN);
  const from = num(params.get("from"));
  const to = num(params.get("to"));
  return Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 1 && to >= from ? { from, to } : undefined;
}

/** The `/file` response body, or the error status; lines are clamped to the file's `total` and at most MAX_FILE_LINES. */
export function fileLinesBody(file: string, range: { from: number; to: number }, got: FileLines): { status: number; body: object } {
  if (got === "binary") return { status: 415, body: { error: "binary file" } };
  const to = Math.min(range.to, got.total);
  if (to - range.from >= MAX_FILE_LINES) return { status: 400, body: { error: `at most ${MAX_FILE_LINES} lines per request` } };
  return { status: 200, body: { path: file, from: range.from, to, lines: got.lines.slice(0, Math.max(0, to - range.from + 1)), total: got.total } };
}

/** The escalation advisors as the run page server drives them (`AdvisorSessions`, src/agents/advisor.ts). */
export interface AdvisorControl {
  /** Starts escalation `id`'s advisor unless it runs; rejects with an `AdvisorError` when it can't. */
  start(id: string): Promise<void>;
  restart(id: string): Promise<void>;
  /** The terminal of escalation `id`'s advisor, while it has one. */
  get(id: string): BridgeTarget | undefined;
  statuses(): Record<string, "running" | "exited">;
  /** Called whenever an advisor starts, exits or is stopped. */
  subscribe?(fn: () => void): () => void;
}

export interface WebServerOptions {
  store: RunStore;
  meta: WebMeta;
  pageFile?: URL | string;
  /** `POST /abort` while the run is going: same effect as Ctrl+C. */
  onAbort(): void;
  /** `POST /close` after the run ended, once the response is sent and the server is closing. */
  onClose(): void;
  /** `POST /retry/<id>`: re-runs a failed node while the run waits. */
  retry?: Pick<RetryHub, "retryNode"> & Partial<Pick<RetryHub, "mergeNow">>;
  /** `POST /escalations/resolve`: hands a resolution to the live run. */
  escalation?: Pick<RetryHub, "submitResolution">;
  /** `POST /review/apply` and `/review/drop`: answer the run's wait for the human's review. */
  review?: Pick<RetryHub, "decide">;
  /** `GET /changes/<id>?file=`: diff text of a node's changed file. */
  changes?: Pick<ChangeTracker, "fileDiff" | "fileLines">;
  /** The final diff and the human's comments, for `/review/diff` and `/review/comments`. */
  human?: { runDir: string; repo: string };
  /** The run's agent logs (`<runDir>/logs`), for `/logs` and the `log` events. */
  logsDir?: string;
  /** The run folder, for `/escalations`; `human.runDir` when omitted. */
  runDir?: string;
  /** The run's current task set, for `/escalations/<id>/tasks` and the draft preview; read from disk when omitted. */
  getTasks?: () => Task[];
  /** `POST /escalations/<id>/advisor[/restart]` and the WebSocket `/escalations/<id>/advisor/terminal`. */
  advisors?: AdvisorControl;
  /** Where the server listens; default 127.0.0.1, port 0. The page's URL and Host check always use 127.0.0.1:<port>. */
  /**
   * `token`: a secret every request must carry in `x-graph-execution-token` (a sandbox's page is reachable on its
   * Docker network, so Host and Origin alone don't protect it).
   */
  listen?: { host: string; port: number; token?: string };
}

/** The header graph-manager's proxy sends with a sandboxed run's page token. */
export const WEB_TOKEN_HEADER = "x-graph-execution-token";

/** Constant-time compare of the sent page token with the expected one. */
export function tokenMatches(sent: string | string[] | undefined, token: string): boolean {
  if (typeof sent !== "string") return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface WebServer {
  url: string;
  port: number;
  close(): Promise<void>;
  /** A fatal error after the server is up: the page shows it and allows Close. */
  setFatal(fatal: { message: string; hint?: string }): void;
  server: http.Server;
  /**
   * Swaps the run's graph: the planning page (no tasks yet) becomes the real run's page. The new store gets the old
   * one's event lines, the old store is disposed, and every open page gets one `state` event.
   */
  setGraph(next: { store: RunStore; changes?: Pick<ChangeTracker, "fileDiff" | "fileLines">; meta: Partial<WebMeta> }): void;
}

/** At most one `state` event per this many ms per client. */
const SSE_THROTTLE_MS = 100;
const PING_MS = 15_000;

export async function createWebServer({
  store: initialStore,
  meta,
  pageFile = new URL("./page.html", import.meta.url),
  onAbort,
  onClose,
  retry,
  review: reviewHub,
  escalation,
  changes: initialChanges,
  human,
  logsDir,
  runDir,
  getTasks,
  advisors,
  listen = { host: "127.0.0.1", port: 0 },
}: WebServerOptions): Promise<WebServer> {
  // Replaceable by `setGraph`: a planned run's page starts before its tasks exist.
  let store = initialStore;
  let changes = initialChanges;
  /** Told about every store change; one per open `/events` stream. */
  const notifiers = new Set<() => void>();
  let unsubscribeStore = store.subscribe(() => {
    for (const notify of notifiers) notify();
  });
  const clients = new Set<http.ServerResponse>();
  /** SSE connections by id, with the logs each one follows. */
  const streams = new Map<string, { res: http.ServerResponse; labels: Set<string>; unwatch?: () => void }>();
  const tail = logsDir
    ? new LogTail(logsDir, (label, offset, text) => {
        const data = `event: log\ndata: ${JSON.stringify({ label, offset, text })}\n\n`;
        for (const s of streams.values()) if (s.labels.has(label)) s.res.write(data);
      })
    : undefined;
  let port = 0;
  let fatal: { message: string; hint?: string } | undefined;
  const escalationDir = runDir ?? human?.runDir;
  /** A change counter per escalation's draft: the page refetches a draft when its counter changes. */
  const drafts: Record<string, number> = {};
  /** Pushes a `state` event to every SSE client (for changes the store does not see). */
  const kicks = new Set<() => void>();
  const stopDrafts = escalationDir
    ? watchDrafts(escalationDir, (id) => {
        drafts[id] = (drafts[id] ?? 0) + 1;
        for (const kick of kicks) kick();
      })
    : undefined;

  /** The task graph: the latest one a resolution changed (`graph:changed`), else the one the run started with. */
  const taskGraph = (): { layers: string[][]; parents: Record<string, readonly string[]> } =>
    store.getState().graph ?? { layers: meta.layers, parents: meta.parents };

  const snapshot = (): string => {
    const state = store.getState();
    // The same graph `readRunGraph` reads from graph.json (src/ui/rungraph.ts), human review node included.
    const graph = liveGraph({
      layers: meta.layers,
      parents: meta.parents,
      state,
      mergeTarget: meta.mergeTarget,
      humanReview: meta.humanReview === true,
      ended: fatal !== undefined,
    });
    return JSON.stringify({
      ...state,
      graph,
      runId: meta.runId,
      provider: meta.provider,
      mergeTarget: meta.mergeTarget,
      startedAt: meta.startedAt,
      humanReview: meta.humanReview === true,
      fatal,
      drafts,
      advisors: advisors?.statuses() ?? {},
      summaryContent: state.summary ? summaryContent(state.summary) : undefined,
    });
  };

  type Route = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;
  const json = (res: http.ServerResponse, status: number, body: object): http.ServerResponse =>
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  const routes: Record<string, Route> = {
    "GET /": async (_req, res) => {
      const html = await readFile(pageFile);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
    },
    "GET /escalations": async (_req, res) => {
      json(res, 200, { escalations: escalationDir ? await loadEscalations(escalationDir) : [] });
    },
    "POST /escalations/resolve": async (req, res) => {
      if (!escalation) return void json(res, 409, { error: { code: "not_waiting", message: "the run is not live" } });
      let body: unknown;
      try {
        body = await readJson(req);
      } catch (err) {
        return void json(res, 400, { error: { code: "invalid", message: err instanceof Error ? err.message : "bad request body" } });
      }
      const result = await escalation.submitResolution(body);
      if (!result.ok) return void json(res, result.status, { error: { code: result.code, message: result.message } });
      json(res, 200, { ok: true, requeued: result.requeued });
    },
    "GET /state": (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(snapshot());
    },
    "GET /events": (req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      const id = randomUUID();
      streams.set(id, { res, labels: new Set() });
      res.write(`event: hello\ndata: ${JSON.stringify({ id })}\n\n`);
      const send = (): void => void res.write(`event: state\ndata: ${snapshot()}\n\n`);
      send();
      clients.add(res);
      let timer: NodeJS.Timeout | undefined;
      let last = 0;
      const kick = (): void => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          last = Date.now();
          send();
        }, Math.max(0, SSE_THROTTLE_MS - (Date.now() - last)));
      };
      notifiers.add(kick);
      kicks.add(kick);
      const unsubscribe = (): void => void notifiers.delete(kick);
      const ping = setInterval(() => res.write(": ping\n\n"), PING_MS);
      req.on("close", () => {
        kicks.delete(kick);
        unsubscribe();
        clearInterval(ping);
        if (timer) clearTimeout(timer);
        clients.delete(res);
        streams.get(id)?.unwatch?.();
        streams.delete(id);
      });
    },
    "POST /abort": (_req, res) => {
      if (store.getState().summary !== undefined || fatal) return void json(res, 409, { error: "the run has ended" });
      json(res, 200, { ok: true });
      onAbort();
    },
    "POST /merge": (_req, res) => {
      const result = store.getState().mergeable && retry?.mergeNow ? retry.mergeNow() : undefined;
      if (!result || !result.ok) return void json(res, 409, { error: "there is nothing to merge now" });
      json(res, 200, { ok: true });
    },
    "GET /review": async (_req, res) => {
      const review = store.getState().review;
      if (!review?.waiting) return void json(res, 409, NOT_WAITING);
      const base = { round: review.round, blocking: await refreshBlocking() };
      if (!human) return void json(res, 200, base);
      const data = await loadHumanRound(human.runDir, review.round);
      if (!data) return void json(res, 200, base);
      const [files, comments] = await Promise.all([
        rangeChanges(human.repo, data.diffBase, data.diffHead),
        allComments(human.runDir, review.round),
      ]);
      const outcomes = review.reviewRound === undefined ? {} : await commentOutcomes(human.runDir, review.reviewRound, comments);
      json(res, 200, { ...base, diffBase: data.diffBase, diffHead: data.diffHead, files, comments, outcomes });
    },
    "GET /review/files": async (req, res) => {
      const review = store.getState().review;
      if (!review?.waiting) return void json(res, 409, NOT_WAITING);
      if (!human) return void json(res, 404, { error: "no diff available" });
      const round = Number(new URL(req.url ?? "/", "http://localhost").searchParams.get("round") ?? review.round);
      const data = Number.isInteger(round) && round >= 1 && round <= review.round ? await loadHumanRound(human.runDir, round) : undefined;
      if (!data) return void json(res, 400, { error: "unknown round" });
      json(res, 200, { round, files: await rangeChanges(human.repo, data.diffBase, data.diffHead) });
    },
    "GET /review/diff": async (req, res) => {
      const review = store.getState().review;
      if (!review?.waiting) return void json(res, 409, NOT_WAITING);
      if (!human) return void json(res, 404, { error: "no diff available" });
      const params = new URL(req.url ?? "/", "http://localhost").searchParams;
      const file = params.get("file");
      const round = Number(params.get("round") ?? review.round);
      const data = Number.isInteger(round) && round >= 1 && round <= review.round ? await loadHumanRound(human.runDir, round) : undefined;
      if (!data || file === null) return void json(res, 400, { error: "unknown file" });
      // Only paths from that round's own diff reach git.
      const files = await rangeChanges(human.repo, data.diffBase, data.diffHead);
      if (!files.some((f) => f.path === file)) return void json(res, 400, { error: "unknown file" });
      json(res, 200, await finalFileDiff(human.repo, data.diffBase, data.diffHead, file));
    },
    "GET /file": async (req, res) => {
      const params = new URL(req.url ?? "/", "http://localhost").searchParams;
      const file = params.get("path");
      const range = lineRange(params);
      if (file === null || file === "" || !range) return void json(res, 400, { error: "path, from and to are required" });
      const send = (got: FileLines | undefined): void => {
        if (!got) return void json(res, 404, { error: `no content for ${file}` });
        const r = fileLinesBody(file, range, got);
        json(res, r.status, r.body);
      };
      const nodeId = params.get("node");
      if (nodeId !== null) {
        const node = graphModel({ ...taskGraph(), state: store.getState(), mergeTarget: meta.mergeTarget }).nodes.get(nodeId);
        if (!node) return void json(res, 404, { error: `unknown node ${nodeId}` });
        // Only paths from the node's own change list reach the tracker.
        if (!(node.view.changes?.files ?? []).some((f) => f.path === file)) return void json(res, 400, { error: "unknown file" });
        return void send(await changes?.fileLines(nodeId, file, range.from, range.to));
      }
      const review = store.getState().review;
      if (!review?.waiting) return void json(res, 409, NOT_WAITING);
      if (!human) return void json(res, 404, { error: "no diff available" });
      const round = Number(params.get("round") ?? "");
      if (!Number.isInteger(round) || round < 1 || round > review.round) return void json(res, 404, { error: "unknown round" });
      const data = await loadHumanRound(human.runDir, round);
      if (!data) return void json(res, 404, { error: "unknown round" });
      const files = await rangeChanges(human.repo, data.diffBase, data.diffHead);
      if (!files.some((f) => f.path === file)) return void json(res, 400, { error: "unknown file" });
      send(await finalFileLines(human.repo, data.diffHead, file, range.from, range.to).catch(() => undefined));
    },
    "POST /review/comments": async (req, res) => {
      if (!store.getState().review?.waiting) return void json(res, 409, NOT_WAITING);
      if (!human) return void json(res, 404, { error: "comments are not available" });
      const review = store.getState().review;
      const data = review ? await loadHumanRound(human.runDir, review.round) : undefined;
      await commentWrite(req, res, newCommentSchema, (input) => humanStore(human.runDir).add(input), 201, data && ((input) => checkAnchor(human.repo, data.diffBase, data.diffHead, input)));
    },
    "POST /review/apply": async (req, res) => {
      const review = store.getState().review;
      if (!review?.waiting || !reviewHub) return void json(res, 409, NOT_WAITING);
      let body: unknown;
      try {
        body = await readJson(req);
      } catch (err) {
        return void json(res, 400, { error: err instanceof Error ? err.message : "bad request body" });
      }
      const force = typeof body === "object" && body !== null && (body as { force?: unknown }).force === true;
      if ((await refreshBlocking()).length > 0 && !force) {
        return void json(res, 409, { error: "open findings: pass force to apply anyway" });
      }
      const result = reviewHub.decide({ review: "apply", force });
      if (!result.ok) return void json(res, 409, NOT_WAITING);
      json(res, 200, { ok: true });
    },
    "POST /review/changes": async (_req, res) => {
      const review = store.getState().review;
      if (!review?.waiting || !reviewHub) return void json(res, 409, NOT_WAITING);
      if (!human || openComments(await allComments(human.runDir, review.round)).length === 0) {
        return void json(res, 409, { error: "write or reopen a comment first" });
      }
      const result = reviewHub.decide({ review: "changes" });
      if (!result.ok) return void json(res, 409, NOT_WAITING);
      json(res, 200, { ok: true });
    },
    "POST /review/drop": (_req, res) => {
      if (!store.getState().review?.waiting || !reviewHub) return void json(res, 409, NOT_WAITING);
      const result = reviewHub.decide({ review: "drop" });
      if (!result.ok) return void json(res, 409, NOT_WAITING);
      json(res, 200, { ok: true });
    },
    "POST /close": (_req, res) => {
      if (store.getState().summary === undefined && !fatal) return void json(res, 409, { error: "the run is still going" });
      // Close only after the response is flushed, or the browser sees a network error.
      res.once("finish", () => {
        void closeServer().then(onClose);
      });
      json(res, 200, { ok: true });
    },
  };

  /** The human decides: findings of resolved comments stop blocking. Updates the snapshot and returns the open ones. */
  const refreshBlocking = async (): Promise<Finding[]> => {
    const review = store.getState().review;
    if (!review) return [];
    if (human) {
      const all = await allComments(human.runDir, review.round);
      const resolved = new Set(all.filter((c) => c.status === "resolved").map((c) => commentFindingId(c.id)));
      store.setReviewResolved(resolved);
      const open = openComments(all);
      const stillBlocking = new Set((store.getState().review?.blocking ?? []).map((f) => f.id));
      // Earlier comments the reviewer no longer flags; nothing is "addressed" before a human round ran.
      const addressed = review.round > 1 ? open.filter((c) => !stillBlocking.has(commentFindingId(c.id))).length : 0;
      store.setReviewResolved(resolved, { total: all.length, open: open.length, addressed });
    }
    return store.getState().review?.blocking ?? [];
  };

  const stores = new Map<string, HumanReviewStore>();
  const humanStore = (runDir: string): HumanReviewStore => {
    let found = stores.get(runDir);
    if (!found) stores.set(runDir, (found = new HumanReviewStore(runDir)));
    return found;
  };
  const newCommentSchema = z.object({
    file: z.string().min(1).optional(),
    side: z.enum(["new", "old"]).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    line: z.number().int().min(1).optional(),
    snippet: z.string().max(2000).optional(),
    body: z.string().trim().min(1).max(10_000),
    liveCheck: z.boolean().optional(),
  });
  const patchCommentSchema = z.object({ body: z.string().trim().min(1).max(10_000).optional(), liveCheck: z.boolean().optional() });
  const reopenSchema = z.object({ followUp: z.string().max(10_000).optional() });
  const commentWrite = async <T extends z.ZodTypeAny>(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    schema: T,
    act: (input: z.infer<T>) => Promise<unknown>,
    status: number,
    check?: (input: z.infer<T>) => Promise<string | undefined>,
  ): Promise<void> => {
    let body: unknown;
    try {
      body = await readJson(req);
    } catch (err) {
      return void json(res, 400, { error: err instanceof Error ? err.message : "bad request body" });
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) return void json(res, 400, { error: parsed.error.issues[0]?.message ?? "invalid comment" });
    const input = parsed.data as { file?: string; line?: number; startLine?: number };
    if ((input.line !== undefined || input.startLine !== undefined) && input.file === undefined) return void json(res, 400, { error: "startLine needs a file" });
    try {
      const problem = await check?.(parsed.data);
      if (problem) return void json(res, 400, { error: problem });
      const result = (await act(parsed.data)) as object;
      await refreshBlocking();
      json(res, status, result);
    } catch (err) {
      if (!(err instanceof HumanReviewError)) throw err;
      json(res, err.kind === "unknown" ? 404 : 400, { error: err.message });
    }
  };
  const commentRoute = async (method: string, id: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!store.getState().review?.waiting) return void json(res, 409, NOT_WAITING);
    if (!human) return void json(res, 404, { error: "comments are not available" });
    const comments = humanStore(human.runDir);
    if (method === "PUT") return commentWrite(req, res, patchCommentSchema, (patch) => comments.edit(id, patch), 200);
    try {
      await comments.remove(id);
      json(res, 200, { ok: true });
    } catch (err) {
      if (!(err instanceof HumanReviewError)) throw err;
      json(res, err.kind === "unknown" ? 404 : 400, { error: err.message });
    }
  };

  const statusRoute = async (id: string, action: "resolve" | "reopen", req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!store.getState().review?.waiting) return void json(res, 409, NOT_WAITING);
    if (!human) return void json(res, 404, { error: "comments are not available" });
    const comments = humanStore(human.runDir);
    if (action === "resolve") {
      try {
        const resolved = await comments.resolve(id);
        await refreshBlocking();
        return void json(res, 200, resolved);
      } catch (err) {
        if (!(err instanceof HumanReviewError)) throw err;
        return void json(res, err.kind === "unknown" ? 404 : 400, { error: err.message });
      }
    }
    await commentWrite(
      req,
      res,
      reopenSchema,
      async (input) => {
        const reopened = await comments.reopen(id, input.followUp);
        await refreshBlocking();
        return reopened;
      },
      200,
    );
  };

  const retryRoute = (id: string, res: http.ServerResponse): void => {
    if (!graphModel({ ...taskGraph(), state: store.getState(), mergeTarget: meta.mergeTarget }).nodes.has(id)) {
      return void json(res, 404, { error: `unknown node ${id}` });
    }
    const result = store.getState().retryable.includes(id) && retry ? retry.retryNode(id) : undefined;
    if (!result || !result.ok) return void json(res, 409, { error: `${id} is not failed` });
    json(res, 200, { ok: true });
  };

  const changesRoute = async (id: string, file: string | null, res: http.ServerResponse): Promise<void> => {
    const node = graphModel({ ...taskGraph(), state: store.getState(), mergeTarget: meta.mergeTarget }).nodes.get(id);
    if (!node) return void json(res, 404, { error: `unknown node ${id}` });
    const files = node.view.changes?.files ?? [];
    if (file === null) return void json(res, 200, { files });
    // Only paths from the node's own change list reach the tracker.
    if (!files.some((f) => f.path === file)) return void json(res, 400, { error: "unknown file" });
    const diff = await changes?.fileDiff(id, file);
    if (!diff) return void json(res, 404, { error: `no diff for ${file}` });
    json(res, 200, diff);
  };

  const logsRoute = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    if (!tail) return void json(res, 404, { error: "logs are not available" });
    const pathname = url.pathname;
    if (pathname === "/logs/subscribe") {
      if (req.method !== "POST") return void res.writeHead(405).end("Method Not Allowed");
      let body: { client?: unknown; labels?: unknown; offsets?: unknown };
      try {
        body = (await readJson(req)) as typeof body;
      } catch (err) {
        return void json(res, 400, { error: err instanceof Error ? err.message : "bad request body" });
      }
      const stream = typeof body.client === "string" ? streams.get(body.client) : undefined;
      if (!stream) return void json(res, 404, { error: "unknown client" });
      const labels = body.labels;
      if (!Array.isArray(labels) || !labels.every((l): l is string => typeof l === "string")) return void json(res, 400, { error: "labels must be strings" });
      if (!labels.every(validLabel)) return void json(res, 400, { error: "invalid log label" });
      stream.unwatch?.();
      stream.unwatch = undefined;
      stream.labels = new Set();
      try {
        const offsets = body.offsets && typeof body.offsets === "object" ? (body.offsets as Record<string, number>) : {};
        // A log another tab already follows is caught up for this one first, from its own offset.
        const catchUp = (label: string, offset: number, text: string): void =>
          void stream.res.write(`event: log\ndata: ${JSON.stringify({ label, offset, text })}\n\n`);
        stream.unwatch = tail.subscribe(labels, offsets, catchUp);
      } catch (err) {
        const message = err instanceof Error ? err.message : "cannot watch";
        return void json(res, message.startsWith("unknown") ? 404 : 400, { error: message });
      }
      stream.labels = new Set(labels);
      return void res.writeHead(204).end();
    }
    if (req.method !== "GET") return void res.writeHead(405).end("Method Not Allowed");
    if (pathname === "/logs") {
      const node = url.searchParams.get("node");
      const all = await tail.list();
      const keep = node === null ? new Set(all.map((l) => l.label)) : new Set(labelsForNode(node, all.map((l) => l.label)));
      return void json(res, 200, { logs: all.filter((l) => keep.has(l.label)).map(({ label, size, tail: t }) => ({ label, size, tail: t })) });
    }
    let label: string;
    try {
      label = decodeURIComponent(pathname.slice("/logs/".length));
    } catch {
      return void json(res, 404, { error: "unknown log" });
    }
    if (!validLabel(label)) return void json(res, 404, { error: "unknown log" });
    try {
      json(res, 200, await tail.full(label));
    } catch {
      json(res, 404, { error: "unknown log" });
    }
  };

  /** `GET /escalations/<id>/draft` and `/escalations/<id>/tasks`. */
  const escalationRoute = async (id: string, what: "draft" | "tasks", res: http.ServerResponse): Promise<void> => {
    const known = escalationDir ? (await loadEscalations(escalationDir)).some((e) => e.id === id) : false;
    if (!escalationDir || !known) return void json(res, 404, { error: { code: "unknown", message: `unknown escalation ${id}` } });
    if (what === "tasks") return void json(res, 200, { tasks: getTasks ? getTasks() : await currentTasks(escalationDir) });
    json(res, 200, await readDraft(escalationDir, id, getTasks ? { tasks: getTasks() } : {}));
  };

  /** `POST /escalations/<id>/advisor` and `/escalations/<id>/advisor/restart`. */
  const advisorRoute = async (id: string, restart: boolean, res: http.ServerResponse): Promise<void> => {
    const record = escalationDir ? (await loadEscalations(escalationDir)).find((e) => e.id === id) : undefined;
    if (!record) return void json(res, 404, { error: { code: "unknown", message: `unknown escalation ${id}` } });
    if (record.status !== "open") return void json(res, 409, { error: { code: "not_open", message: `escalation ${id} is already resolved` } });
    if (!advisors) return void json(res, 501, { error: { code: "unavailable", message: "this run has no advisor terminal" } });
    try {
      await (restart ? advisors.restart(id) : advisors.start(id));
    } catch (err) {
      if (err instanceof AdvisorError) return void json(res, err.status, { error: { code: err.code, message: err.message } });
      return void json(res, 500, { error: { code: "error", message: err instanceof Error ? err.message : String(err) } });
    }
    json(res, 200, { running: true });
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(req.headers.host ?? "")) return void res.writeHead(421).end("Misdirected Request");
    if (listen.token !== undefined && !tokenMatches(req.headers[WEB_TOKEN_HEADER], listen.token)) return void res.writeHead(401).end("Unauthorized");
    const origin = req.headers.origin;
    if (req.method !== "GET" && req.method !== "HEAD" && origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) {
      return void res.writeHead(403).end("Forbidden");
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    if (pathname.startsWith("/assets/")) {
      if (req.method !== "GET") return void res.writeHead(405).end("Method Not Allowed");
      if (!(await serveAsset(ASSETS_DIR, pathname, res))) res.writeHead(404).end("Not Found");
      return;
    }
    if (pathname === "/logs" || pathname.startsWith("/logs/")) return logsRoute(req, res, url);
    if (req.method === "GET" && pathname.startsWith("/changes/")) {
      let id: string;
      try {
        id = decodeURIComponent(pathname.slice("/changes/".length));
      } catch {
        return void json(res, 404, { error: "unknown node" });
      }
      return changesRoute(id, url.searchParams.get("file"), res);
    }
    const action = req.method === "POST" ? /^\/review\/comments\/([^/]+)\/(resolve|reopen)$/.exec(pathname) : null;
    if (action) {
      let id: string;
      try {
        id = decodeURIComponent(action[1]!);
      } catch {
        return void json(res, 404, { error: "unknown comment" });
      }
      return statusRoute(id, action[2] as "resolve" | "reopen", req, res);
    }
    if ((req.method === "PUT" || req.method === "DELETE") && pathname.startsWith("/review/comments/")) {
      let id: string;
      try {
        id = decodeURIComponent(pathname.slice("/review/comments/".length));
      } catch {
        return void json(res, 404, { error: "unknown comment" });
      }
      return commentRoute(req.method, id, req, res);
    }
    const esc = req.method === "GET" ? /^\/escalations\/([^/]+)\/(draft|tasks)$/.exec(pathname) : null;
    if (esc) {
      let id: string;
      try {
        id = decodeURIComponent(esc[1]!);
      } catch {
        return void json(res, 404, { error: { code: "unknown", message: "unknown escalation" } });
      }
      return escalationRoute(id, esc[2] as "draft" | "tasks", res);
    }
    const adv = req.method === "POST" ? /^\/escalations\/([^/]+)\/advisor(\/restart)?$/.exec(pathname) : null;
    if (adv) {
      let id: string;
      try {
        id = decodeURIComponent(adv[1]!);
      } catch {
        return void json(res, 404, { error: { code: "unknown", message: "unknown escalation" } });
      }
      return advisorRoute(id, adv[2] !== undefined, res);
    }
    if (req.method === "POST" && pathname.startsWith("/retry/")) {
      let id: string;
      try {
        id = decodeURIComponent(pathname.slice("/retry/".length));
      } catch {
        return void json(res, 404, { error: "unknown node" });
      }
      return retryRoute(id, res);
    }
    const route = routes[`${req.method} ${pathname}`];
    if (route) return void (await route(req, res));
    const known = pathname.startsWith("/retry/") || pathname.startsWith("/escalations/") || pathname.startsWith("/changes/") || pathname.startsWith("/review/comments/") || Object.keys(routes).some((k) => k.endsWith(` ${pathname}`));
    res.writeHead(known ? 405 : 404).end(known ? "Method Not Allowed" : "Not Found");
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  // The advisor terminals' WebSockets. An upgrade is a GET, so `handle`'s checks are repeated here, the Origin one
  // included (a page on another site may open a WebSocket to localhost).
  const wss = new WebSocketServer({ noServer: true });
  /** The open terminal sockets, with their escalation id. */
  const sockets = new Map<WebSocket, string>();
  const refuse = (socket: Duplex, status: string): void => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => undefined);
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(req.headers.host ?? "")) return refuse(socket, "421 Misdirected Request");
    if (listen.token !== undefined && !tokenMatches(req.headers[WEB_TOKEN_HEADER], listen.token)) return refuse(socket, "401 Unauthorized");
    const origin = req.headers.origin;
    if (origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) return refuse(socket, "403 Forbidden");
    const m = /^\/escalations\/([^/]+)\/advisor\/terminal$/.exec(new URL(req.url ?? "/", "http://localhost").pathname);
    if (!m) return refuse(socket, "404 Not Found");
    let id: string;
    try {
      id = decodeURIComponent(m[1]!);
    } catch {
      return refuse(socket, "404 Not Found");
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = advisors?.get(id);
      if (!session) return ws.close(4404, "no advisor terminal");
      sockets.set(ws, id);
      ws.on("close", () => sockets.delete(ws));
      bridgeSocket(ws, session);
    });
  });
  // A stopped advisor (its escalation was resolved) drops its sockets; the page also hears about it in `state`.
  const stopAdvisors = advisors?.subscribe?.(() => {
    for (const [ws, id] of sockets) if (!advisors.get(id)) ws.close(4404, "the advisor was stopped");
    for (const kick of kicks) kick();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listen.port, listen.host, resolve);
  });
  port = (server.address() as AddressInfo).port;

  /**
   * Shuts the server. With `final`, every open page first gets the current state (no throttle) and an `end` event, so
   * it keeps the last state and knows the run process has ended instead of reconnecting.
   */
  function closeServer(final = false): Promise<void> {
    if (final) {
      const data = `event: state\ndata: ${snapshot()}\n\nevent: end\ndata: ${JSON.stringify({ reason: "exited" })}\n\n`;
      for (const res of clients) res.write(data);
    }
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const res of clients) res.end();
      tail?.close();
      unsubscribeStore();
      stopDrafts?.();
      stopAdvisors?.();
      for (const ws of sockets.keys()) ws.terminate();
      sockets.clear();
      wss.close();
      server.closeAllConnections();
    });
  }

  function setGraph(next: { store: RunStore; changes?: Pick<ChangeTracker, "fileDiff" | "fileLines">; meta: Partial<WebMeta> }): void {
    Object.assign(meta, next.meta);
    changes = next.changes;
    const old = store;
    if (next.store !== old) {
      unsubscribeStore();
      for (const e of old.getState().events) next.store.addEvent(e.text);
      store = next.store;
      unsubscribeStore = store.subscribe(() => {
        for (const notify of notifiers) notify();
      });
      old.dispose();
    }
    for (const notify of notifiers) notify();
  }

  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    server,
    close: () => closeServer(true),
    setGraph,
    setFatal: (f) => {
      fatal = f;
      store.addEvent(`error: ${f.message}`);
    },
  };
}
