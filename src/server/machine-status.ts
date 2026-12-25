/**
 * Live machine status. Each machine runs a tiny
 * sampler (scripts/machine-status/) that POSTs one snapshot a second; the hub
 * keeps only the latest snapshot per node, in memory, and serves the merged
 * list as JSON or as a 1 s server-sent-event stream. Nothing is written to the
 * database. Roster, agent heartbeats and Hub run leases survive sampler gaps.
 */
// Bundled into the compiled binary as text.
import PAGE from "./status-page.html" with { type: "text" };
import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import { sha256hex } from "./auth.ts";
import { shownApproval } from "./runs.ts";

export const MACHINE_STATUS_MAX_BYTES = 32 * 1024;
/** Expire readings independently of the agent heartbeat. */
export const MACHINE_STATUS_STALE_MS = 5_000;
const STREAM_INTERVAL_MS = 1_000;
const STREAM_MAX_MS = 15 * 60 * 1000;

export interface Disk { name: string; total: number; free: number }
export interface Job { kind: string; label: string; cpu?: number; mem?: number }
/** `ref` is `sessionRef` of the provider's session id. `hub` is set here, never taken from a sampler. */
interface Signal { ref: string; state: string; updated: number; origin?: string; hub?: true }
interface Agents { claude: Signal[] | null; codex: Signal[] | null }
const MAX_SIGNALS = 48;
/** How long the sampler can take an ended Codex turn for an open one (observe.py, QUIET), and a little. */
const ENDED_JOB_MS = 65 * 60_000;
function signals(raw: unknown, allowed: string[]): Signal[] | null {
  if (!Array.isArray(raw)) return null;
  const out = new Map<string, Signal>();
  for (const item of raw) {
    if (typeof item?.ref !== "string" || !/^[0-9a-f]{8}$/.test(item.ref) ||
        !allowed.includes(item.state) || !Number.isSafeInteger(item.updated) || item.updated <= 0) return null;
    const origin = typeof item.origin === "string" && /^[a-z][a-z-]{0,23}$/.test(item.origin) ? item.origin : undefined;
    out.set(item.ref, { ref: item.ref, state: item.state, updated: item.updated, ...(origin && { origin }) });
  }
  const all = [...out.values()];
  return all.length > MAX_SIGNALS ? all.sort((a, b) => b.updated - a.updated).slice(0, MAX_SIGNALS) : all;
}

/** How samplers name a session: they never send its id. */
export const sessionRef = (id: string): string => sha256hex(id).slice(0, 8);

/** A Hub job that has started on a node and isn't finished. */
export interface StartedJob {
  harness: string;
  session_native_id: string | null;
  raw_ref: string | null;
  /** Ended a while ago. A stopped Codex can leave its turn looking open: that session is still Hub's, not other work. */
  ended?: boolean;
}

export interface SessionSummary {
  /** Started Hub jobs whose session the sampler sees. */
  hub: number;
  /** Started Hub jobs with no such session: just starting, or a harness without session signals. */
  hub_unmatched: number;
  /** Sessions that aren't Hub's. */
  other_working: number;
  waiting: number;
  idle: number;
  unknown: number;
}

/**
 * Marks the sessions that belong to Hub jobs and counts each session once. The summary is null
 * when the sampler sends no session states at all; a single provider that sends none adds nothing.
 */
export function linkSessions(agents: Agents | undefined, jobs: StartedJob[]): { agents: Agents | undefined; sessions: SessionSummary | null } {
  if (!agents?.claude && !agents?.codex) return { agents, sessions: null };
  const sessions: SessionSummary = { hub: 0, hub_unmatched: 0, other_working: 0, waiting: 0, idle: 0, unknown: 0 };
  const hubs = new Set<Signal>();
  for (const job of jobs) {
    const list = job.harness === "claude" ? agents.claude : job.harness === "codex" ? agents.codex : null;
    // Older samplers name a Codex session after its file instead of its thread.
    const file = job.harness === "codex" ? job.raw_ref?.split(/[\\/]/).pop() : undefined;
    const refs = [job.session_native_id, file].filter((id) => id != null).map(sessionRef);
    const seen = list?.filter((s) => refs.includes(s.ref)) ?? [];
    for (const s of seen) hubs.add(s);
    if (!job.ended) sessions[seen.length ? "hub" : "hub_unmatched"]++;
  }
  const mark = (list: Signal[] | null) => list?.map((s) => {
    if (hubs.has(s)) return { ...s, hub: true as const };
    const working = s.state === "working" || s.state === "likely";
    sessions[working ? "other_working" : s.state === "waiting" || s.state === "idle" ? s.state : "unknown"]++;
    return s;
  }) ?? null;
  return { agents: { claude: mark(agents.claude), codex: mark(agents.codex) }, sessions };
}
export interface Snapshot {
  host: string;
  os: string;
  cpu: number;
  cores: number;
  mem_total: number;
  mem_used: number;
  disks: Disk[];
  counts: Record<string, number>;
  jobs: Job[];
  agents?: Agents;
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** Never coerce a failed or missing host probe into a zero-load sample. */
export function cleanSnapshot(body: unknown): Snapshot | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!str(b.host, 64).trim() || typeof b.os !== "string" || !["windows", "linux", "darwin"].includes(b.os) ||
      !Number.isSafeInteger(b.cores) || num(b.cores) < 1 ||
      typeof b.cpu !== "number" || !Number.isFinite(b.cpu) || b.cpu < 0 || b.cpu > 100 ||
      !num(b.mem_total) || typeof b.mem_used !== "number" || !Number.isFinite(b.mem_used) ||
      b.mem_used < 0 || b.mem_used > num(b.mem_total) ||
      !b.counts || typeof b.counts !== "object" || Array.isArray(b.counts) ||
      !Array.isArray(b.disks)) return null;
  const counts: Record<string, number> = {};
  if (b.counts && typeof b.counts === "object") {
    for (const [k, v] of Object.entries(b.counts as Record<string, unknown>).slice(0, 16)) {
      if (/^[a-z][a-z0-9_]{0,23}$/.test(k) && Number.isSafeInteger(v) && typeof v === "number" && v >= 0) counts[k] = v;
    }
  }
  const disks = (Array.isArray(b.disks) ? b.disks : []).slice(0, 12).map((d) => {
    const o = (d ?? {}) as Record<string, unknown>;
    return { name: str(o.name, 40), total: num(o.total), free: typeof o.free === "number" ? o.free : -1 };
  }).filter((d) => d.name && d.total > 0 && d.free >= 0 && d.free <= d.total);
  const jobs = (Array.isArray(b.jobs) ? b.jobs : []).slice(0, 40).map((j) => {
    const o = (j ?? {}) as Record<string, unknown>;
    const job: Job = { kind: str(o.kind, 24), label: str(o.label, 80) };
    if (typeof o.cpu === "number") job.cpu = Math.min(num(o.cpu), 10_000);
    if (typeof o.mem === "number") job.mem = num(o.mem);
    return job;
  }).filter((j) => j.kind);
  const providers = b.agents as Record<string, unknown> | undefined;
  return {
    ...(providers && {agents: {
      claude: signals(providers.claude, ["working","waiting","idle","unknown"]),
      codex: signals(providers.codex, ["likely","recent","unknown"]),
    }}),
    host: str(b.host, 64),
    os: str(b.os, 24),
    cpu: Math.min(num(b.cpu), 100),
    cores: Math.floor(num(b.cores)),
    mem_total: num(b.mem_total),
    mem_used: num(b.mem_used),
    disks,
    counts,
    jobs,
  };
}

export class MachineStatus {
  private latest = new Map<string, { at: number; snap: Snapshot; identity: string }>();
  private lastIngest: { at: number; state: string } | null = null;
  constructor(private readonly db: Database, private readonly config: HubConfig, private readonly now: () => number = Date.now) {}

  put(node: string, snap: Snapshot, identity: string): void {
    this.latest.set(node, { at: this.now(), snap, identity });
  }

  /** The node's latest sample if it is no older than `maxAgeMs` and from its current enrollment. */
  freshSample(node: string, maxAgeMs: number): Snapshot | "missing" | "stale" {
    const record = this.db.query<{ token_hash: string | null }, [string]>(
      "SELECT token_hash FROM nodes WHERE name = ? AND revoked_at IS NULL").get(node);
    const sample = this.latest.get(node);
    if (!sample || !record?.token_hash || sample.identity !== record.token_hash) return "missing";
    const now = this.now();
    if (now < sample.at || now - sample.at > maxAgeMs) return "stale";
    return sample.snap;
  }

  recordIngest(state: "accepted" | "insufficient_storage" | "storage_check_unavailable"): void {
    this.lastIngest = { at: this.now(), state };
  }

  routingSample(node: string, maxAgeMs = MACHINE_STATUS_STALE_MS) {
    const record = this.db.query<{ token_hash: string | null; last_seen_at: number | null }, [string]>(
      "SELECT token_hash, last_seen_at FROM nodes WHERE name = ? AND revoked_at IS NULL",
    ).get(node);
    const now = this.now();
    const seen = record?.last_seen_at;
    const online = seen != null && now >= seen && now - seen <= this.config.auth.online_after_seconds * 1000;
    return { ...this.linked(node, record?.token_hash ?? undefined, now, maxAgeMs), online };
  }

  /** The node's sample with Hub's own sessions marked, and the counts. */
  private linked(node: string, identity: string | undefined, now: number, maxAgeMs = MACHINE_STATUS_STALE_MS) {
    const reading = this.sample(node, identity, now, maxAgeMs);
    if (!reading.snapshot?.agents) return { ...reading, sessions: null };
    const jobs = this.db.query<StartedJob, [string, number]>(
      `SELECT r.harness, r.session_native_id, s.raw_ref, r.state NOT IN ('claimed', 'running') AS ended FROM runs r
         LEFT JOIN sessions s ON s.id = r.target_node || ':' || r.harness || ':' || r.session_native_id
       WHERE r.target_node = ? AND (r.state IN ('claimed', 'running') OR r.finished_at > ?)`).all(node, now - ENDED_JOB_MS);
    const { agents, sessions } = linkSessions(reading.snapshot.agents, jobs);
    return { ...reading, snapshot: { ...reading.snapshot, agents }, sessions };
  }

  private sample(node: string, identity: string | undefined, now: number, maxAgeMs: number) {
    const sample = this.latest.get(node);
    if (!sample) return { telemetry: "missing" as const, received_at: null, snapshot: null };
    if (sample.identity !== identity) {
      this.latest.delete(node);
      return { telemetry: "missing" as const, received_at: null, snapshot: null };
    }
    if (now < sample.at || now - sample.at >= maxAgeMs) {
      return { telemetry: "stale" as const, received_at: sample.at, snapshot: null };
    }
    return { telemetry: "fresh" as const, received_at: sample.at, snapshot: sample.snap };
  }

  view() {
    const now = this.now();
    const rows = this.db.query("SELECT name, os, token_hash, last_seen_at, revoked_at FROM nodes").all() as
      { name: string; os: string; token_hash: string; last_seen_at: number | null; revoked_at: number | null }[];
    const enrolled = new Map(rows.map(r => [r.name, r]));
    const roster = new Set([...Object.keys(this.config.nodes), ...enrolled.keys()]);
    const machines = [...roster].sort().map(node => {
      const record = enrolled.get(node);
      const seen = record?.last_seen_at ?? null;
      const revoked = record != null && record.revoked_at !== null;
      const heartbeat = revoked ? "revoked" : !record ? "unregistered" : seen === null ? "never" :
        now - seen <= this.config.auth.online_after_seconds * 1000 ? "online" : "offline";
      const { telemetry, received_at, snapshot, sessions } = this.linked(node, revoked ? undefined : record?.token_hash, now);
      const runs = { queued: 0, claimed: 0, running: 0, stale: 0, approvals: 0 };
      const work: {id:string; harness:string; state:string; since:number; approval:boolean}[] = [];
      const active = this.db.query(
        "SELECT id, harness, created_at, started_at, state, lease_until, approval_json FROM runs WHERE target_node=? AND state IN ('queued','claimed','running') ORDER BY created_at DESC, id"
      ).all(node) as {id:string; harness:string; created_at:number; started_at:number|null; state:"queued"|"claimed"|"running"; lease_until:number|null; approval_json:string|null}[];
      for (const r of active) {
        const stale = r.state !== "queued" && (r.lease_until === null || r.lease_until <= now);
        const state = stale ? "stale" : r.state;
        const approval = !stale && shownApproval(r, now)?.decision === null;
        runs[state]++;
        if (approval) runs.approvals++;
        if (work.length < 50) work.push({id:r.id, harness:r.harness, state, since:r.started_at ?? r.created_at, approval});
      }
      return {
        node, physical_host: this.config.nodes[node]?.physical_host ?? node, heartbeat, last_seen_at: seen,
        os: record?.os ?? this.config.nodes[node]?.os, runs, work,
        telemetry, received_at, online: telemetry === "fresh" && heartbeat === "online", ...snapshot, sessions,
      };
    });
    const services = Object.entries(this.config.service_targets ?? {}).map(([service, {worker}]) => {
      const {last_answer_at} = this.db.query("SELECT MAX(answered_at) AS last_answer_at FROM service_requests WHERE service=?").get(service) as {last_answer_at:number|null};
      return {service, worker, last_answer_at};
    });
    return { now, machines, services, last_ingest: this.lastIngest };
  }

  /** Server-sent events: one `status` event a second until the client leaves (or 15 min, then it reconnects). */
  stream(signal: AbortSignal, authorized: () => boolean = () => true): Response {
    const enc = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    let cleanup: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const started = this.now();
        const send = () => {
          try {
            if (signal.aborted || this.now() - started >= STREAM_MAX_MS || !authorized()) {
              cleanup();
              controller.close();
              return;
            }
            if ((controller.desiredSize ?? 0) <= 0) return;
            controller.enqueue(enc.encode(`event: status\ndata: ${JSON.stringify(this.view())}\n\n`));
          } catch (err) {
            cleanup();
            controller.error(err);
          }
        };
        cleanup = () => { clearInterval(timer); signal.removeEventListener("abort", send); };
        timer = setInterval(send, STREAM_INTERVAL_MS);
        signal.addEventListener("abort", send, { once: true });
        send();
      },
      cancel: () => cleanup(),
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" },
    });
  }
}

/** The browser uses a separate read-only credential. */
export function statusPage(): Response {
  return new Response(PAGE as unknown as string, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
