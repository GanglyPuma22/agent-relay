/**
 * What the server can see for itself, kept as rows beside the nodes' own health reports (kind
 * "watch"; health.ts), so it reaches `hub health`, `hub status` and the owner's Telegram the same way:
 * - `hub:uploads`: new conversations refused because the server is short of disk (ingest.ts);
 * - `hub:backup:<name>`: a file a backup job touches when it succeeds is too old (`health.backups`).
 *   Hub makes no backup itself and never looks inside one: this only says when the job last said it worked;
 * - `<node>:online`: a machine named in `health.expect_online` hasn't been heard from;
 * - `<node>:checks`: a machine is online but doesn't answer its health check, so its results are old.
 * And a login that a node reported re-counted each time, since it gets closer while a machine sleeps.
 *
 * Nothing here can tell when the server itself is down: nobody is left to send.
 */
import type { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { expandPath } from "../agent/exec/harness.ts";
import { redactText } from "../agent/redact.ts";
import type { HubConfig } from "../config/schema.ts";
import { healthHarnesses, healthSettings, offerTimeoutMs, recountLogins, setWatch, type WatchRow } from "./health.ts";
import { SQLITE_FULL, unreadableVolume, type IngestStorageProblem } from "./ingest.ts";

const MIN = 60_000;
/** A problem has to last this long before it counts, and be gone this long before it's over: disk space near the limit goes back and forth. */
export const WATCH_DOWN_AFTER_MS = 2 * MIN;
export const WATCH_OK_AFTER_MS = 10 * MIN;
/** Agents report every 15 s: without a word for this long, one isn't being heard from any more. */
const HEARD_MS = MIN;
/** A machine has to be heard from this long to be back: one that comes and goes would send a message each time. */
export const ONLINE_AFTER_MS = 3 * MIN;
/** A longer gap between two looks means this machine itself was asleep or stuck: how long things have been quiet starts over. */
const GAP_MS = 2 * MIN;
/** An online node gets this long past the usual time to answer a check. */
export const CHECKS_OVERDUE_AFTER_MS = 30 * MIN;

export interface WatchDeps {
  /** Why new conversations are refused; undefined when they aren't, null while that isn't known. */
  uploads?: (now: number) => (IngestStorageProblem & { refused?: true }) | undefined | null;
  /** When a file last changed; undefined when it isn't there, null while that isn't known. */
  modifiedAt?: (path: string, now: number) => number | undefined | null;
}

/** A disk that hasn't answered for this long counts as gone. */
export const DISK_ANSWER_MS = 5 * MIN;
/** And from this long on, what was found before says nothing about now. Shorter than the time between two looks. */
const DISK_SLOW_MS = 20_000;

/**
 * Looks at a disk without waiting for it: a drive that has gone away can hold a look for good, and the server
 * answers everything else on the same thread. Each call says what the last look found (`found`), whether the
 * one under way is slow (`waiting`), has had no answer for a minute (`silent`: batches are refused) or has had no answer for too long (`stuck`), and starts the next, never two at a time.
 */
function inBackground<T>(look: () => Promise<T>): (now: number) => { found?: { is: T }; waiting: boolean; silent: boolean; stuck: boolean } {
  let found: { is: T } | undefined;
  let since: number | undefined;
  return (now) => {
    if (since === undefined) {
      since = now;
      void look()
        .then((is) => (found = { is }))
        .finally(() => (since = undefined));
    }
    return { found, waiting: now - since >= DISK_SLOW_MS, silent: now - since >= MIN, stuck: now - since >= DISK_ANSWER_MS };
  };
}

/** When files last changed. One whose disk stops answering keeps the time last seen, and gets old by itself. */
export function stampReader(look: (path: string) => Promise<number> = async (p) => (await stat(p)).mtimeMs): NonNullable<WatchDeps["modifiedAt"]> {
  const files = new Map<string, ReturnType<typeof inBackground<number | undefined>>>();
  return (path, now) => {
    const file = files.get(path) ?? inBackground(() => look(path).catch(() => undefined));
    files.set(path, file);
    const { found, stuck } = file(now);
    return found ? found.is : stuck ? undefined : null;
  };
}

/** Agents send a refused batch again every minute; without another refusal for this long, one that was taken shows it's over. */
const REFUSED_FOR_MS = 90_000;

/**
 * Whether new conversations are being saved: by the disk's free space, and by what came of the batches sent.
 * `before`: why one was refused, when that was the last thing known before this server started (refusedBefore).
 */
export function uploadsWatch(space: () => Promise<IngestStorageProblem | undefined>, before?: IngestStorageProblem): {
  look: NonNullable<WatchDeps["uploads"]>;
  /** For each batch that comes in: why it can't be taken, going by the last look. It never waits for a disk. */
  space: (now?: number) => IngestStorageProblem | undefined;
  /** The outcome of a batch: why SQLite couldn't take it, or undefined when it did. */
  ingested: (problem: IngestStorageProblem | undefined, now: number) => void;
} {
  const disk = inBackground(space);
  let refused: { problem: IngestStorageProblem; at: number; takenSince: boolean } | undefined = before && { problem: before, at: 0, takenSince: false };
  return {
    space: (now = Date.now()) => {
      const { found, silent } = disk(now);
      return silent || !found ? unreadableVolume("disk, which hasn't answered yet") : found.is;
    },
    ingested: (problem, now) => {
      if (problem) refused = { problem, at: now, takenSince: false };
      else if (refused) refused.takenSince = true;
    },
    look: (now) => {
      const { found, waiting, stuck } = disk(now);
      if (refused?.takenSince && now - refused.at >= REFUSED_FOR_MS) refused = undefined;
      const spaceNow = stuck ? unreadableVolume("disk, which doesn't answer") : waiting ? undefined : found?.is;
      const problem = spaceNow ?? refused?.problem;
      // Whatever else is wrong, that SQLite refused one stays known (refusedBefore).
      return problem ? { ...problem, ...(refused ? { refused: true as const } : {}) } : found && !waiting ? undefined : null;
    },
  };
}

/**
 * For when Hub can't write to its own database, where every other alert is kept. Told once, after a few looks in a
 * row that failed, and again only after one that worked. Call it after each look, with what went wrong.
 */
export function databaseAlarm(send: ((text: string) => Promise<void>) | null): (error?: Error) => Promise<void> {
  let failed = 0;
  let told = false;
  return async (error) => {
    if (!error) {
      failed = 0;
      told = false;
      return;
    }
    if (++failed < 4 || told || !send) return;
    told = true;
    await send(`hub health: Hub can't write to its own database, so nothing new is saved and other alerts may not come: ${redactText(error.message)}`).catch(() => (told = false));
  };
}

function hours(ms: number): string {
  const h = ms / (60 * MIN);
  return h < 2 ? `${Math.round(ms / MIN)} min` : h < 48 ? `${Math.floor(h)} h` : `${Math.floor(h / 24)} days`;
}

/** `unknown`: nothing to say now; what's stored stands. */
type Look = Omit<WatchRow, "state"> & { state: WatchRow["state"] | "unknown"; settle: { down: number; ok: number } };

/** The refusal by SQLite that `hub:uploads` was last down for (beside other reasons), if it still is. */
export function refusedBefore(db: Database): IngestStorageProblem | undefined {
  const r = db.query("SELECT json_extract(detail_json, '$.refused') AS refused FROM health_targets WHERE target = 'hub:uploads' AND state = 'down'").get() as { refused: number | null } | null;
  return r?.refused ? SQLITE_FULL : undefined;
}

/** Holds what a restart may forget: how long each thing has looked the way it does. */
export class Watcher {
  private readonly seen = new Map<string, { down: boolean; since: number }>();
  /** Since when this has been looking without a gap. */
  private awakeSince: number;
  private lastTick: number;
  private readonly modifiedAt: NonNullable<WatchDeps["modifiedAt"]>;

  constructor(
    private readonly db: Database,
    private readonly config: () => HubConfig,
    private readonly deps: WatchDeps,
    now: number,
  ) {
    this.awakeSince = this.lastTick = now;
    this.modifiedAt = deps.modifiedAt ?? stampReader();
  }

  /** One look at everything; called every 30 s. */
  tick(now: number): void {
    const config = this.config();
    if (Math.abs(now - this.lastTick) > GAP_MS) {
      this.awakeSince = now;
      this.seen.clear();
    }
    this.lastTick = now;
    for (const row of this.rows(config, now)) {
      if (row.state === "unknown") {
        // Not seen to be fine, or late, without a break (it slept): that starts over.
        this.seen.delete(row.target);
        continue;
      }
      const { settle, ...rest } = row;
      const down = row.state === "down";
      const seen = this.seen.get(row.target);
      if (!seen || seen.down !== down) this.seen.set(row.target, { down, since: now });
      const lasted = now - (this.seen.get(row.target)!.since);
      setWatch(this.db, { ...rest, state: row.state }, now, lasted >= (down ? settle.down : settle.ok));
    }
    recountLogins(this.db, config, now);
  }

  private rows(config: HubConfig, now: number): Look[] {
    const s = healthSettings(config);
    const out: Look[] = [];

    if (this.deps.uploads) {
      const problem = this.deps.uploads(now);
      out.push({
        target: "hub:uploads",
        node: "hub",
        state: problem === null ? "unknown" : problem ? "down" : "ok",
        reason: problem?.message ?? null,
        detail: problem?.refused ? { refused: true } : {},
        settle: { down: WATCH_DOWN_AFTER_MS, ok: WATCH_OK_AFTER_MS },
      });
    }

    for (const b of config.health?.backups ?? []) {
      const at = this.modifiedAt(expandPath(b.stamp), now);
      const old = at === undefined || at === null || now - at > s.backupMaxAgeMs(b);
      out.push({
        target: `hub:backup:${b.name}`,
        node: "hub",
        state: at === null ? "unknown" : old ? "down" : "ok",
        reason: !old || at === null ? null : at === undefined ? `no sign it ever finished (${b.stamp} isn't there)` : `last finished ${hours(now - at)} ago`,
        detail: { last_finished_at: at ?? null },
        settle: { down: WATCH_DOWN_AFTER_MS, ok: 0 },
      });
    }

    const lastSeen = new Map(
      (this.db.query("SELECT name, last_seen_at FROM nodes WHERE revoked_at IS NULL").all() as { name: string; last_seen_at: number | null }[]).map((r) => [r.name, r.last_seen_at]),
    );
    for (const node of config.health?.expect_online ?? []) {
      const last = lastSeen.get(node) ?? null;
      // While the server was down or asleep nobody could be heard.
      const quiet = now - Math.max(last ?? 0, this.awakeSince);
      const gone = quiet > s.offlineAfterMs;
      out.push({
        target: `${node}:online`,
        node,
        // Between the two it's neither: leave what's there.
        state: gone ? "down" : last !== null && now - last <= Math.min(config.auth.online_after_seconds * 1000, HEARD_MS) ? "ok" : "unknown",
        reason: gone ? (last === null ? "never heard from" : `not heard from for ${hours(now - last)}`) : null,
        detail: { last_seen_at: last },
        settle: { down: 0, ok: ONLINE_AFTER_MS },
      });
    }

    if (s.enabled) {
      const checked = new Map(
        (this.db.query("SELECT node, last_check_at, offered_at FROM health_schedule").all() as { node: string; last_check_at: number | null; offered_at: number | null }[]).map((r) => [r.node, r]),
      );
      for (const node of Object.keys(config.nodes)) {
        const last = lastSeen.get(node) ?? null;
        const online = last !== null && now - last <= Math.min(config.auth.online_after_seconds * 1000, HEARD_MS);
        const row = checked.get(node);
        const check = row?.last_check_at ?? null;
        // Never answered: late as soon as it was asked, and told if that lasts.
        const late = check === null ? (row?.offered_at ?? null) !== null : now - check > s.intervalMs + offerTimeoutMs(healthHarnesses(config, node).length, s.canaryTimeoutSeconds);
        const overdue = online && late;
        out.push({
          target: `${node}:checks`,
          node,
          state: overdue ? "down" : online ? "ok" : "unknown",
          reason: !overdue ? null : check === null ? "online, but it has never answered one; restart or update hub's agent there" : `online, but its last health check was ${hours(now - check)} ago, so its other results are old; restart hub's agent there`,
          detail: {},
          // From when it's seen online and late: a machine that just woke up is late, and answers within minutes.
          settle: { down: CHECKS_OVERDUE_AFTER_MS, ok: 0 },
          onlyProblems: true,
        });
      }
    }
    return out;
  }
}
