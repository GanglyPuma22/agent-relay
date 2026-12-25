/**
 * Runs that ran out of time waiting (expireQueued) are never just gone: each is kept here with why it was
 * dropped, the owner is told once on Telegram, and it waits for a person to start it again or dismiss it.
 * Nothing in hub starts one by itself. The job (prompt, target, folder, model, options, who sent it) stays in
 * its `runs` row; `dropped_runs` holds the rest, one row per dropped run, so it can be read with plain SQL.
 */
import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import type { DroppedRun, RunAccess, RunDetail } from "../shared/api.ts";
import { askedFor, cleanTitle, createRun, getRun, isNotifyAllowed, mayDispatch, replyRun, RunError, span } from "./runs.ts";

interface DroppedRow {
  run_id: string;
  dropped_at: number;
  reason: string;
  notified_at: number | null;
  notice_failures: number;
  notice_retry_at: number | null;
  resolution: "relaunched" | "dismissed" | null;
  resolved_at: number | null;
  resolved_by: string | null;
  relaunch_id: string | null;
}

/** Jobs dropped within this long of each other go out as one message. */
const GROUP_MS = 2 * 60_000;
/** After a message, the next one waits this long, so a machine that is away doesn't cause one per job. */
const NOTICE_GAP_MS = 60 * 60_000;
const NOTICE_MAX_JOBS = 10;
/** After this many failed sends the titles are left out, in case one of them is what Telegram won't take. */
const PLAIN_AFTER = 3;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;

const NOT_A_CHECK = "(access_json IS NULL OR json_extract(access_json, '$.check') IS NOT 1)";

/** For each run in `ids`: the first later one with the same prompt that was let run, if any. One pass over the runs since. */
function sentAgain(db: Database, ids: string[]): Map<string, string> {
  const rows = db
    .query(
      `WITH d AS MATERIALIZED (SELECT id, prompt, parent_id, created_at, owner FROM runs WHERE id IN (SELECT value FROM json_each(?1)))
       SELECT d.id AS dropped, r.id AS later FROM runs r CROSS JOIN d ON r.prompt = d.prompt AND r.created_at > d.created_at AND r.parent_id IS d.parent_id
         AND (r.owner IS d.owner OR NOT EXISTS (SELECT 1 FROM team_nodes))
       WHERE r.created_at > (SELECT MIN(created_at) FROM d)
         AND r.state != 'cancelled' AND ${NOT_A_CHECK.replaceAll("access_json", "r.access_json")}
         AND r.id NOT IN (SELECT relaunch_id FROM dropped_runs WHERE relaunch_id IS NOT NULL AND run_id = d.id)
       ORDER BY r.created_at DESC, r.id DESC`,
    )
    .all(JSON.stringify(ids)) as { dropped: string; later: string }[];
  return new Map(rows.map((x) => [x.dropped, x.later]));
}

/** For a dropped reply: the newest turn its thread has had since, so the answer may be out of date. */
function threadWentOn(db: Database, run: RunDetail, relaunchId: string | null): string | null {
  if (!run.parent_id) return null;
  const r = db
    .query(
      `SELECT id FROM runs WHERE workdir_id = (SELECT workdir_id FROM runs WHERE id = ?1) AND id != ?1 AND id IS NOT ?2 AND created_at > ?3
         AND state != 'cancelled' ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(run.id, relaunchId, run.created_at) as { id: string } | null;
  return r?.id ?? null;
}

function toDropped(db: Database, config: HubConfig, d: DroppedRow, now: number, again = sentAgain(db, [d.run_id])): DroppedRun {
  const run = getRun(db, config, d.run_id, now)!;
  return {
    id: d.run_id,
    title: cleanTitle(config, run.title),
    target: `${run.target_node}:${run.harness}`,
    requester: run.requester,
    created_at: run.created_at,
    dropped_at: d.dropped_at,
    reason: d.reason,
    notified_at: d.notified_at,
    resolution: d.resolution,
    resolved_at: d.resolved_at,
    resolved_by: d.resolved_by,
    relaunch_id: d.relaunch_id,
    sent_again: again.get(d.run_id) ?? null,
    thread_went_on: threadWentOn(db, run, d.relaunch_id),
  };
}

function droppedRow(db: Database, id: string): DroppedRow {
  const d = db.query("SELECT * FROM dropped_runs WHERE run_id = ?").get(id) as DroppedRow | null;
  if (d) return d;
  if (!db.query("SELECT 1 FROM runs WHERE id = ?").get(id)) throw new RunError(404, "run_not_found", `no run ${id}`);
  throw new RunError(409, "not_dropped", `run ${id} wasn't dropped for running out of time`);
}

/** Dropped runs, newest first: those still waiting for the owner, or with `all` the settled ones too. */
export function listDropped(db: Database, config: HubConfig, all: boolean, now: number): DroppedRun[] {
  const rows = db
    .query(`SELECT * FROM dropped_runs ${all ? "" : "WHERE resolution IS NULL"} ORDER BY dropped_at DESC, run_id LIMIT 200`)
    .all() as DroppedRow[];
  const again = sentAgain(db, rows.map((d) => d.run_id));
  return rows.map((d) => toDropped(db, config, d, now, again));
}

export function getDropped(db: Database, config: HubConfig, id: string, now: number): DroppedRun | null {
  const d = db.query("SELECT * FROM dropped_runs WHERE run_id = ?").get(id) as DroppedRow | null;
  return d ? toDropped(db, config, d, now) : null;
}

export function countDropped(db: Database): number {
  return (db.query("SELECT COUNT(*) AS n FROM dropped_runs WHERE resolution IS NULL").get() as { n: number }).n;
}

/**
 * Only a person settles a dropped run. The CLI says so for one (a terminal of their own, no agent around it).
 * Like every `by_person` it keeps agents that follow the rules out; it isn't proof, since agents hold the same
 * node login. It gives nothing away: whoever has that login can send any job as a new one.
 */
function requirePerson(b: Record<string, unknown>): void {
  if (b.by_person !== true) {
    throw new RunError(403, "person_only", "a dropped run is started again or dismissed by a person, in a terminal of their own (hub runs dropped)");
  }
}

type StoredRequest = Parameters<typeof askedFor>[1] & {
  id: string;
  effort: string | null;
  title: string;
  prompt: string;
  timeout_seconds: number;
  notify: string | null;
  no_fallback: number;
  tags: string | null;
  parent_id: string | null;
};

/** The dispatch that would send run `r` again, to `to`: what was asked for, not what the target it waited on made of it. */
function requestAgain(db: Database, r: StoredRequest, to: string, path: string | undefined, notes: string[]): Record<string, unknown> {
  const [node, harness] = to.split(":") as [string, string];
  const asked = askedFor(db, r);
  const [askedNode, askedHarness] = asked.to.split(":") as [string, string];
  const a = asked.access;
  if (a && node !== askedNode && (a.read_paths.length || (a.path && !path))) {
    const folders = [a.path, ...a.read_paths].filter(Boolean).join(", ");
    throw new RunError(
      400,
      "path_elsewhere",
      a.read_paths.length
        ? `run ${r.id} reads folders of ${askedNode} (${folders}), so it can't move to ${node}; send it as a new job with hub d`
        : `run ${r.id} works in a folder of ${askedNode} (${folders}); say which one on ${node} with --path <folder>`,
    );
  }
  // Where quota had moved it, the model (if any) is one that target's fallback entry named.
  const moved = to === `${r.target_node}:${r.harness}` && to !== asked.to;
  const model = moved ? (r.model_note?.startsWith("named in the request") ? r.model : null) : harness === askedHarness ? asked.model : null;
  if (asked.model && !model) notes.push(`${askedHarness}'s model ${asked.model} doesn't exist on ${harness}, so ${to} chose its own`);
  const some = (v: string[] | undefined) => (v?.length ? v : undefined);
  return {
    to,
    prompt: r.prompt,
    title: r.title,
    profile: asked.profile,
    repo: asked.repo ?? undefined,
    model: model ?? undefined,
    tier: model ? undefined : (asked.tier ?? undefined),
    effort: asked.effort ?? undefined,
    timeout_minutes: Math.max(1, Math.ceil(asked.timeout_seconds / 60)),
    notify: r.notify ?? undefined,
    no_fallback: r.no_fallback === 1,
    tags: r.tags ? r.tags.split(",") : undefined,
    path: path ?? a?.path ?? undefined,
    // A mode that was named is asked for again, and refused where there is no such mode; a default is the new target's own.
    mode: asked.mode ?? undefined,
    ...(a
      ? {
          read_paths: some(a.read_paths),
          authorize_paths: a.authorize_paths,
          base: a.base ?? undefined,
          in_place: a.in_place,
          publish: a.publish,
          allow_commands: some(a.allow_commands),
          no_sandbox: a.no_sandbox === true,
          allow_hosts: some(a.allow_hosts),
        }
      : {}),
  };
}

/** What a dropped reply added to its thread's access: the rest it takes from the thread, as the first time. */
function replyAgain(db: Database, r: StoredRequest): Record<string, unknown> {
  const parent = db.query("SELECT access_json FROM runs WHERE id = ?").get(r.parent_id) as { access_json: string | null } | null;
  const [mine, theirs] = [r.access_json, parent?.access_json].map((j) => (j ? (JSON.parse(j) as RunAccess) : null));
  const added = (k: "mode" | "allow_commands" | "allow_hosts") => (JSON.stringify(mine?.[k] ?? []) === JSON.stringify(theirs?.[k] ?? []) ? undefined : mine?.[k]);
  return {
    prompt: r.prompt,
    title: r.title,
    model: r.model ?? undefined,
    effort: r.effort ?? undefined,
    timeout_minutes: Math.max(1, Math.ceil(r.timeout_seconds / 60)),
    notify: r.notify ?? undefined,
    mode: added("mode"),
    allow_commands: added("allow_commands"),
    allow_hosts: added("allow_hosts"),
  };
}

/**
 * Starts a dropped run again, as a new run from node `by`, with every check a new one goes through. Asked a
 * second time it answers with the run it started (`joined`), so there is never more than one.
 */
export function relaunchDropped(db: Database, config: HubConfig, by: string, id: string, body: unknown, now: number): RunDetail {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  requirePerson(b);
  for (const k of ["to", "path"]) if (b[k] !== undefined && (typeof b[k] !== "string" || !b[k])) throw new RunError(400, "invalid_request", `invalid ${k}`);
  return db
    .transaction(() => {
      const d = droppedRow(db, id);
      if (d.relaunch_id) return { ...getRun(db, config, d.relaunch_id, now)!, joined: true };
      const r = db.query("SELECT * FROM runs WHERE id = ?").get(id) as StoredRequest;
      const from = `${r.target_node}:${r.harness}`;
      const to = (b.to as string | undefined)?.trim() ?? from;
      const notes = [`${id} again, which was dropped ${span(now - d.dropped_at)} before`];
      let request: Record<string, unknown>;
      if (r.parent_id) {
        if (to !== from || b.path !== undefined) throw new RunError(400, "reply_stays", `run ${id} is a reply to ${r.parent_id}, whose session and folder are on ${from}, so it can only be started again there`);
        request = replyAgain(db, r);
      } else request = requestAgain(db, r, to, b.path as string | undefined, notes);
      // Whom it was to wake may be out of reach for this node; that's no reason not to do the work.
      if (r.notify && !isNotifyAllowed(config, by, r.notify)) {
        request.notify = undefined;
        notes.push(`${by} may not notify ${r.notify}, so nothing is sent there when it ends`);
      }
      request.by_person = true;
      const later = threadWentOn(db, getRun(db, config, id, now)!, null);
      if (later) notes.push(`its thread went on meanwhile (${later}), so this message may be out of date there`);
      const run = r.parent_id ? replyRun(db, config, by, r.parent_id, request, now) : createRun(db, config, by, request, now);
      const mode = r.parent_id ? undefined : askedFor(db, r).access?.mode;
      if (mode && run.access && run.access.mode !== mode) notes.push(`it runs in ${run.access.mode} mode there, not ${mode}`);
      // Started again where quota had moved it, it is still the request for its first target, for whoever repeats it.
      const same = to === from && b.path === undefined && !r.parent_id && to !== askedFor(db, r).to;
      db.query("UPDATE runs SET route_note = ?, asked_json = COALESCE(?, asked_json) WHERE id = ?").run([...notes, run.route_note].filter(Boolean).join("; "), same ? r.asked_json : null, run.id);
      db.query("UPDATE dropped_runs SET resolution = 'relaunched', resolved_at = ?, resolved_by = ?, relaunch_id = ? WHERE run_id = ?").run(now, by, run.id, id);
      return getRun(db, config, run.id, now)!;
    })
    .immediate();
}

/** The owner doesn't want it any more. It stays on record (`hub runs dropped --all`) and can still be relaunched. */
export function dismissDropped(db: Database, config: HubConfig, by: string, id: string, body: unknown, now: number): DroppedRun {
  requirePerson((body && typeof body === "object" ? body : {}) as Record<string, unknown>);
  const d = droppedRow(db, id);
  const r = getRun(db, config, id, now)!;
  if (r.requester !== by && !mayDispatch(config, by, `${r.target_node}:${r.harness}`)) {
    throw new RunError(403, "not_allowed", `node "${by}" may not dismiss runs on ${r.target_node}:${r.harness}`);
  }
  if (d.relaunch_id) throw new RunError(409, "already_relaunched", `run ${id} was already started again as ${d.relaunch_id}; to stop that one: hub runs cancel ${d.relaunch_id}`);
  if (!d.resolution) db.query("UPDATE dropped_runs SET resolution = 'dismissed', resolved_at = ?, resolved_by = ? WHERE run_id = ?").run(now, by, id);
  return getDropped(db, config, id, now)!;
}

export function droppedNoticeText(config: HubConfig, jobs: DroppedRun[], titles = true): string {
  const one = jobs.length === 1;
  const lines = jobs.slice(0, NOTICE_MAX_JOBS).map((j) => {
    const title = j.title.replace(/\s+/g, " ").trim();
    // By character, not by code unit: half an emoji is text Telegram refuses.
    const chars = [...title];
    return `- ${j.id}${titles ? ` "${chars.length > 80 ? `${chars.slice(0, 79).join("")}…` : title}"` : ""} for ${j.target}, from ${j.requester}: ${j.reason}`;
  });
  if (jobs.length > NOTICE_MAX_JOBS) lines.push(`- and ${jobs.length - NOTICE_MAX_JOBS} more`);
  return [
    `hub: ${one ? "a job" : `${jobs.length} jobs`} waited too long and ${one ? "was" : "were"} dropped. ${one ? "It is" : "They are"} kept, and nothing starts again by itself.`,
    ...lines,
    `Look: hub runs show ${one ? jobs[0]!.id : "<id>"}`,
    `Start again: hub runs relaunch ${one ? jobs[0]!.id : "<id>"}`,
    `Not needed: hub runs dismiss ${one ? jobs[0]!.id : "<id>"}`,
    ...(one ? [] : ["All of them: hub runs dropped"]),
  ].join("\n").toWellFormed();
}

/** Runs the owner was told of (and when) that couldn't be written down at once, so they aren't told again. */
const told = new WeakMap<Database, Map<string, number>>();

function writeTold(db: Database): void {
  const map = told.get(db);
  if (!map?.size) return;
  for (const [id, at] of map) {
    db.query("UPDATE dropped_runs SET notified_at = ? WHERE run_id = ?").run(at, id);
    map.delete(id);
  }
}

/**
 * Tells the owner about dropped runs nobody has told them of or settled yet, in one message. Once, unless
 * Telegram took a message and its answer got lost: then it goes out again, because telling twice beats not telling. Without a
 * channel (`send` null) they stay untold and in `hub status`. A failed send is tried again (30 s,
 * doubling, up to 1 h). Returns how many runs the message named.
 */
export async function flushDroppedNotices(
  db: Database,
  config: HubConfig,
  send: ((text: string) => Promise<void>) | null,
  log: (message: string) => void = () => {},
  now: number = Date.now(),
): Promise<number> {
  if (!send) return 0;
  writeTold(db);
  const rows = db.query("SELECT * FROM dropped_runs WHERE notified_at IS NULL AND resolution IS NULL ORDER BY dropped_at, run_id").all() as DroppedRow[];
  if (!rows.length || now - rows[0]!.dropped_at < GROUP_MS || rows.some((r) => (r.notice_retry_at ?? 0) > now)) return 0;
  const last = (db.query("SELECT MAX(notified_at) AS t FROM dropped_runs").get() as { t: number | null }).t;
  if (last !== null && now >= last && now - last < NOTICE_GAP_MS) return 0;
  const ids = JSON.stringify(rows.map((r) => r.run_id));
  const failures = Math.max(...rows.map((r) => r.notice_failures));
  const again = sentAgain(db, rows.map((r) => r.run_id));
  const text = droppedNoticeText(config, rows.map((r) => toDropped(db, config, r, now, again)), failures < PLAIN_AFTER);
  try {
    await send(text);
    told.set(db, new Map(rows.map((r) => [r.run_id, now])));
  } catch (err) {
    log(`notice about ${rows.length} dropped run(s) not sent: ${(err as Error).message}`);
    const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures);
    db.query("UPDATE dropped_runs SET notice_failures = notice_failures + 1, notice_retry_at = ? WHERE run_id IN (SELECT value FROM json_each(?))").run(now + wait, ids);
    return 0;
  }
  writeTold(db);
  return rows.length;
}
