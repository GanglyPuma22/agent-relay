/**
 * Team mode (hub.yaml `team:`): several people on one server, each with their own machines.
 *
 * Without a `team:` block none of this does anything: Hub stays one operator's, and every machine
 * with the search scope reads everything. With it:
 *
 *   - a machine belongs to one person, and what it ships belongs to that person from the first moment
 *     (`sessions.owner`, `runs.owner`, set by triggers in migration 034, so no code path can forget it);
 *   - a session is private until its owner shares its project, as "summary" (that it exists: title,
 *     project, agent, dates) or "full" (the text);
 *   - reading someone else's session is logged before the answer goes out, for its owner to see;
 *   - a teammate can read what was shared and do nothing else: no job, file, skill or health check of one person
 *     reaches another person's machine or uses their agents' accounts.
 *
 * One rule decides who sees what (`accessSql`), and search, ask and show go through it. The original
 * transcript (`hub show --raw`) is for its owner alone, see `mayReadOriginal`. Routes
 * that aren't person-aware are refused in team mode, and so is any route nobody has classified (`routePolicy`).
 *
 * This separates people from each other over the API. It doesn't protect anyone from whoever runs the
 * server, who has the database. See docs/team.md.
 */
import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import type { SessionShowResponse, ShareLevel, TeamHideResponse, TeamInfo, TeamRead, TeamReadsResponse, TeamSession, TeamShare, TeamShareResponse } from "../shared/api.ts";
import { matchesTarget, RunError } from "./runs.ts";
import { approvalsOf } from "./team-approvals.ts";
import { teamFilesWaiting } from "./team-files.ts";

/** Who is asking, for every read in team mode. Made by the server from the token, never from a request's body. */
export interface Viewer {
  person: string;
  node: string;
  /** Everyone in hub.yaml now, as JSON: what someone who left had shared is hidden again. */
  people: string;
  /** Sessions whose text an answer was made from, for the read log. */
  seen: Set<string>;
}

export type Access = "hidden" | ShareLevel;
const LEVELS: Access[] = ["hidden", "summary", "full"];
/** `shared with everyone` in team_shares; no person can be called this. */
const EVERYONE = "*";

export function personOf(config: HubConfig, node: string): string | undefined {
  return Object.entries(config.team?.people ?? {}).find(([, p]) => p.nodes.includes(node))?.[0];
}

/** Whether both machines are one person's, which is what anything sent from one to the other needs. Always so without team mode. */
export function samePerson(config: HubConfig, a: string, b: string): boolean {
  if (!config.team) return true;
  const person = personOf(config, a);
  return person !== undefined && person === personOf(config, b);
}

/** The viewer behind a node's token; undefined when team mode is off. A node that is nobody's gets no further than `routePolicy`. */
export function viewerOf(config: HubConfig, node: string): Viewer | undefined {
  if (!config.team) return undefined;
  const person = personOf(config, node);
  if (!person) throw new RunError(403, "no_person", `machine "${node}" belongs to nobody in hub.yaml team.people`);
  return { person, node, people: JSON.stringify(Object.keys(config.team.people)), seen: new Set() };
}

/** A session's parent, as a session id (index sessions_parent). */
const PARENT = (s: string) => `(${s}.node || ':' || ${s}.harness || ':' || ${s}.parent_id)`;

/**
 * How much of session `s` the viewer may see: 0 hidden, 1 summary, 2 full. Takes three parameters
 * (`accessParams`). For someone else's session:
 *   - an approval reviewer's (`guardian`) is never shared: it holds a copy of a conversation it doesn't name,
 *     so hiding that conversation couldn't hide the copy;
 *   - one its owner hid is hidden with every sub-agent below it;
 *   - every project it was ever in has to be shared, and the lowest level counts: an agent that changes
 *     folder must not carry what was said in a private project into a shared one. The same goes for the
 *     sessions above it: a sub-agent starts with what its parent told it. A parent that Hub doesn't have hides it.
 */
const accessSql = (s: string) => `(CASE
  WHEN ${s}.owner = ? THEN 2
  WHEN ${s}.owner IS NULL OR ${s}.kind = 'guardian' OR ${s}.owner NOT IN (SELECT value FROM json_each(?)) THEN 0
  WHEN ${s}.id IN (WITH RECURSIVE hidden(id) AS (SELECT session_id FROM team_hidden UNION SELECT c.id FROM hidden JOIN sessions c ON ${PARENT("c")} = +hidden.id AND c.parent_id IS NOT NULL) SELECT id FROM hidden) THEN 0
  ELSE (WITH RECURSIVE up(id) AS (SELECT ${s}.id UNION SELECT ${PARENT("c")} FROM up JOIN sessions c ON c.id = up.id WHERE c.parent_id IS NOT NULL)
    SELECT MIN(COALESCE((SELECT MAX(CASE t.level WHEN 'full' THEN 2 ELSE 1 END) FROM team_shares t
      WHERE t.owner = ${s}.owner AND t.project = p.project AND t.shared_with IN (?, '${EVERYONE}')), 0))
    FROM up LEFT JOIN team_session_projects p ON p.session_id = up.id)
END)`;
export const accessParams = (v: Viewer): string[] => [v.person, v.people, v.person];

/** For a query over events: session `s` is one whose text the viewer may read. Worked out once per query, not per event. */
export const READABLE = "s.id IN (SELECT q.id FROM sessions q WHERE " + accessSql("q") + " = 2)";

const hasTeamTables = new WeakMap<Database, boolean>();
/** Whether this database is a team's: its server started with a `team:` block. */
export function teamOn(db: Database): boolean {
  let has = hasTeamTables.get(db);
  if (!has) {
    // A script may open a copy from before migration 034.
    has = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_nodes'").get() !== null;
    if (has) hasTeamTables.set(db, true);
  }
  return has && db.query("SELECT 1 FROM team_nodes LIMIT 1").get() !== null;
}

/** Adds the projects a machine saw a session in, beyond the one kept as its `repo`. One it can't name counts as none, which nobody can share. */
export function recordProjects(db: Database, sessionId: string, projects: unknown): void {
  if (!teamOn(db)) return;
  const add = db.query("INSERT OR IGNORE INTO team_session_projects (session_id, project) VALUES (?, ?)");
  for (const p of Array.isArray(projects) ? projects : [""]) add.run(sessionId, typeof p === "string" ? p : "");
}

/** Every search starts here, so that a caller that forgets to say who is asking gets an error, not everyone's sessions. */
export function requireViewer(db: Database, viewer: Viewer | undefined): void {
  if (!viewer && teamOn(db)) throw new Error("team mode: a search without a viewer");
}

export function sessionAccess(db: Database, v: Viewer, sessionId: string): Access {
  const r = db.query(`SELECT ${accessSql("s")} AS level FROM sessions s WHERE s.id = ?`).get(...accessParams(v), sessionId) as { level: number } | null;
  return LEVELS[r?.level ?? 0]!;
}

/**
 * Only the owner gets the original transcript. It is read from the machine's file as it is now, so it can hold
 * what Hub has not been told: a move into a private project a second ago, or everything after a line Hub
 * couldn't read. `accessSql` can't judge that. The machine has to be the owner's still: what they shipped from
 * one that is someone else's now stays theirs to read here, but its files don't.
 */
export function mayReadOriginal(db: Database, v: Viewer, sessionId: string): boolean {
  return db.query("SELECT 1 FROM sessions s JOIN team_nodes n ON n.node = s.node WHERE s.id = ? AND s.owner = ? AND n.person = s.owner").get(sessionId, v.person) !== null;
}

/** What a "summary" share shows of a session: no text, and nothing that only the text or the machine's folders would tell. */
export function summaryOnly(show: SessionShowResponse): SessionShowResponse {
  return { session: { ...show.session, cwd: null, cwd_norm: null, git_branch: null, raw_ref: null }, events: [], shared: "summary" };
}

/**
 * Makes the database agree with hub.yaml, at server start. What was stored before team mode, or by a
 * machine nobody had yet, goes to the machine's owner now; an owner once set stays, so giving a machine to
 * someone else doesn't give them what it shipped before.
 */
export function syncTeam(db: Database, config: HubConfig, now: number): void {
  db.transaction(() => {
    db.query("DELETE FROM team_nodes").run();
    if (!config.team) return;
    const add = db.query("INSERT INTO team_nodes (node, person) VALUES (?, ?)");
    for (const [person, p] of Object.entries(config.team.people)) for (const node of p.nodes) add.run(node, person);
    db.query("UPDATE sessions SET owner = (SELECT person FROM team_nodes WHERE node = sessions.node) WHERE owner IS NULL").run();
    db.query("UPDATE runs SET owner = (SELECT person FROM team_nodes WHERE node = runs.requester) WHERE owner IS NULL").run();
    // The triggers rest while team mode is off, so the project a session is in now is added to those known from before.
    db.query("INSERT OR IGNORE INTO team_session_projects (session_id, project) SELECT id, repo FROM sessions WHERE repo IS NOT NULL").run();
    // A job that hasn't started on a machine that is someone else's now must not start there, nor its result be sent to one.
    db.query(
      `UPDATE runs SET state = 'cancelled', finished_at = ?, lease_until = NULL, error = 'team mode: its machine belongs to someone else'
       WHERE state IN ('queued', 'claimed') AND owner IS NOT (SELECT person FROM team_nodes WHERE node = runs.target_node)`,
    ).run(now);
    // One that is running there is stopped: the machine hears it with its next heartbeat.
    db.query(
      `UPDATE runs SET cancel_requested_at = ?
       WHERE state = 'running' AND cancel_requested_at IS NULL AND owner IS NOT (SELECT person FROM team_nodes WHERE node = runs.target_node)`,
    ).run(now);
    // Asked for before the restart, perhaps by someone who may not have it now: they ask again.
    db.query("UPDATE raw_fetches SET state = 'failed', finished_at = ?, error = 'the server restarted: ask again' WHERE state IN ('queued', 'claimed')").run(now);
    db.query(
      `UPDATE runs SET notify = NULL, notify_node = NULL, notify_state = NULL, notify_lease_until = NULL
       WHERE notify_node IS NOT NULL AND notify_state IS NOT 'done' AND owner IS NOT (SELECT person FROM team_nodes WHERE node = runs.notify_node)`,
    ).run();
  })();
}

/**
 * The config the server's dispatch code sees: each machine's dispatch_matrix narrowed to targets on machines
 * of the same person. Sending, routing, fallbacks and wake-ups all read the matrix; a trigger on `runs` stands behind it.
 */
export function teamConfig(config: HubConfig): HubConfig {
  if (!config.team) return config;
  const targets = new Set(Object.keys(config.targets ?? {}));
  for (const [node, n] of Object.entries(config.nodes)) for (const h of Object.keys(n.harnesses)) targets.add(`${node}:${h}`);
  const narrowed: Record<string, string[]> = {};
  for (const [node, patterns] of Object.entries(config.rules?.dispatch_matrix ?? {})) {
    const person = personOf(config, node);
    narrowed[node] = person ? [...targets].filter((t) => personOf(config, t.split(":")[0]!) === person && patterns.some((p) => matchesTarget(p, t))) : [];
  }
  return { ...config, rules: { ...config.rules!, dispatch_matrix: narrowed } };
}

/** SQL for the runs a viewer may see: their own, on a machine that is theirs. Takes `runParams`. */
export const RUN_VISIBLE = "(owner = ? AND target_node IN (SELECT node FROM team_nodes WHERE person = ?))";
export const runParams = (v: Viewer): string[] => [v.person, v.person];

export function runVisible(db: Database, v: Viewer, id: string): boolean {
  return db.query(`SELECT 1 FROM runs WHERE id = ? AND ${RUN_VISIBLE}`).get(id, ...runParams(v)) !== null;
}

/**
 * What a request may do in team mode:
 *   open     needs no person (enrolling, downloads, the health probe);
 *   machine  a machine about itself: what it ships, the jobs and fetches it answers, files between its person's own machines;
 *   person   answered with what that person may see (each handler applies the rule);
 *   refused  not person-aware yet, or unknown.
 */
export type RoutePolicy = "open" | "machine" | "person" | "refused";

const POLICIES: [method: string, path: RegExp, policy: RoutePolicy][] = [
  ["POST", /^\/v1\/enroll$/, "open"],
  ["GET", /^\/v1\/dist\/[^/]+$/, "open"],
  ["GET", /^\/healthz$/, "open"],
  ["GET", /^\/status\/?$/, "open"],
  ["POST", /^\/v1\/heartbeat$/, "machine"],
  ["POST", /^\/v1\/ingest$/, "machine"],
  ["GET", /^\/v1\/config$/, "machine"],
  ["GET", /^\/v1\/jobs\/claim$/, "machine"],
  ["POST", /^\/v1\/runs\/threads\/(reserve|close|release)$/, "machine"],
  ["POST", /^\/v1\/runs\/r[a-z0-9]{6}\/(notified|start|progress|finish)$/, "machine"],
  ["POST", /^\/v1\/fetches\/f[a-z0-9]{6}\/finish$/, "machine"],
  ["POST", /^\/v1\/health$/, "machine"],
  ["POST", /^\/v1\/machine-status$/, "machine"],
  ["GET", /^\/v1\/work\/folders$/, "machine"],
  ["POST", /^\/v1\/work\/folders$/, "machine"],
  ["GET", /^\/v1\/files(\/.*)?$/, "machine"],
  ["POST", /^\/v1\/files(\/.*)?$/, "machine"],
  ["DELETE", /^\/v1\/files\/.+$/, "machine"],
  ["POST", /^\/v1\/search$/, "person"],
  ["POST", /^\/v1\/ask$/, "person"],
  ["GET", /^\/v1\/sessions\/[^/]+$/, "person"],
  ["POST", /^\/v1\/sessions\/[^/]+\/raw$/, "person"],
  ["GET", /^\/v1\/fetches\/f[a-z0-9]{6}$/, "person"],
  ["GET", /^\/v1\/status$/, "person"],
  ["GET", /^\/v1\/targets$/, "person"],
  ["POST", /^\/v1\/route$/, "person"],
  ["POST", /^\/v1\/runs$/, "person"],
  ["GET", /^\/v1\/runs$/, "person"],
  ["GET", /^\/v1\/runs\/dropped$/, "person"],
  ["POST", /^\/v1\/runs\/threads$/, "person"],
  ["GET", /^\/v1\/runs\/by-request\/[A-Za-z0-9-]+$/, "person"],
  ["GET", /^\/v1\/runs\/r[a-z0-9]{6}(\/log)?$/, "person"],
  ["POST", /^\/v1\/runs\/r[a-z0-9]{6}\/(cancel|reply|relaunch|dismiss|approve)$/, "person"],
  ["GET", /^\/v1\/team(\/(sessions|reads))?$/, "person"],
  ["POST", /^\/v1\/team\/(share|unshare|hide|pin)$/, "person"],
  ["GET", /^\/v1\/team\/files(\/f[0-9a-f]{32}(\/content)?)?$/, "person"],
  ["POST", /^\/v1\/team\/files\/(ask|offer|f[0-9a-f]{32}\/(approve|accept|close|received))$/, "person"],
  ["PUT", /^\/v1\/team\/files\/f[0-9a-f]{32}\/content$/, "person"],
];

export function routePolicy(method: string, pathname: string): RoutePolicy {
  return POLICIES.find(([m, path]) => m === method && path.test(pathname))?.[2] ?? "refused";
}

// ---------------------------------------------------------------- the read log

export type ReadKind = TeamRead["how"];

/** Records which of `ids` are other people's. Call it before the text goes out: if it can't be written, nothing is shown. */
export function logReads(db: Database, v: Viewer, how: ReadKind, ids: Iterable<string>, now: number): void {
  db.query(
    `INSERT INTO team_reads (at, reader, reader_node, owner, session_id, how)
     SELECT ?, ?, ?, s.owner, s.id, ? FROM sessions s WHERE s.id IN (SELECT value FROM json_each(?)) AND s.owner IS NOT ?`,
  ).run(now, v.person, v.node, how, JSON.stringify([...ids]), v.person);
}

// ---------------------------------------------------------------- what people do with it

const MAX_LISTED = 200;

export function teamInfo(db: Database, config: HubConfig, v: Viewer): TeamInfo {
  const shares = (where: string) =>
    db.query(`SELECT owner, project, shared_with, level, created_at, created_by_node FROM team_shares WHERE ${where} ORDER BY owner, project, shared_with`);
  return {
    person: v.person,
    people: Object.keys(config.team!.people).sort(),
    machines: [...config.team!.people[v.person]!.nodes].sort(),
    given: shares("owner = ?").all(v.person) as TeamShare[],
    received: shares("owner != ? AND owner IN (SELECT value FROM json_each(?)) AND shared_with IN (?, '*')").all(v.person, v.people, v.person) as TeamShare[],
    approvals: approvalsOf(db, config, v.person),
    files_waiting: teamFilesWaiting(db, v),
    hidden: (db.query("SELECT h.session_id FROM team_hidden h JOIN sessions s ON s.id = h.session_id WHERE s.owner = ? ORDER BY h.session_id").all(v.person) as { session_id: string }[]).map((r) => r.session_id),
  };
}

function object(body: unknown): Record<string, unknown> {
  return (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
}

function shareTarget(config: HubConfig, v: Viewer, b: Record<string, unknown>): { project: string; sharedWith: string } {
  if (typeof b.project !== "string" || !b.project.trim()) throw new RunError(400, "invalid_request", "project is the name hub shows as repo");
  const to = b.with;
  if (typeof to !== "string" || !to) throw new RunError(400, "invalid_request", "with is a person's name, or everyone");
  if (to === v.person) throw new RunError(400, "invalid_request", "that's you: your own machines see everything of yours already");
  if (to !== "everyone" && !Object.hasOwn(config.team!.people, to)) throw new RunError(404, "unknown_person", `nobody called "${to}" in hub.yaml team.people`);
  return { project: b.project, sharedWith: to === "everyone" ? EVERYONE : to };
}

/** Shares one of the viewer's own projects, past sessions included. `dry_run` says what that would cover and changes nothing. */
export function shareProject(db: Database, config: HubConfig, v: Viewer, body: unknown, now: number): TeamShareResponse {
  const b = object(body);
  const { project, sharedWith } = shareTarget(config, v, b);
  if (b.level !== "summary" && b.level !== "full") throw new RunError(400, "invalid_request", "level is summary or full");
  const covers = db.query("SELECT COUNT(*) AS n FROM sessions s WHERE owner = ? AND kind != 'guardian' AND EXISTS (SELECT 1 FROM team_session_projects p WHERE p.session_id = s.id AND p.project = ?)").get(v.person, project) as { n: number };
  // Projects are told apart by name only, so two folders of the same name are one project: show which these are.
  const folders = db
    .query("SELECT DISTINCT node || ':' || COALESCE(cwd_norm, cwd) AS f FROM sessions s WHERE owner = ? AND EXISTS (SELECT 1 FROM team_session_projects p WHERE p.session_id = s.id AND p.project = ?) AND COALESCE(cwd_norm, cwd) IS NOT NULL ORDER BY f LIMIT 50")
    .all(v.person, project) as { f: string }[];
  if (b.dry_run !== true) {
    db.query(
      `INSERT INTO team_shares (owner, project, shared_with, level, created_at, created_by_node) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (owner, project, shared_with) DO UPDATE SET level = excluded.level, created_at = excluded.created_at, created_by_node = excluded.created_by_node`,
    ).run(v.person, project, sharedWith, b.level, now, v.node);
  }
  return { project, shared_with: sharedWith, level: b.level, applied: b.dry_run !== true, sessions: covers.n, folders: folders.map((r) => r.f) };
}

export function unshareProject(db: Database, v: Viewer, body: unknown): { removed: number } {
  const b = object(body);
  if (typeof b.project !== "string" || !b.project) throw new RunError(400, "invalid_request", "project is missing");
  if (b.with !== undefined && typeof b.with !== "string") throw new RunError(400, "invalid_request", "with is a person's name, or everyone");
  // Someone who has left hub.yaml can still be taken off, so the name isn't checked.
  const to = b.with === undefined ? null : b.with === "everyone" ? EVERYONE : b.with;
  return { removed: db.query("DELETE FROM team_shares WHERE owner = ?1 AND project = ?2 AND (?3 IS NULL OR shared_with = ?3)").run(v.person, b.project, to).changes };
}

/** Keeps one of the viewer's own sessions private though its project is shared, or lifts that. */
export function hideSession(db: Database, v: Viewer, body: unknown, now: number): TeamHideResponse {
  const b = object(body);
  const id = typeof b.session_id === "string" ? b.session_id : "";
  if (!db.query("SELECT 1 FROM sessions WHERE id = ? AND owner = ?").get(id, v.person)) throw new RunError(404, "session_not_found", `no session ${id} of yours`);
  const hidden = b.hidden !== false;
  if (hidden) db.query("INSERT OR IGNORE INTO team_hidden (session_id, hidden_at) VALUES (?, ?)").run(id, now);
  else db.query("DELETE FROM team_hidden WHERE session_id = ?").run(id);
  return { session_id: id, hidden };
}

/** Who works on what, newest first: every main session the viewer may at least know of. No text. */
export function teamSessions(db: Database, v: Viewer, opts: { person?: string; project?: string; limit?: number }): TeamSession[] {
  const where = ["access > 0", "kind IN ('main', 'hub_run')"];
  const params: (string | number)[] = [];
  if (opts.person) {
    where.push("owner = ?");
    params.push(opts.person);
  }
  if (opts.project) {
    where.push("repo = ?");
    params.push(opts.project);
  }
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 30) || 30, 1), MAX_LISTED);
  const rows = db
    .query(
      `SELECT * FROM (SELECT s.id AS session_id, s.owner, s.repo, s.repo AS project, s.title, s.kind, s.node AS machine, s.harness, s.started_at, s.last_event_at, ${accessSql("s")} AS access FROM sessions s)
       WHERE ${where.join(" AND ")} ORDER BY last_event_at DESC, session_id LIMIT ${limit}`,
    )
    .all(...accessParams(v), ...params) as (Omit<TeamSession, "access"> & { repo: string | null; kind: string; access: number })[];
  return rows.map(({ repo: _, kind: __, access, ...r }) => ({ ...r, access: LEVELS[access] as ShareLevel }));
}

/**
 * Who read the viewer's sessions, newest first. Repeats of the same read are one line with a count, so that
 * searching over and over can't push an opened session off the page; `before` turns the page.
 */
export function readsOf(db: Database, v: Viewer, opts: { limit?: number; before?: number } = {}): TeamReadsResponse {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), MAX_LISTED);
  const rows = db
    .query(
      `SELECT * FROM (SELECT MAX(r.at) AS at, COUNT(*) AS times, r.reader, r.reader_node, r.session_id, s.title, r.how
         FROM team_reads r LEFT JOIN sessions s ON s.id = r.session_id WHERE r.owner = ?1 GROUP BY r.reader, r.reader_node, r.session_id, r.how)
       WHERE ?2 IS NULL OR at < ?2 ORDER BY at DESC, how, session_id LIMIT ?3`,
    )
    .all(v.person, opts.before ?? null, limit + 1) as TeamRead[];
  return { reads: rows.slice(0, limit), more: rows.length > limit };
}

/** The sessions among `ids` whose text the viewer may read now: a share can end while an answer is being made. */
export function stillReadable(db: Database, v: Viewer, ids: Iterable<string>): Set<string> {
  return new Set((db.query(`SELECT s.id FROM sessions s WHERE s.id IN (SELECT value FROM json_each(?)) AND ${READABLE}`).all(JSON.stringify([...ids]), ...accessParams(v)) as { id: string }[]).map((r) => r.id));
}
