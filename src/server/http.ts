import { handleServiceRequest } from "./service-requests.ts";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { HubConfig } from "../config/schema.ts";
import { isRunProfile, type AskRequest, type AskResponse, type EmbedStatus, type ModelCalls, type ModelGateDecision, type RunDetail, type SearchRequest, type SearchResponse, type ThreadInfo } from "../shared/api.ts";
import { nodeSlice } from "../config/load.ts";
import {
  INGEST_STORAGE_RETRY_SECONDS,
  SEARCH_MAX_SESSION_LIMIT,
  SERVER_INGEST_MAX_DECOMPRESSED_BYTES,
  SHOW_MAX_CONTEXT,
} from "../shared/limits.ts";
import { BUILD, VERSION } from "../version.ts";
import { healthHistory, healthSchedule, healthSettings, listHealth, offerHealthCheck, recordHealth, requestHealthCheck, summarizeHealth } from "./health.ts";
import {
  authenticate,
  clientIp,
  newToken,
  normalizeEnrollCode,
  sha256hex,
  type NodeRow,
} from "./auth.ts";
import { ingestBatch, scrubBatch, SQLITE_FULL, validateIngestBody, type IngestStorageProblem } from "./ingest.ts";
import { FileInbox } from "./file-inbox.ts";
import { FILE_INBOX_SAMPLE_MAX_AGE_MS } from "../shared/file-inbox.ts";
import { FileLibrary } from "./file-library.ts";
import { checkPin, setPin } from "./team-approvals.ts";
import { TEAM_FILE_ROUTE, TeamFiles } from "./team-files.ts";
import { claimNotify, finishNotify } from "./notify.ts";
import { refreshPullRequests } from "./pull-requests.ts";
import { loadSecrets } from "./secrets.ts";
import { listUnfinished } from "./unfinished.ts";
import { foldersToCheck, reportFolders } from "./work-folders.ts";
import { claimSkillOperation, createSkillOperation, finishSkillOperation, getSkillOperation, readSkillOperationJson } from "./skill-ops.ts";
import { listQuota, observeQuota, poolStatus, setQuota } from "./quota.ts";
import { countDropped, dismissDropped, getDropped, listDropped, relaunchDropped } from "./dropped.ts";
import { chooseTier } from "./router/modelgate.ts";
import { route as routeTask } from "./router/pipeline.ts";
import type { Classifier } from "./router/types.ts";
import { claimFetch, createFetch, finishFetch, getFetch, isFetchFinished } from "./rawfetch.ts";
import { jsonResponse } from "./respond.ts";
import { LlmError } from "./llm.ts";
import {
  cancelRun,
  claimRun,
  cleanTitle,
  createRun,
  expireQuestions,
  finishRun,
  getRun,
  getRunLog,
  closeThread,
  getThreads,
  releaseThread,
  reserveThread,
  listTargets,
  heartbeatRuns,
  isRunTerminal,
  checkNewRun,
  listRuns,
  needsModelGate,
  progressRun,
  replyRun,
  approveRun,
  RunError,
  repeatedRun,
  runByRequestId,
  startRun,
  Waiters,
  ownerSettings,
} from "./runs.ts";
import { redactText } from "../agent/redact.ts";
import { addNote, buildReport, listNotes, logUsage } from "./report.ts";
import { parseSince, search, type RetrieveRequest } from "./search.ts";
import type { ScopedAsk } from "./ask.ts";
import {
  hideSession, logReads, mayReadOriginal, personOf, readsOf, routePolicy, runVisible, sessionAccess, shareProject, stillReadable, summaryOnly,
  syncTeam, teamConfig, teamInfo, teamSessions, unshareProject, viewerOf, type Viewer,
} from "./team.ts";
import { listSessionInventory, pollWorkStatus, WorkError } from "./work.ts";

import { QUERY_ID_PATTERN, type QueryHistory, type QueryRecordInput } from "./query-log.ts";
import { getSessionShow } from "./sessions.ts";
import { distDigest } from "./dist.ts";
import { waiterArrived, waiterLeft } from "./owner-telegram.ts";
import { cleanSnapshot, MACHINE_STATUS_MAX_BYTES, MachineStatus, statusPage } from "./machine-status.ts";

const DIST_WHITELIST = /^(hub-linux-x64|hub-linux-arm64|hub-windows-x64\.exe|hubw-windows-x64\.exe|SHA256SUMS)$/;
const ENROLL_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const ENROLL_FAILURE_LIMIT = 10;

export interface CreateServerOptions {
  db: Database;
  config: HubConfig;
  configVersion: string;
  distDir: string;
  /** <data dir>/team-files: files between people, between the two yeses (team-files.ts). */
  teamFilesDir?: string;
  /** <data dir>/file-inbox: undelivered inbox payload files. Inbox uploads are refused without it. */
  fileInboxDir?: string;
  /** Bytes the server can still take above its reserve (createStorageRoom); inbox uploads are refused without it. */
  fileInboxServerRoom?: () => number | undefined;
  /** Test hook: replaces the machine-status lookup of a recipient's latest sample. */
  fileInboxRecipientSample?: (node: string) => { os: string; disks: { name: string; total: number; free: number }[] } | "missing" | "stale";
  port: number;
  hostname?: string;
  /** When this server began; default now. */
  startedAt?: number;
  /** Injectable clock, so tests can simulate enroll-code expiry. */
  now?: () => number;
  /** Hybrid retrieval (keyword + semantic); falls back to keyword-only `search` when absent. */
  retrieve?: (req: RetrieveRequest) => Promise<SearchResponse>;
  /** `hub ask`; absent when hub.yaml has no `ask:` section or its keys are missing. */
  ask?: (req: ScopedAsk) => Promise<AskResponse>;
  askMaxPerMinute?: number;
  /** Optional asynchronous store, gated separately by the caller allowlist. */
  queryLog?: QueryHistory;
  checkIngestStorage?: () => IngestStorageProblem | undefined;
  /** Told what came of each batch the disk check let through (watch.ts): SQLite can be full before the disk is. */
  onIngest?: (problem: IngestStorageProblem | undefined, now: number) => void;
  /** Semantic index progress for `hub status`; absent when keyword-only. */
  embedStatus?: () => EmbedStatus;
  /** Automatic routing's classifier; absent when hub.yaml has no `router:` or its key is missing. */
  classifier?: Classifier;
  /** Who answers the model calls, for `hub status`. */
  modelCalls?: () => ModelCalls;
  /** Test hook: replaces the call to GitHub for its open pull requests. */
  githubFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** This server's build, compared with each agent's in health checks; default BUILD. */
  build?: string;
}

interface Ctx extends CreateServerOptions {
  now: () => number;
  startedAt: number;
  waiters: Waiters;
  enrollFailures: number[];
  askTimes: Map<string, number[]>;
  routeTimes: Map<string, number[]>;
  /** Dispatches being worked on, by "<node> <request id>" (handleRunByRequest). */
  sending: Map<string, Set<Promise<unknown>>>;
  machineStatus: MachineStatus;
  fileInbox: FileInbox;
  fileLibrary: FileLibrary;
  teamFiles: TeamFiles;
}

interface SourceRow {
  node: string;
  harness: string;
  state: string;
  last_error: string | null;
  last_ingest_at: number | null;
  events_count: number;
}

/** Result of routing a request: the response, and the node name for the access log (if known). */
interface Handled {
  response: Response;
  node?: string;
}

async function readJson(req: Request): Promise<Record<string, unknown> | undefined> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function pruneFailures(ctx: Ctx, now: number): void {
  const cutoff = now - ENROLL_FAILURE_WINDOW_MS;
  ctx.enrollFailures = ctx.enrollFailures.filter((t) => t > cutoff);
}

async function handleEnroll(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const now = ctx.now();
  pruneFailures(ctx, now);
  if (ctx.enrollFailures.length >= ENROLL_FAILURE_LIMIT) {
    return { response: jsonResponse(429, { error: "rate_limited" }) };
  }

  const body = await readJson(req);
  const code = typeof body?.code === "string" ? body.code : undefined;
  const fail = () => {
    ctx.enrollFailures.push(now);
    return { response: jsonResponse(400, { error: "invalid_or_expired_code" }) };
  };
  if (!code) return fail();

  const codeHash = sha256hex(normalizeEnrollCode(code));
  const row = ctx.db
    .query("SELECT * FROM enroll_codes WHERE code_hash = ?")
    .get(codeHash) as
    | { code_hash: string; node_name: string; scopes: string; expires_at: number; used_at: number | null }
    | null;
  if (!row || row.used_at !== null || row.expires_at <= now) return fail();

  const os = body?.os === "windows" || body?.os === "darwin" ? body.os : "linux";
  const hostname = typeof body?.hostname === "string" ? body.hostname : null;
  const agentVersion = typeof body?.agent_version === "string" ? body.agent_version : null;
  const token = newToken();
  const tokenHash = sha256hex(token);

  const tx = ctx.db.transaction(() => {
    ctx.db
      .query("UPDATE enroll_codes SET used_at = ? WHERE code_hash = ?")
      .run(now, codeHash);
    ctx.db
      .query(
        `INSERT INTO nodes (name, os, hostname, token_hash, scopes, tailnet_ip, enrolled_at, last_seen_at, agent_version, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)
         ON CONFLICT(name) DO UPDATE SET
           os = excluded.os,
           hostname = excluded.hostname,
           token_hash = excluded.token_hash,
           scopes = excluded.scopes,
           tailnet_ip = excluded.tailnet_ip,
           enrolled_at = excluded.enrolled_at,
           agent_version = excluded.agent_version,
           revoked_at = NULL`,
      )
      .run(row.node_name, os, hostname, tokenHash, row.scopes, ip, now, agentVersion);
  });
  tx();

  return {
    response: jsonResponse(200, {
      node: row.node_name,
      token,
      server_url: ctx.config.services.hub.url,
      scopes: row.scopes ? row.scopes.split(",") : [],
    }),
    node: row.node_name,
  };
}

async function handleHeartbeat(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip);
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  const agentVersion = typeof body?.agent_version === "string" ? body.agent_version : null;
  const now = ctx.now();
  ctx.db
    .query("UPDATE nodes SET last_seen_at = ?, agent_version = ? WHERE name = ?")
    .run(now, agentVersion, auth.node.name);
  const cancel = heartbeatRuns(ctx.db, auth.node.name, body?.active_runs, now);
  const distSums = ctx.config.nodes[auth.node.name]?.auto_update ? distDigest(ctx.distDir) : null;
  const health = offerHealthCheck(ctx.db, ctx.config, auth.node.name, body?.health_start === true, now);
  return {
    response: jsonResponse(200, {
      config_version: ctx.configVersion,
      cancel,
      ...(distSums ? { dist_sums: distSums } : {}),
      ...(health ? { health } : {}),
    }),
    node: auth.node.name,
  };
}

/** Longest a long-poll (job claim, run wait) holds a request; Bun.serve's idleTimeout is set above it. */
const LONG_POLL_MAX_S = 25;

function waitSeconds(url: URL): number {
  const w = Number(url.searchParams.get("wait") ?? "0");
  return Number.isFinite(w) ? Math.min(Math.max(w, 0), LONG_POLL_MAX_S) : 0;
}

function runErrorResponse(err: unknown, node?: string): Handled {
  if (err instanceof RunError) return { response: jsonResponse(err.status, { error: err.code, detail: err.message }), node };
  throw err;
}

/** Takes one classifier call from `node`'s per-minute budget (routing and the model gate share it); false when it's spent. */
function takeClassifierCall(ctx: Ctx, node: string, now: number): boolean {
  const recent = (ctx.routeTimes.get(node) ?? []).filter((t) => t > now - 60_000);
  if (recent.length >= (ctx.config.router?.max_per_minute ?? 20)) return false;
  recent.push(now);
  ctx.routeTimes.set(node, recent);
  return true;
}

async function handleCreateRun(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  // Known from here on, so a sender whose connection broke isn't told "nothing was started" while a model is still being chosen.
  const key = typeof body?.request_id === "string" ? `${auth.node.name} ${body.request_id}` : undefined;
  const work = createRunFor(auth.node.name, auth.node.scopes, body, ctx);
  if (!key) return work;
  const all = (ctx.sending.get(key) ?? new Set()).add(work);
  ctx.sending.set(key, all);
  try {
    return await work;
  } finally {
    all.delete(work);
    if (!all.size) ctx.sending.delete(key);
  }
}

/** What a run did is for nodes that may search (as GET /v1/runs/:id has it); one that may only send learns where its job is. */
function forSender(run: RunDetail, scopes: string): RunDetail {
  if (scopes.includes("search")) return run;
  return { ...run, activity: null, final_text: null, question: null, preflight: null, cwd: null, branch: null, error: null, notify_error: null, usage: null, session_id: null, session_native_id: null, denials: [], work: null, caution: null, approval: null, approvals: [] };
}

async function createRunFor(node: string, scopes: string, body: Record<string, unknown> | undefined, ctx: Ctx): Promise<Handled> {
  try {
    // The same request sent again, or (when asked to join) one that repeats a run still under way: no new run.
    const arrived = ctx.now();
    const already = (since?: number) =>
      runByRequestId(ctx.db, ctx.config, node, body?.request_id, ctx.now()) ??
      (body?.join_active === true ? repeatedRun(ctx.db, ctx.config, node, body, ctx.now(), since) : null);
    const there = already();
    if (there) return { response: jsonResponse(200, forSender(there, scopes)), node };
    // No model named: the model gate picks the tier first (it never fails the run).
    let gate: ModelGateDecision | undefined;
    if (needsModelGate(ctx.config, body)) {
      const b = body as Record<string, unknown>;
      const now = ctx.now();
      // Refuse a bad or unauthorized request before a paid call sees its prompt.
      checkNewRun(ctx.db, ctx.config, node, body, now);
      gate = await chooseTier(
        ctx.db,
        ctx.config,
        ctx.classifier,
        node,
        {
          prompt: typeof b.prompt === "string" ? b.prompt : "",
          profile: isRunProfile(b.profile) ? b.profile : undefined,
          target: typeof b.to === "string" ? b.to.trim() : undefined,
        },
        "dispatch",
        now,
        () => takeClassifierCall(ctx, node, now),
      );
    }
    // Choosing took a while: the same may have been sent again meanwhile, and even be done. Nothing else runs between here and the insert.
    const meanwhile = gate ? already(arrived) : null;
    if (meanwhile) return { response: jsonResponse(200, forSender(meanwhile, scopes)), node };
    const run = createRun(ctx.db, ctx.config, node, body, ctx.now(), undefined, gate, ctx.machineStatus);
    ctx.waiters.notify(`node:${run.target_node}`);
    return { response: jsonResponse(201, run), node };
  } catch (err) {
    return runErrorResponse(err, node);
  }
}

async function handleNotified(req: Request, ip: string, ctx: Ctx, id: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "claim");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  try {
    return { response: jsonResponse(200, finishNotify(ctx.db, auth.node.name, id, body, ctx.now())), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

async function handleReplyRun(req: Request, ip: string, ctx: Ctx, id: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  try {
    const run = replyRun(ctx.db, ctx.config, auth.node.name, id, body, ctx.now());
    ctx.waiters.notify(`node:${run.target_node}`);
    return { response: jsonResponse(201, run), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

/** Dropped runs waiting for a decision: in team mode, the caller's own. */
function droppedWaiting(ctx: Ctx, node: string): number {
  const viewer = viewerOf(ctx.config, node);
  return viewer ? listDropped(ctx.db, ctx.config, false, ctx.now()).filter((d) => runVisible(ctx.db, viewer, d.id)).length : countDropped(ctx.db);
}

function handleListDropped(req: Request, ip: string, ctx: Ctx, url: URL): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const viewer = viewerOf(ctx.config, auth.node.name);
  const dropped = listDropped(ctx.db, ctx.config, url.searchParams.get("all") === "1", ctx.now());
  return { response: jsonResponse(200, { dropped: viewer ? dropped.filter((d) => runVisible(ctx.db, viewer, d.id)) : dropped }), node: auth.node.name };
}

/** Relaunch or dismiss a dropped run (dropped.ts). */
async function handleDropped(req: Request, ip: string, ctx: Ctx, id: string, action: "relaunch" | "dismiss"): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  // The answer holds the job, which only a node that may search gets to read.
  if (!auth.node.scopes.includes("search")) return { response: jsonResponse(403, { error: "missing_scope", scope: "search" }), node: auth.node.name };
  const body = await readJson(req);
  try {
    if (action === "dismiss") return { response: jsonResponse(200, dismissDropped(ctx.db, ctx.config, auth.node.name, id, body, ctx.now())), node: auth.node.name };
    const run = relaunchDropped(ctx.db, ctx.config, auth.node.name, id, body, ctx.now());
    ctx.waiters.notify(`node:${run.target_node}`);
    return { response: jsonResponse(run.joined ? 200 : 201, run), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

function handleListRuns(req: Request, ip: string, ctx: Ctx, url: URL): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const runs = listRuns(
    ctx.db,
    {
      state: url.searchParams.get("state") ?? undefined,
      node: url.searchParams.get("node") ?? undefined,
      limit: Number(url.searchParams.get("limit") ?? "20") || 20,
      viewer: viewerOf(ctx.config, auth.node.name),
    },
    ctx.now(),
  );
  return { response: jsonResponse(200, { runs, dropped_waiting: droppedWaiting(ctx, auth.node.name) }), node: auth.node.name };
}

async function handleThreads(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  try {
    const threads = getThreads(ctx.db, body?.ids, ctx.now());
    const viewer = viewerOf(ctx.config, auth.node.name);
    // Someone else's run answers as one that doesn't exist.
    if (viewer) for (const id of Object.keys(threads)) if (!runVisible(ctx.db, viewer, id)) threads[id] = null;
    return { response: jsonResponse(200, { threads }), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

/** Reserve/release a thread's folder for `hub runs clean`: the node's own threads, with its claim scope. */
async function handleThreadUpdate(
  req: Request,
  ip: string,
  ctx: Ctx,
  fn: (db: Ctx["db"], node: string, body: unknown, now: number) => ThreadInfo,
): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "claim");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  try {
    return { response: jsonResponse(200, fn(ctx.db, auth.node.name, body, ctx.now())), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

/** How long a lookup may have been on its way here: longer than its sender waits for the answer (cli/send.ts). */
const LOOKUP_SLACK_MS = 45_000;

/** What came of a dispatch whose answer was lost: the run started with this request id, for its own sender. `sent_ago_ms`: when it was first sent. */
async function handleRunByRequest(req: Request, ip: string, ctx: Ctx, requestId: string, url: URL): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  const find = () => runByRequestId(ctx.db, ctx.config, auth.node.name, requestId, ctx.now());
  let run: RunDetail | null;
  try {
    run = find();
  } catch (err) {
    if (!(err instanceof RunError) || err.code !== "request_id_used") throw err;
    return { response: jsonResponse(404, { error: "request_not_found" }), node: auth.node.name };
  }
  const viewer = viewerOf(ctx.config, auth.node.name);
  // The machine may have been someone else's when it sent this.
  if (run && viewer && !runVisible(ctx.db, viewer, run.id)) return { response: jsonResponse(404, { error: "request_not_found" }), node: auth.node.name };
  // Not started yet, but on its way: the answer is what comes of it.
  const sending = () => ctx.sending.get(`${auth.node.name} ${requestId}`);
  const deadline = Date.now() + LONG_POLL_MAX_S * 1000;
  while (!run && sending() && Date.now() < deadline) {
    await Promise.race([...sending()!, Bun.sleep(deadline - Date.now())].map((p) => p.catch(() => undefined)));
    run = find();
  }
  if (!run && sending()) return { response: jsonResponse(409, { error: "request_pending", detail: "the server is still working on that request" }), node: auth.node.name };
  if (run) return { response: jsonResponse(200, forSender(run, auth.node.scopes)), node: auth.node.name };
  // Sent to the server before this one, which may have been a build that keeps no request ids: a run it started carries none.
  const ago = Number(url.searchParams.get("sent_ago_ms") ?? 0);
  if (Number.isFinite(ago) && ago > 0 && ctx.now() - ago - LOOKUP_SLACK_MS <= ctx.startedAt) {
    return { response: jsonResponse(409, { error: "request_unknown", detail: "it was sent before this server started" }), node: auth.node.name };
  }
  return { response: jsonResponse(404, { error: "request_not_found" }), node: auth.node.name };
}

function handleRunLog(req: Request, ip: string, ctx: Ctx, id: string, url: URL): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const raw = url.searchParams.get("tail");
  const tail = raw === null || raw === "" ? 30 : Number(raw);
  if (!Number.isInteger(tail) || tail < 1 || tail > SHOW_MAX_CONTEXT) {
    return { response: jsonResponse(400, { error: "invalid_request", detail: `tail must be 1-${SHOW_MAX_CONTEXT}` }), node: auth.node.name };
  }
  const log = getRunLog(ctx.db, id, tail, ctx.now());
  const viewer = viewerOf(ctx.config, auth.node.name);
  if (log?.session_id && viewer && sessionAccess(ctx.db, viewer, log.session_id) !== "full") log.events = [];
  if (!log) return { response: jsonResponse(404, { error: "run_not_found" }), node: auth.node.name };
  return { response: jsonResponse(200, log), node: auth.node.name };
}

async function handleGetRun(req: Request, ip: string, ctx: Ctx, id: string, url: URL): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  let run = getRun(ctx.db, ctx.config, id, ctx.now());
  if (!run) return { response: jsonResponse(404, { error: "run_not_found" }), node: auth.node.name };
  const deadline = Date.now() + waitSeconds(url) * 1000;
  // "?until=approval": a run that stopped at an approval ends the wait too, for a caller that will answer it.
  // Only on request, or a caller that loops until the run ends would spin while it waits.
  const untilApproval = url.searchParams.get("until") === "approval";
  // A question that is the owner's to answer doesn't end the wait: no caller can answer it, so the wait goes on until they do.
  const callerCanAnswer = (r: NonNullable<typeof run>) => r.awaiting_approval && r.approval?.for !== "owner";
  // The owner's channel sends an ordinary question to the owner when nobody has waited on its run for a while.
  // Tracked only while the channel is on: nothing else prunes the record.
  // Only the run's requester counts, and only with the scope an answer needs: nobody else could answer.
  const tracked = untilApproval && ownerSettings(ctx.config) !== undefined && run.requester === auth.node.name && auth.node.scopes.includes("dispatch");
  if (tracked) waiterArrived(id, ctx.now());
  try {
    while (!isRunTerminal(run) && !(untilApproval && callerCanAnswer(run)) && Date.now() < deadline) {
      await ctx.waiters.wait(`run:${id}`, Math.min(5000, deadline - Date.now()));
      run = getRun(ctx.db, ctx.config, id, ctx.now())!;
    }
  } finally {
    if (tracked) waiterLeft(id, ctx.now());
  }
  const dropped = run.error_kind === "expired" ? getDropped(ctx.db, ctx.config, id, ctx.now()) : null;
  return { response: jsonResponse(200, dropped ? { ...run, dropped } : run), node: auth.node.name };
}

async function handleApproveRun(req: Request, ip: string, ctx: Ctx, id: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  try {
    const run = approveRun(ctx.db, ctx.config, auth.node.name, id, body, ctx.now());
    ctx.waiters.notify(`run:${id}`);
    return { response: jsonResponse(200, run), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

function handleCancelRun(req: Request, ip: string, ctx: Ctx, id: string): Handled {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  try {
    const run = cancelRun(ctx.db, ctx.config, id, ctx.now(), auth.node.name);
    ctx.waiters.notify(`run:${id}`);
    return { response: jsonResponse(200, run), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

async function handleClaim(req: Request, ip: string, ctx: Ctx, url: URL): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "claim");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  const deadline = Date.now() + waitSeconds(url) * 1000;
  // A node at its run limit still answers raw fetches (?only=fetch).
  const fetchesOnly = url.searchParams.get("only") === "fetch";
  for (;;) {
    const fetch = claimFetch(ctx.db, node, ctx.now());
    if (fetch) return { response: jsonResponse(200, { job: null, fetch }), node };
    const notify = claimNotify(ctx.db, node, ctx.now(), ctx.config);
    if (notify) return { response: jsonResponse(200, { job: null, notify: { ...notify, title: cleanTitle(ctx.config, notify.title) } }), node };
    if (url.searchParams.get("skills") === "1") {
      const skill_operation = claimSkillOperation(ctx.db, ctx.config, node, ctx.now());
      if (skill_operation) return { response: jsonResponse(200, { job: null, skill_operation }), node };
    }
    // An agent that knows the research profile says so; an older one would give a research --path run a worktree.
    // Likewise base: an older one would leave out the --base of a --repo or read run, and work on other code.
    const knows = { research: url.searchParams.get("research") === "1", base: url.searchParams.get("base") === "1" };
    const job = fetchesOnly ? null : claimRun(ctx.db, ctx.config, node, ctx.now(), knows);
    if (job) {
      ctx.waiters.notify(`run:${job.id}`);
      return { response: jsonResponse(200, { job }), node };
    }
    const left = deadline - Date.now();
    if (left <= 0) return { response: jsonResponse(200, { job: null }), node };
    // Woken by a new run for this node; the cap also catches lapsed claims re-queued by time.
    await ctx.waiters.wait(`node:${node}`, Math.min(2000, left));
  }
}

async function handleCreateSkillOperation(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  try {
    const operation = createSkillOperation(ctx.db, ctx.config, auth.node.name, await readSkillOperationJson(req), ctx.now());
    ctx.waiters.notify(`node:${operation.node}`);
    return { response: jsonResponse(201, operation), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

function handleGetSkillOperation(req: Request, ip: string, ctx: Ctx, id: string): Handled {
  const auth = authenticate(ctx.db, req, ip);
  if (!auth.ok) return { response: auth.response };
  const scopes = auth.node.scopes.split(",").map((scope) => scope.trim());
  if (!scopes.includes("dispatch") && !scopes.includes("claim")) {
    return { response: jsonResponse(403, { error: "missing_scope", scope: "dispatch" }), node: auth.node.name };
  }
  try {
    const operation = getSkillOperation(ctx.db, auth.node.name, id);
    // Requester visibility needs dispatch; claim-only nodes may read their own destination jobs.
    if (!scopes.includes("dispatch") && operation.node !== auth.node.name) {
      return { response: jsonResponse(403, { error: "missing_scope", scope: "dispatch" }), node: auth.node.name };
    }
    return { response: jsonResponse(200, operation), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

async function handleFinishSkillOperation(req: Request, ip: string, ctx: Ctx, id: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "claim");
  if (!auth.ok) return { response: auth.response };
  try {
    const operation = finishSkillOperation(ctx.db, auth.node.name, id, await readSkillOperationJson(req), ctx.now());
    return { response: jsonResponse(200, operation), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

async function handleCreateFetch(req: Request, ip: string, ctx: Ctx, sessionId: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  try {
    const viewer = viewerOf(ctx.config, auth.node.name);
    if (viewer) {
      const access = sessionAccess(ctx.db, viewer, sessionId);
      if (access === "hidden") throw new RunError(404, "session_not_found", `no session ${sessionId}`);
      if (!mayReadOriginal(ctx.db, viewer, sessionId)) throw new RunError(403, "raw_is_the_owners", `the original transcript is only for its owner, while its machine is theirs${access === "full" ? `; hub show ${sessionId} gives the shared text` : ""}`);
    }
    const f = createFetch(ctx.db, auth.node.name, sessionId, ctx.now());
    ctx.waiters.notify(`node:${f.node}`);
    return { response: jsonResponse(201, f), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

async function handleGetFetch(req: Request, ip: string, ctx: Ctx, id: string, url: URL): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const viewer = viewerOf(ctx.config, auth.node.name);
  const deadline = Date.now() + waitSeconds(url) * 1000;
  for (;;) {
    let f = getFetch(ctx.db, id, ctx.now());
    // Only the owner's: one that someone else asked for before this rule is out of reach too.
    if (f && viewer && !mayReadOriginal(ctx.db, viewer, f.session_id)) f = null;
    if (!f) return { response: jsonResponse(404, { error: "fetch_not_found" }), node: auth.node.name };
    const left = deadline - Date.now();
    if (isFetchFinished(f) || left <= 0) return { response: jsonResponse(200, f), node: auth.node.name };
    await ctx.waiters.wait(`fetch:${id}`, Math.min(5000, left));
  }
}

async function handleFinishFetch(req: Request, ip: string, ctx: Ctx, id: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "claim");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  try {
    const f = finishFetch(ctx.db, ctx.config, auth.node.name, id, body, ctx.now());
    ctx.waiters.notify(`fetch:${id}`);
    return { response: jsonResponse(200, f), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

async function handleRunReport(
  req: Request,
  ip: string,
  ctx: Ctx,
  id: string,
  kind: "start" | "progress" | "finish",
): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "claim");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  const fn = kind === "start" ? startRun : kind === "progress" ? progressRun : finishRun;
  try {
    const run = fn(ctx.db, ctx.config, auth.node.name, id, body, ctx.now(), ctx.machineStatus);
    ctx.waiters.notify(`run:${id}`);
    // A run that hit its rate limit may have been re-queued on another node.
    if (run.rerouted_to) {
      const next = getRun(ctx.db, ctx.config, run.rerouted_to, ctx.now());
      if (next) ctx.waiters.notify(`node:${next.target_node}`);
    }
    return { response: jsonResponse(200, run), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

async function handleRoute(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  const body = await readJson(req);
  // Each decision is a paid API call.
  const now = ctx.now();
  if (!takeClassifierCall(ctx, node, now)) return { response: jsonResponse(429, { error: "rate_limited" }), node };
  try {
    const decision = await routeTask(ctx.db, ctx.config, ctx.classifier, node, body, now, ctx.machineStatus);
    // A dry run (`hub route`) also shows the model gate's pick, the second decision a real run makes.
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const tiered = decision.target !== null && Boolean(ctx.config.targets?.[decision.target]?.tiers);
    if (b.explain === true && typeof b.prompt === "string" && tiered) {
      decision.model_gate = await chooseTier(
        ctx.db,
        ctx.config,
        ctx.classifier,
        node,
        { prompt: b.prompt, profile: isRunProfile(b.profile) ? b.profile : undefined, target: decision.target ?? undefined },
        "explain",
        now,
        () => takeClassifierCall(ctx, node, now),
      );
    }
    if (ctx.config.team) decision.excluded = decision.excluded?.filter((x) => personOf(ctx.config, x.target.split(":")[0]!) === personOf(ctx.config, node));
    return { response: jsonResponse(200, decision), node };
  } catch (err) {
    return runErrorResponse(err, node);
  }
}

function handleGetQuota(req: Request, ip: string, ctx: Ctx): Handled {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  return { response: jsonResponse(200, listQuota(ctx.db, ctx.config, ctx.now())), node: auth.node.name };
}

async function handleSetQuota(req: Request, ip: string, ctx: Ctx, pool: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  try {
    setQuota(ctx.db, pool, body, auth.node.name, ctx.now());
    return { response: jsonResponse(200, poolStatus(ctx.db, ctx.config, pool, ctx.now())), node: auth.node.name };
  } catch (err) {
    return runErrorResponse(err, auth.node.name);
  }
}

function handleTargets(req: Request, ip: string, ctx: Ctx): Handled {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  return { response: jsonResponse(200, listTargets(ctx.db, ctx.config, auth.node.name, ctx.now(), ctx.machineStatus)), node: auth.node.name };
}

function handleConfig(req: Request, ip: string, ctx: Ctx): Handled {
  const auth = authenticate(ctx.db, req, ip);
  if (!auth.ok) return { response: auth.response };
  const node = nodeSlice(ctx.config, auth.node.name);
  return {
    response: jsonResponse(200, {
      config_version: ctx.configVersion,
      services: ctx.config.services,
      node: node ?? null,
      ingest: ctx.config.ingest ?? null,
      redact: ctx.config.redact ?? null,
    }),
    node: auth.node.name,
  };
}

function handleStatus(req: Request, ip: string, ctx: Ctx): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const now = ctx.now();
  const onlineAfterMs = ctx.config.auth.online_after_seconds * 1000;
  const viewer = viewerOf(ctx.config, auth.node.name);
  const mine = (node: string) => !viewer || personOf(ctx.config, node) === viewer.person;
  const rows = ctx.db.query("SELECT * FROM nodes ORDER BY name").all() as NodeRow[];
  const nodes = rows.filter((r) => mine(r.name)).map((r) => ({
    name: r.name,
    os: r.os,
    online: r.last_seen_at !== null && now - r.last_seen_at <= onlineAfterMs,
    last_seen_at: r.last_seen_at,
    agent_version: r.agent_version,
    revoked: r.revoked_at !== null,
  }));
  const sourceRows = ctx.db
    .query("SELECT node, harness, state, last_error, last_ingest_at, events_count FROM sources ORDER BY node, harness")
    .all() as SourceRow[];

  return {
    response: jsonResponse(200, {
      server_version: VERSION,
      now,
      nodes,
      sources: sourceRows.filter((r) => mine(r.node)),
      embed: ctx.embedStatus?.(),
      ask: Boolean(ctx.ask),
      router: ctx.classifier?.name ?? null,
      model_calls: ctx.modelCalls?.(),
      dropped_waiting: droppedWaiting(ctx, auth.node.name),
      health: summarizeHealth(listHealth(ctx.db, ctx.config).filter((t) => mine(t.node))),
    }),
    node: auth.node.name,
  };
}

/** POST /v1/health: a node reports its own check. */
async function handleHealthReport(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip);
  if (!auth.ok) return { response: auth.response };
  if (!ctx.config.nodes[auth.node.name]) return { response: jsonResponse(403, { error: "unknown_node" }), node: auth.node.name };
  const body = await readJson(req);
  const changed = recordHealth(ctx.db, ctx.config, auth.node.name, body, ctx.now(), ctx.build ?? BUILD);
  return { response: jsonResponse(200, { recorded: true, changed }), node: auth.node.name };
}

/** GET /v1/health[?target=node:harness]: latest state per target, the schedule, and optionally one target's history. */
function handleGetHealth(req: Request, ip: string, ctx: Ctx, url: URL): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const now = ctx.now();
  const s = healthSettings(ctx.config);
  const onlineAfterMs = ctx.config.auth.online_after_seconds * 1000;
  const seen = new Map(
    (ctx.db.query("SELECT name, last_seen_at FROM nodes WHERE revoked_at IS NULL").all() as { name: string; last_seen_at: number | null }[]).map((r) => [r.name, r.last_seen_at]),
  );
  const sched = new Map(healthSchedule(ctx.db).map((r) => [r.node, r]));
  const nodes = Object.keys(ctx.config.nodes)
    .sort()
    .map((node) => {
      const last = seen.get(node) ?? null;
      return {
        node,
        online: last !== null && now - last <= onlineAfterMs,
        last_check_at: sched.get(node)?.last_check_at ?? null,
        requested_at: sched.get(node)?.requested_at ?? null,
      };
    });
  const target = url.searchParams.get("target");
  return {
    response: jsonResponse(200, {
      now,
      enabled: s.enabled,
      interval_hours: s.intervalMs / 3_600_000,
      targets: listHealth(ctx.db, ctx.config),
      nodes,
      ...(target ? { history: healthHistory(ctx.db, target) } : {}),
    }),
    node: auth.node.name,
  };
}

/** POST /v1/health/run {node?}: check now (on each node's next heartbeat). */
async function handleHealthRun(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "dispatch");
  if (!auth.ok) return { response: auth.response };
  const body = await readJson(req);
  const node = typeof body?.node === "string" && body.node.trim() ? body.node.trim() : undefined;
  if (node && !ctx.config.nodes[node]) return { response: jsonResponse(404, { error: "unknown_node", detail: `no node "${node}" in hub.yaml` }), node: auth.node.name };
  const requested = requestHealthCheck(ctx.db, ctx.config, node, ctx.now());
  return { response: jsonResponse(202, { requested }), node: auth.node.name };
}

async function handleIngest(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "ingest");
  if (!auth.ok) return { response: auth.response };

  const tooLarge = { response: jsonResponse(413, { error: "payload_too_large" }), node: auth.node.name };
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > SERVER_INGEST_MAX_DECOMPRESSED_BYTES) return tooLarge;
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.byteLength > SERVER_INGEST_MAX_DECOMPRESSED_BYTES) return tooLarge;
  let decompressed: Uint8Array;
  if (req.headers.get("content-encoding") === "gzip") {
    try {
      // Capped while inflating, so a small gzip bomb can't balloon server memory.
      decompressed = gunzipSync(raw, { maxOutputLength: SERVER_INGEST_MAX_DECOMPRESSED_BYTES });
    } catch (err) {
      if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return tooLarge;
      return { response: jsonResponse(400, { error: "invalid_gzip" }), node: auth.node.name };
    }
  } else {
    decompressed = raw;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(decompressed).toString("utf8"));
  } catch {
    return { response: jsonResponse(400, { error: "invalid_json" }), node: auth.node.name };
  }

  const validated = validateIngestBody(parsed);
  if (!validated.ok) {
    return { response: jsonResponse(400, { error: validated.error }), node: auth.node.name };
  }

  const rejectStorage = ({ status, error, message }: IngestStorageProblem): Handled => {
    ctx.machineStatus.recordIngest(error);
    const response = jsonResponse(status, { error, message });
    response.headers.set("retry-after", String(INGEST_STORAGE_RETRY_SECONDS));
    return { response, node: auth.node.name };
  };
  const storage = ctx.checkIngestStorage?.();
  if (storage) return rejectStorage(storage);

  scrubBatch(validated.batch, ctx.config.redact?.extra_patterns);
  let result: ReturnType<typeof ingestBatch>;
  try {
    result = ingestBatch(ctx.db, auth.node.name, validated.batch, ctx.now());
  } catch (err) {
    if ((err as { code?: string }).code !== "SQLITE_FULL") throw err;
    ctx.onIngest?.(SQLITE_FULL, ctx.now());
    return rejectStorage(SQLITE_FULL);
  }
  ctx.machineStatus.recordIngest("accepted");
  ctx.onIngest?.(undefined, ctx.now());
  const quota = (parsed as { quota?: unknown }).quota;
  if (quota !== undefined) {
    // Usage readings ride along with the batch; a bad one must never cost the batch.
    try {
      observeQuota(ctx.db, ctx.config, auth.node.name, validated.batch.harness, quota, ctx.now());
    } catch (err) {
      console.error(`ingest: quota reading from ${auth.node.name}/${validated.batch.harness} ignored: ${(err as Error).message}`);
    }
  }
  if (validated.rejected > 0) {
    console.error(`ingest: dropped ${validated.rejected} malformed record(s) from ${auth.node.name}/${validated.batch.harness}`);
  }
  return {
    response: jsonResponse(200, { ...result, rejected: validated.rejected }),
    node: auth.node.name,
  };
}

async function handleSearch(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;

  const body = await readJson(req);
  const capture = queryCapture(ctx, node, "search", req, body);
  if (typeof body?.q !== "string") {
    return queryResponse(node, capture, 400, { error: "missing_q" }, "invalid_request");
  }
  const viewer = viewerOf(ctx.config, node);
  // In team mode each word is counted over what the asker may read, so a page of text would hold everyone else up.
  if (viewer && body.q.length > ASK_MAX_QUESTION_CHARS) return queryResponse(node, capture, 400, { error: "q_too_long" }, "invalid_request");
  const minScore = body.min_score ?? undefined;
  if (minScore !== undefined && !(typeof minScore === "number" && minScore >= 0 && minScore <= 1)) {
    return queryResponse(node, capture, 400, { error: "invalid_min_score" }, "invalid_request");
  }
  const searchReq = {
    q: body.q,
    machine: typeof body.machine === "string" ? body.machine : undefined,
    harness: typeof body.harness === "string" ? (body.harness as never) : undefined,
    since: typeof body.since === "string" ? body.since : undefined,
    repo: typeof body.repo === "string" ? body.repo : undefined,
    kind: typeof body.kind === "string" ? (body.kind as never) : undefined,
    limit:
      typeof body.limit === "number" && body.limit > 0
        ? Math.min(Math.floor(body.limit), SEARCH_MAX_SESSION_LIMIT)
        : undefined,
    min_score: minScore,
    viewer,
  };
  // `hub review` gathers with log: false, so its own search doesn't count as the week's use.
  const log = body.log !== false;
  const started = performance.now();
  let result: SearchResponse;
  try {
    result = ctx.retrieve ? await ctx.retrieve(searchReq) : search(ctx.db, searchReq, ctx.now());
  } catch (err) {
    if (log) recordUsage(ctx, { node, kind: "search", query: searchReq.q, results: null, ms: performance.now() - started, status: 500, outcome: "error" });
    capture?.(500, "error", null);
    throw err;
  }
  if (searchReq.viewer) {
    const readable = stillReadable(ctx.db, searchReq.viewer, result.results.map((r) => r.session_id));
    result.results = result.results.filter((r) => readable.has(r.session_id));
    logReads(ctx.db, searchReq.viewer, "search", result.results.map((r) => r.session_id), ctx.now());
  }
  if (log) recordUsage(ctx, { node, kind: "search", query: searchReq.q, results: result.results.length, ms: performance.now() - started, status: 200 });
  return queryResponse(node, capture, 200, result, "ok", result.results.length, searchReq);
}

const PRIVATE_QUERY_FIELDS = {
  ask: new Set(["q", "machine", "harness", "since", "repo", "log", "scope"]),
  search: new Set(["q", "machine", "harness", "since", "repo", "kind", "limit", "min_score", "log", "scope"]),
};
type CaptureQuery = (status: number, outcome: string, resultCount: number | null, payload?: QueryRecordInput["payload"]) => void;

function queryCapture(ctx: Ctx, node: string, kind: QueryRecordInput["kind"], req: Request, body?: Record<string, unknown>): CaptureQuery | undefined {
  const history = ctx.queryLog;
  const config = ctx.config.query_log;
  if (ctx.config.team || !history || config?.enabled !== true || !config.callers || !Object.hasOwn(config.callers, node) || body?.log === false) return undefined;
  // New audience/scope selectors must explicitly qualify for the private pilot.
  if (new URL(req.url).search || (body?.scope !== undefined && body.scope !== "mine" && body.scope !== "private") ||
      Object.keys(body ?? {}).some((key) => !PRIVATE_QUERY_FIELDS[kind].has(key))) return undefined;
  const capturePayload = config.callers[node]?.capture_payload === true;
  const startedAt = ctx.now();
  const started = performance.now();
  return (status, outcome, resultCount, payload) => {
    try {
      history.enqueue({ node, kind, status, outcome, result_count: resultCount, started_at: startedAt,
        completed_at: ctx.now(), ms: performance.now() - started, config_version: ctx.configVersion,
        ...(capturePayload && payload ? { payload } : {}),
      });
    } catch { console.error("query evaluation: enqueue failed"); }
  };
}

function queryResponse(node: string, capture: CaptureQuery | undefined, status: number, body: unknown, outcome: string,
  resultCount: number | null = null, request?: SearchRequest | AskRequest): Handled {
  if (!capture) return { response: jsonResponse(status, body), node };
  const response = JSON.stringify(body);
  capture(status, outcome, resultCount, request ? { request, response } : undefined);
  return { response: new Response(response, { status, headers: { "content-type": "application/json" } }), node };
}

async function handleQueryHistory(req: Request, ip: string, ctx: Ctx, url: URL, id?: string): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  const config = ctx.config.query_log;
  const reply = (status: number, body: unknown): Handled => ({ response: jsonResponse(status, body), node });
  if (config?.enabled !== true || !config.callers || !Object.keys(config.callers).length) {
    return reply(503, { error: "query_history_disabled" });
  }
  if (!Object.hasOwn(config.callers, node)) return reply(403, { error: "query_history_not_allowed" });
  if (!ctx.queryLog) return reply(503, { error: "query_history_unavailable" });

  const limit = Number(url.searchParams.get("limit") ?? 50);
  const before = url.searchParams.get("before") ?? undefined;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (before !== undefined && !QUERY_ID_PATTERN.test(before)) ||
      (id !== undefined && !QUERY_ID_PATTERN.test(id))) return reply(400, { error: "invalid_pagination" });
  try {
    const result = id ? await ctx.queryLog.detail(node, id) : await ctx.queryLog.list(node, limit, before);
    // A read queued behind storage must still be authorized when it completes.
    const current = authenticate(ctx.db, req, ip, "search");
    if (!current.ok) return { response: current.response };
    if (current.node.name !== node) return reply(403, { error: "query_history_not_allowed" });
    return result === null ? reply(404, { error: "not_found" }) : reply(200, result);
  } catch {
    return reply(503, { error: "query_history_unavailable" });
  }
}

/** Logs a search or ask for `hub report`; a logging failure never costs the answer. */
function recordUsage(ctx: Ctx, entry: Parameters<typeof logUsage>[1]): void {
  try {
    logUsage(ctx.db, entry, ctx.now(), ctx.config.redact?.extra_patterns ?? []);
  } catch (err) {
    console.error(`usage log: ${(err as Error).message}`);
  }
}

const ASK_MAX_QUESTION_CHARS = 2000;

async function handleAsk(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;

  const body = await readJson(req);
  const capture = queryCapture(ctx, node, "ask", req, body);
  const log = body?.log !== false;
  const q = typeof body?.q === "string" ? body.q.trim() : "";
  if (!q || q.length > ASK_MAX_QUESTION_CHARS) {
    return queryResponse(node, capture, 400, { error: "invalid_q" }, "invalid_request");
  }
  if (!ctx.ask) {
    if (log) recordUsage(ctx, { node, kind: "ask", query: q, results: null, ms: 0, status: 503, outcome: "ask_not_configured" });
    return queryResponse(node, capture, 503, { error: "ask_not_configured" }, "ask_not_configured");
  }

  const now = ctx.now();
  const recent = (ctx.askTimes.get(node) ?? []).filter((t) => t > now - 60_000);
  if (recent.length >= (ctx.askMaxPerMinute ?? 10)) {
    if (log) recordUsage(ctx, { node, kind: "ask", query: q, results: null, ms: 0, status: 429, outcome: "rate_limited" });
    return queryResponse(node, capture, 429, { error: "rate_limited" }, "rate_limited");
  }
  recent.push(now);
  ctx.askTimes.set(node, recent);

  const askReq: ScopedAsk = {
    q,
    machine: typeof body?.machine === "string" ? body.machine : undefined,
    harness: typeof body?.harness === "string" ? (body.harness as AskRequest["harness"]) : undefined,
    since: typeof body?.since === "string" ? body.since : undefined,
    repo: typeof body?.repo === "string" ? body.repo : undefined,
    viewer: viewerOf(ctx.config, node),
  };
  const started = performance.now();
  try {
    const { calls: _, ...answer } = await ctx.ask(askReq);
    if (askReq.viewer) {
      const { seen } = askReq.viewer;
      if (stillReadable(ctx.db, askReq.viewer, seen).size < seen.size) {
        if (log) recordUsage(ctx, { node, kind: "ask", query: q, results: null, ms: performance.now() - started, status: 409, outcome: "sharing_changed" });
        return queryResponse(node, capture, 409, { error: "sharing_changed", detail: "a session this answer used is no longer shared with you: ask again" }, "sharing_changed");
      }
      logReads(ctx.db, askReq.viewer, "ask", seen, ctx.now());
    }
    const evidence = answer.citations.length || (answer.hits?.length ?? 0);
    if (log) recordUsage(ctx, { node, kind: "ask", query: q, results: evidence, ms: performance.now() - started, status: 200, outcome: answer.status });
    return queryResponse(node, capture, 200, answer, answer.status, evidence, askReq);
  } catch (err) {
    if (err instanceof LlmError) {
      console.error(`hub ask: ${err.message}`);
      if (log) recordUsage(ctx, { node, kind: "ask", query: q, results: null, ms: performance.now() - started, status: 502, outcome: "llm_failed" });
      return queryResponse(node, capture, 502, { error: "llm_failed", detail: err.message }, "llm_failed");
    }
    if (log) recordUsage(ctx, { node, kind: "ask", query: q, results: null, ms: performance.now() - started, status: 500, outcome: "error" });
    capture?.(500, "error", null);
    throw err;
  }
}

const NOTE_MAX_CHARS = 2000;

/** `hub note`: something about the hub worth fixing, recorded as it happens (read by `hub report`). */
async function handleAddNote(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  const body = await readJson(req);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text || text.length > NOTE_MAX_CHARS) {
    return { response: jsonResponse(400, { error: "invalid_request", detail: `text must be 1-${NOTE_MAX_CHARS} characters` }), node };
  }
  let runId: string | null = null;
  if (body?.run_id !== undefined && body.run_id !== null) {
    if (typeof body.run_id !== "string" || !/^r[a-z0-9]{6}$/.test(body.run_id)) {
      return { response: jsonResponse(400, { error: "invalid_request", detail: "run_id must look like r1a2b3c" }), node };
    }
    if (!ctx.db.query("SELECT 1 FROM runs WHERE id = ?").get(body.run_id)) {
      return { response: jsonResponse(404, { error: "run_not_found", detail: `no run ${body.run_id}` }), node };
    }
    runId = body.run_id;
  }
  const note = addNote(ctx.db, node, redactText(text, ctx.config.redact?.extra_patterns ?? []), runId, ctx.now());
  return { response: jsonResponse(200, note), node };
}

/** The window a report or notes listing covers: `since` ("7d" or a date; default 7 days) up to now. */
function reportWindow(url: URL, now: number): { since: number; until: number } | undefined {
  const raw = url.searchParams.get("since") ?? "7d";
  const since = parseSince(raw, now);
  return since === undefined ? undefined : { since, until: now + 1 };
}

function handleListNotes(req: Request, ip: string, ctx: Ctx, url: URL): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const window = reportWindow(url, ctx.now());
  if (!window) return { response: jsonResponse(400, { error: "invalid_since" }), node: auth.node.name };
  return { response: jsonResponse(200, { notes: listNotes(ctx.db, window.since, window.until) }), node: auth.node.name };
}

function handleReport(req: Request, ip: string, ctx: Ctx, url: URL): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const now = ctx.now();
  const window = reportWindow(url, now);
  if (!window) return { response: jsonResponse(400, { error: "invalid_since" }), node: auth.node.name };
  const includeTests = url.searchParams.get("include_tests") === "1";
  // Age out questions nobody answered, so the report's open count is current.
  expireQuestions(ctx.db, ctx.config, now);
  return { response: jsonResponse(200, buildReport(ctx.db, { ...window, includeTests, now })), node: auth.node.name };
}

/** GET /v1/unfinished: work that stopped before it was done (unfinished.ts). Only a list. */
async function handleUnfinished(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  await refreshPullRequests(ctx.db, ctx.config, (name) => loadSecrets(ctx.config.secrets?.env_files ?? []).get(name), ctx.now(), ctx.githubFetch);
  return { response: jsonResponse(200, listUnfinished(ctx.db, ctx.config, ctx.now())), node: auth.node.name };
}

/** /v1/work/folders: which of its run folders a node should look at for uncommitted edits (GET), and what it found (POST). */
async function handleWorkFolders(req: Request, ip: string, ctx: Ctx): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "claim");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  if (req.method === "GET") return { response: jsonResponse(200, { folders: foldersToCheck(ctx.db, node) }), node };
  try {
    return { response: jsonResponse(200, { taken: reportFolders(ctx.db, node, await readJson(req), ctx.now()) }), node };
  } catch (err) {
    return runErrorResponse(err, node);
  }
}

async function handleWorkRead(
  req: Request,
  ip: string,
  ctx: Ctx,
  url: URL,
): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  try {
    const body =
      req.method === "POST"
        ? pollWorkStatus(ctx.db, ctx.config, await readJson(req), ctx.now())
        : listSessionInventory(
            ctx.db,
            ctx.config,
            {
              node: url.searchParams.get("node") ?? undefined,
              harness: url.searchParams.get("harness") ?? undefined,
              limit: url.searchParams.has("limit")
                ? Number(url.searchParams.get("limit"))
                : undefined,
              cursor: url.searchParams.get("cursor") ?? undefined,
              order: url.searchParams.get("order") ?? undefined,
            },
            ctx.now(),
          );
    return { response: jsonResponse(200, body), node: auth.node.name };
  } catch (err) {
    if (err instanceof WorkError)
      return {
        response: jsonResponse(400, { error: err.code }),
        node: auth.node.name,
      };
    throw err;
  }
}

function handleSessionShow(req: Request, ip: string, ctx: Ctx, sessionId: string, url: URL): Handled {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };

  const aroundParam = url.searchParams.get("around");
  const contextParam = url.searchParams.get("context");
  const around = aroundParam !== null && aroundParam !== "" ? Number(aroundParam) : undefined;
  const context = contextParam !== null && contextParam !== "" ? Number(contextParam) : undefined;
  if (around !== undefined && !Number.isFinite(around)) {
    return { response: jsonResponse(400, { error: "invalid_around" }), node: auth.node.name };
  }
  if (context !== undefined && (!Number.isFinite(context) || context < 0)) {
    return { response: jsonResponse(400, { error: "invalid_context" }), node: auth.node.name };
  }

  let decodedId: string;
  try {
    decodedId = decodeURIComponent(sessionId);
  } catch {
    return { response: jsonResponse(400, { error: "invalid_session_id" }), node: auth.node.name };
  }
  const cappedContext = context === undefined ? undefined : Math.min(context, SHOW_MAX_CONTEXT);
  const viewer = viewerOf(ctx.config, auth.node.name);
  const access = viewer ? sessionAccess(ctx.db, viewer, decodedId) : "full";
  // Hidden answers as if it didn't exist.
  let result = access === "hidden" ? undefined : getSessionShow(ctx.db, decodedId, { around, context: cappedContext });
  if (result && access === "summary") result = summaryOnly(result);
  else if (result && viewer) logReads(ctx.db, viewer, "show", [decodedId], ctx.now());
  if (!result) return { response: jsonResponse(404, { error: "not_found" }), node: auth.node.name };
  return { response: jsonResponse(200, result), node: auth.node.name };
}

async function handleDist(artifact: string, ctx: Ctx): Promise<Handled> {
  if (!DIST_WHITELIST.test(artifact)) {
    return { response: jsonResponse(404, { error: "not_found" }) };
  }
  const file = Bun.file(join(ctx.distDir, artifact));
  if (!(await file.exists())) {
    return { response: jsonResponse(404, { error: "not_found" }) };
  }
  return { response: new Response(file) };
}

/** The read-only status key (auth.status_view_key_sha256): GET machine status from any tailnet device, nothing else. */
function isStatusViewKey(req: Request, ctx: Ctx): boolean {
  const want = ctx.config.auth.status_view_key_sha256;
  const m = /^Bearer\s+(.+)$/.exec(req.headers.get("authorization") ?? "");
  if (!want || !m) return false;
  const got = Buffer.from(sha256hex(m[1]!), "hex");
  const exp = Buffer.from(want, "hex");
  return got.length === exp.length && timingSafeEqual(got, exp);
}

async function handleMachineStatus(req: Request, ip: string, ctx: Ctx, stream: boolean): Promise<Handled> {
  if (req.method === "GET" && isStatusViewKey(req, ctx)) {
    return { response: stream ? ctx.machineStatus.stream(req.signal) : jsonResponse(200, ctx.machineStatus.view()), node: "status-viewer" };
  }
  const auth = authenticate(ctx.db, req, ip, req.method === "POST" ? "ingest" : undefined);
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  if (req.method === "GET") {
    if (!ctx.config.auth.status_read_nodes?.includes(node)) return {response: jsonResponse(403, {error: "status_read_denied"}), node};
    const stillAuthorized = () => authenticate(ctx.db, req, ip).ok;
    return { response: stream ? ctx.machineStatus.stream(req.signal, stillAuthorized) : jsonResponse(200, ctx.machineStatus.view()), node };
  }
  if (req.method !== "POST" || stream) return { response: jsonResponse(405, { error: "method_not_allowed" }), node };
  if (Number(req.headers.get("content-length") ?? "0") > MACHINE_STATUS_MAX_BYTES) {
    return { response: jsonResponse(413, { error: "payload_too_large" }), node };
  }
  const reader = req.body?.getReader();
  const bytes = new Uint8Array(MACHINE_STATUS_MAX_BYTES);
  let size = 0;
  while (reader) {
    const {done, value} = await reader.read();
    if (done) break;
    if (size + value.byteLength > bytes.length) {
      await reader.cancel();
      return { response: jsonResponse(413, { error: "payload_too_large" }), node };
    }
    bytes.set(value, size);
    size += value.byteLength;
  }
  const text = new TextDecoder().decode(bytes.subarray(0, size));
  let snap;
  try {
    snap = cleanSnapshot(JSON.parse(text));
  } catch {
    snap = null;
  }
  if (!snap || snap.os !== auth.node.os) return { response: jsonResponse(400, { error: "invalid_body" }), node };
  ctx.machineStatus.put(node, snap, auth.node.token_hash);
  return { response: new Response(null, { status: 204 }), node };
}

function handleHealthz(): Handled {
  return { response: jsonResponse(200, { ok: true, version: VERSION }) };
}

/** /v1/team/files/…: files between people (team-files.ts). The yes is checked here, so those rules never learn how it was given. */
async function handleTeamFiles(req: Request, url: URL, ctx: Ctx, v: Viewer): Promise<Response> {
  const files = ctx.teamFiles;
  const [, id, action] = TEAM_FILE_ROUTE.exec(url.pathname) ?? [];
  // Without a way to ask people nothing moves on, not even what was agreed to before. Looking and saying no still work.
  if (!ctx.config.team?.approvals && action !== "close" && !(req.method === "GET" && !action)) throw new RunError(403, "approvals_off", "files between people are off here: hub.yaml names no way to ask a person (team.approvals)");
  if (req.method === "PUT" && id && action === "content") return jsonResponse(200, await files.upload(v, id, req));
  if (req.method === "GET") {
    if (!id) return jsonResponse(200, files.list(v, { all: url.searchParams.get("all") === "1", before: Number(url.searchParams.get("before") ?? 0) || undefined, id: url.searchParams.get("id") ?? undefined }));
    return action === "content" ? files.content(v, id) : jsonResponse(200, files.get(v, id));
  }
  const read = await readJson(req);
  const body = (read && typeof read === "object" ? read : {}) as Record<string, unknown>;
  if (url.pathname === "/v1/team/files/ask") return jsonResponse(201, files.ask(v, body));
  if (url.pathname === "/v1/team/files/offer") return jsonResponse(201, files.offer(v, body));
  if (action === "close") return jsonResponse(200, files.close(v, id!));
  if (action === "received") return jsonResponse(200, files.received(v, id!, body.sha256));
  // approve, accept
  files.get(v, id!); // no PIN is asked for something that isn't there
  const wrong = await checkPin(ctx.db, v.person, body.pin, ctx.now());
  return jsonResponse(200, { ...(action === "approve" ? files.approve(v, id!, body, "pin") : files.accept(v, id!, body.sha256, "pin")), wrong_pins_before: wrong });
}

/** /v1/team/…: what people see and change about sharing (team.ts). Every answer is about the caller's own person. */
async function handleTeam(req: Request, ip: string, ctx: Ctx, url: URL): Promise<Handled> {
  const auth = authenticate(ctx.db, req, ip, "search");
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  const limit = Number(url.searchParams.get("limit") ?? 0) || undefined;
  try {
    const viewer = viewerOf(ctx.config, node);
    if (!viewer) return { response: jsonResponse(404, { error: "team_mode_off", detail: "hub.yaml has no team: block, so every machine sees everything" }), node };
    if (url.pathname === "/v1/team/files" || url.pathname.startsWith("/v1/team/files/")) return { response: await handleTeamFiles(req, url, ctx, viewer), node };
    const body = req.method === "POST" ? await readJson(req) : undefined;
    const answers: Record<string, () => unknown> = {
      "GET /v1/team": () => teamInfo(ctx.db, ctx.config, viewer),
      "GET /v1/team/sessions": () => ({
        now: ctx.now(),
        sessions: teamSessions(ctx.db, viewer, { person: url.searchParams.get("person") ?? undefined, project: url.searchParams.get("project") ?? undefined, limit }),
      }),
      "GET /v1/team/reads": () => readsOf(ctx.db, viewer, { limit, before: Number(url.searchParams.get("before") ?? 0) || undefined }),
      "POST /v1/team/share": () => shareProject(ctx.db, ctx.config, viewer, body, ctx.now()),
      "POST /v1/team/unshare": () => unshareProject(ctx.db, viewer, body),
      "POST /v1/team/hide": () => hideSession(ctx.db, viewer, body, ctx.now()),
      "POST /v1/team/pin": () => setPin(ctx.db, ctx.config, viewer, body, ctx.now()),
    };
    const answer = answers[`${req.method} ${url.pathname}`];
    return { response: answer ? jsonResponse(200, await answer()) : jsonResponse(404, { error: "not_found" }), node };
  } catch (err) {
    return runErrorResponse(err, node);
  }
}

const RUN_BY_ID = /^\/v1\/runs\/(r[a-z0-9]{6})(?:\/(?:log|cancel|reply|relaunch|dismiss|approve))?$/;

/**
 * Team mode's gate, before any handler: undefined lets the request through. Routes that aren't person-aware, or
 * that nobody classified, are refused; so is a machine that is nobody's; and someone else's run doesn't exist.
 */
function teamGate(req: Request, url: URL, ip: string, ctx: Ctx): Handled | undefined {
  if (!ctx.config.team) return undefined;
  const policy = routePolicy(req.method, url.pathname);
  // The operator's own status key isn't a machine's token, and shows no sessions.
  if (policy === "open" || (req.method === "GET" && url.pathname.startsWith("/v1/machine-status") && isStatusViewKey(req, ctx))) return undefined;
  const auth = authenticate(ctx.db, req, ip);
  if (!auth.ok) return { response: auth.response };
  const node = auth.node.name;
  if (policy === "refused") return { response: jsonResponse(403, { error: "not_in_team_mode", detail: "this part of hub doesn't tell people apart yet, so it is off in team mode" }), node };
  if (policy === "machine") return undefined;
  try {
    const viewer = viewerOf(ctx.config, node)!;
    const run = RUN_BY_ID.exec(url.pathname);
    if (run && !runVisible(ctx.db, viewer, run[1]!)) return { response: jsonResponse(404, { error: "run_not_found" }), node };
  } catch (err) {
    return runErrorResponse(err, node);
  }
}

async function route(req: Request, url: URL, ip: string, ctx: Ctx): Promise<Handled> {
  const { pathname } = url;
  const refused = teamGate(req, url, ip, ctx);
  if (refused) return refused;
  if (pathname === "/v1/team" || pathname.startsWith("/v1/team/")) return handleTeam(req, ip, ctx, url);
  if (pathname === "/v1/files" && (req.method === "GET" || req.method === "POST")) {
    return ctx.fileInbox.handle(req, ip);
  }
  if (pathname === "/v1/files/outbox" && req.method === "GET") {
    return ctx.fileInbox.handle(req, ip, undefined, "outbox");
  }
  const fileRoute = /^\/v1\/files\/(f[0-9a-f]{32})(?:\/(content|receipt|status))?$/.exec(pathname);
  if (fileRoute && req.method === "DELETE" && !fileRoute[2]) {
    return ctx.fileInbox.handle(req, ip, fileRoute[1], "cancel");
  }
  if (fileRoute && req.method === (fileRoute[2] === "receipt" ? "POST" : "GET")) {
    return ctx.fileInbox.handle(req, ip, fileRoute[1], fileRoute[2]);
  }
  if (pathname === "/v1/files/library" && (req.method === "GET" || req.method === "POST")) {
    return ctx.fileLibrary.handle(req, ip);
  }
  const libraryRoute = /^\/v1\/files\/library\/(l[0-9a-f]{32})(\/content)?$/.exec(pathname);
  if (libraryRoute && (req.method === "GET" || (req.method === "DELETE" && !libraryRoute[2]))) {
    return ctx.fileLibrary.handle(req, ip, libraryRoute[1], !!libraryRoute[2]);
  }
  if (req.method === "GET" && pathname === "/v1/services") {
    const auth = authenticate(ctx.db, req, ip, "dispatch");
    if (!auth.ok) return {response: auth.response};
    return {response: jsonResponse(200, {services: Object.keys(ctx.config.service_targets ?? {}).map(target => ({target,kind:"service"}))})};
  }
  const serviceRoute = /^\/v1\/services\/([a-z][a-z0-9-]*:[a-z][a-z0-9-]*)\/requests(?:\/(s[0-9a-f-]{36})(?:\/(claim|response|delivered))?)?$/.exec(pathname);
  if (serviceRoute) return handleServiceRequest(req, ip, ctx, serviceRoute[1]!, serviceRoute[2], serviceRoute[3]);
  if (req.method === "POST" && pathname === "/v1/enroll") return handleEnroll(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/heartbeat") return handleHeartbeat(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/ingest") return handleIngest(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/search") return handleSearch(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/ask") return handleAsk(req, ip, ctx);
  if (req.method === "GET" && (pathname === "/v1/query-results" || pathname.startsWith("/v1/query-results/"))) {
    const id = pathname === "/v1/query-results" ? undefined : pathname.slice("/v1/query-results/".length);
    const handled = await handleQueryHistory(req, ip, ctx, url, id);
    handled.response.headers.set("cache-control", "private, no-store");
    return handled;
  }
  if (req.method === "POST" && pathname === "/v1/skill-ops") return handleCreateSkillOperation(req, ip, ctx);
  const skillOperationRoute = /^\/v1\/skill-ops\/([A-Za-z0-9][A-Za-z0-9._-]{7,99})(\/finish)?$/.exec(pathname);
  if (skillOperationRoute) {
    if (req.method === "GET" && !skillOperationRoute[2]) return handleGetSkillOperation(req, ip, ctx, skillOperationRoute[1]!);
    if (req.method === "POST" && skillOperationRoute[2]) return handleFinishSkillOperation(req, ip, ctx, skillOperationRoute[1]!);
  }
  if (req.method === "POST" && pathname === "/v1/runs") return handleCreateRun(req, ip, ctx);
  if (req.method === "GET" && pathname === "/v1/runs") return handleListRuns(req, ip, ctx, url);
  if (req.method === "GET" && pathname === "/v1/runs/dropped") return handleListDropped(req, ip, ctx, url);
  if (req.method === "POST" && pathname === "/v1/runs/threads") return handleThreads(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/runs/threads/reserve") return handleThreadUpdate(req, ip, ctx, reserveThread);
  if (req.method === "POST" && pathname === "/v1/runs/threads/close") return handleThreadUpdate(req, ip, ctx, closeThread);
  if (req.method === "POST" && pathname === "/v1/runs/threads/release") return handleThreadUpdate(req, ip, ctx, releaseThread);
  if (req.method === "GET" && pathname === "/v1/jobs/claim") return handleClaim(req, ip, ctx, url);
  if (req.method === "GET" && pathname === "/v1/quota") return handleGetQuota(req, ip, ctx);
  if (req.method === "GET" && pathname === "/v1/targets") return handleTargets(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/route") return handleRoute(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/notes") return handleAddNote(req, ip, ctx);
  if (req.method === "GET" && pathname === "/v1/notes") return handleListNotes(req, ip, ctx, url);
  if (req.method === "GET" && pathname === "/v1/unfinished") return handleUnfinished(req, ip, ctx);
  if ((req.method === "GET" || req.method === "POST") && pathname === "/v1/work/folders") return handleWorkFolders(req, ip, ctx);
  if (req.method === "GET" && pathname === "/v1/report") return handleReport(req, ip, ctx, url);
  const quotaRoute = /^\/v1\/quota\/([a-z0-9][a-z0-9._:-]{0,63})$/.exec(pathname);
  if (req.method === "POST" && quotaRoute) return handleSetQuota(req, ip, ctx, quotaRoute[1]!);
  const requestRoute = /^\/v1\/runs\/by-request\/([A-Za-z0-9-]{8,64})$/.exec(pathname);
  if (req.method === "GET" && requestRoute) return handleRunByRequest(req, ip, ctx, requestRoute[1]!, url);
  const runRoute = /^\/v1\/runs\/(r[a-z0-9]{6})(?:\/(cancel|reply|relaunch|dismiss|approve|notified|start|progress|finish|log))?$/.exec(pathname);
  if (runRoute) {
    const [, id, action] = runRoute as unknown as [string, string, string | undefined];
    if (req.method === "GET" && !action) return handleGetRun(req, ip, ctx, id, url);
    if (req.method === "GET" && action === "log") return handleRunLog(req, ip, ctx, id, url);
    if (req.method === "POST" && action === "cancel") return handleCancelRun(req, ip, ctx, id);
    if (req.method === "POST" && action === "reply") return handleReplyRun(req, ip, ctx, id);
    if (req.method === "POST" && (action === "relaunch" || action === "dismiss")) return handleDropped(req, ip, ctx, id, action);
    if (req.method === "POST" && action === "approve") return handleApproveRun(req, ip, ctx, id);
    if (req.method === "POST" && action === "notified") return handleNotified(req, ip, ctx, id);
    if (req.method === "POST" && (action === "start" || action === "progress" || action === "finish")) {
      return handleRunReport(req, ip, ctx, id, action);
    }
  }
  const fetchRoute = /^\/v1\/fetches\/(f[a-z0-9]{6})(\/finish)?$/.exec(pathname);
  if (fetchRoute) {
    if (req.method === "GET" && !fetchRoute[2]) return handleGetFetch(req, ip, ctx, fetchRoute[1]!, url);
    if (req.method === "POST" && fetchRoute[2]) return handleFinishFetch(req, ip, ctx, fetchRoute[1]!);
  }
  if (req.method === "POST" && pathname.startsWith("/v1/sessions/") && pathname.endsWith("/raw")) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(pathname.slice("/v1/sessions/".length, -"/raw".length));
    } catch {
      return { response: jsonResponse(400, { error: "invalid_session_id" }) };
    }
    return handleCreateFetch(req, ip, ctx, sessionId);
  }
  if (req.method === "GET" && pathname === "/v1/config") return handleConfig(req, ip, ctx);
  if ((req.method === "GET" && pathname === "/v1/sessions") ||
      (req.method === "POST" && pathname === "/v1/work/status")) return handleWorkRead(req, ip, ctx, url);
  if (req.method === "GET" && pathname === "/v1/status") return handleStatus(req, ip, ctx);
  if (req.method === "POST" && pathname === "/v1/health") return handleHealthReport(req, ip, ctx);
  if (req.method === "GET" && pathname === "/v1/health") return handleGetHealth(req, ip, ctx, url);
  if (req.method === "POST" && pathname === "/v1/health/run") return handleHealthRun(req, ip, ctx);
  if (req.method === "GET" && pathname.startsWith("/v1/sessions/")) {
    return handleSessionShow(req, ip, ctx, pathname.slice("/v1/sessions/".length), url);
  }
  if (req.method === "GET" && pathname.startsWith("/v1/dist/")) {
    return handleDist(pathname.slice("/v1/dist/".length), ctx);
  }
  if (req.method === "GET" && pathname === "/healthz") return handleHealthz();
  if (pathname === "/v1/machine-status" || pathname === "/v1/machine-status/stream") {
    return handleMachineStatus(req, ip, ctx, pathname.endsWith("/stream"));
  }
  if (req.method === "GET" && (pathname === "/status" || pathname === "/status/")) return { response: statusPage() };
  return { response: jsonResponse(404, { error: "not_found" }) };
}

/** Bun's default request body limit, kept for every route except inbox uploads. */
export const MAX_REQUEST_BODY_BYTES = 128 * 1024 * 1024;

/** The request with its body held to MAX_REQUEST_BODY_BYTES, or undefined if its Content-Length is too large or malformed. */
export function boundBody(req: Request): Request | undefined {
  if (!req.body) return req;
  const length = req.headers.get("content-length");
  // A malformed or unsafe length is refused outright; a valid one is still enforced by counting.
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > MAX_REQUEST_BODY_BYTES)) {
    return undefined;
  }
  // Count bytes as they are read, whatever the header says, and fail past the limit.
  let seen = 0;
  const limited = req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > MAX_REQUEST_BODY_BYTES) controller.error(new Error("request body too large"));
      else controller.enqueue(chunk);
    },
  }));
  return new Request(req, { body: limited, duplex: "half" } as RequestInit);
}

/** Starts the hub HTTP server. Tests pass port: 0 to bind an ephemeral port. */
export function createServer(given: CreateServerOptions) {
  const now = given.now ?? Date.now;
  syncTeam(given.db, given.config, now());
  const options = { ...given, config: teamConfig(given.config) };
  const machineStatus = new MachineStatus(options.db, options.config, now);
  const ctx: Ctx = {
    ...options,
    now,
    startedAt: options.startedAt ?? now(),
    enrollFailures: [],
    askTimes: new Map(),
    routeTimes: new Map(),
    sending: new Map(),
    waiters: new Waiters(),
    machineStatus,
    fileInbox: new FileInbox({
      ...options, now, payloadDir: options.fileInboxDir, serverRoom: options.fileInboxServerRoom,
      recipientSample: options.fileInboxRecipientSample ??
        ((node) => machineStatus.freshSample(node, FILE_INBOX_SAMPLE_MAX_AGE_MS)),
    }),
    fileLibrary: new FileLibrary({ ...options, now }),
    teamFiles: new TeamFiles({ ...options, now, dir: options.teamFilesDir, serverRoom: options.fileInboxServerRoom }),
  };
  return Bun.serve({
    port: options.port,
    hostname: options.hostname ?? "127.0.0.1",
    // Long-polls hold a request for up to LONG_POLL_MAX_S; Bun's default idle timeout is 10 s.
    idleTimeout: 60,
    // Bun refuses bodies over 128 MiB by default. Inbox files have no per-file cap (they are limited
    // by the recipient's free space and stream to disk), so the server-wide ceiling is lifted; every
    // other route still bounds what it reads.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    async fetch(original, server) {
      const start = performance.now();
      const url = new URL(original.url);
      // Only file uploads may exceed Bun's old 128 MiB default (both hold the body to a size known before); every other route keeps that bound.
      const fileUpload = (original.method === "POST" && url.pathname === "/v1/files") || (original.method === "PUT" && url.pathname.startsWith("/v1/team/files/"));
      const req = fileUpload ? original : boundBody(original);
      if (!req) return new Response(JSON.stringify({ error: "request_too_large" }), { status: 413, headers: { "content-type": "application/json" } });
      const fileRequest = url.pathname.startsWith("/v1/files");
      const ip = clientIp(original, server);
      let handled: Handled;
      try {
        handled = await route(req, url, ip, ctx);
      } catch (err) {
        if (fileRequest) console.error("hub file request failed");
        else console.error("hub server error:", err);
        handled = { response: jsonResponse(500, { error: "internal" }) };
      }
      const ms = Math.round(performance.now() - start);
      // Machine samplers post every second; logging each one would flood the access log.
      if (url.pathname === "/v1/machine-status" && handled.response.ok) return handled.response;
      if (fileRequest) handled.response.headers.set("cache-control", "no-store");
      console.log(
        `${req.method} ${fileRequest ? "/v1/files" : url.pathname} ${handled.response.status} ${handled.node ?? "-"} ${ms}ms`,
      );
      return handled.response;
    },
  });
}
