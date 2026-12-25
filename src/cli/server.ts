import { refreshManagedSkillsQuietly } from "../shared/managed-skills.ts";
import { platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig } from "../config/load.ts";
import { openDb } from "../server/db.ts";
import { createServer } from "../server/http.ts";
import { createIngestStorageLook, createStorageRoom } from "../server/ingest.ts";
import { pruneExpiredFiles } from "../server/file-inbox.ts";
import { sweepTeamFiles } from "../server/team-files.ts";
import { installLinuxServer } from "../server/install.ts";
import { STALE_TEMP_MS, migrateServerDb, sweepPayloads } from "../server/file-inbox-store.ts";
import { startQueryLog } from "../server/query-log.ts";
import { OwnerChannel } from "../server/owner-telegram.ts";
import { flushHealthNotices } from "../server/health.ts";
import { flushDroppedNotices } from "../server/dropped.ts";
import { expireQueued, ownerSettings, refuseOwnerQuestions } from "../server/runs.ts";
import { loadSecrets } from "../server/secrets.ts";
import { buildServices } from "../server/services.ts";
import { personOf, samePerson } from "../server/team.ts";
import { databaseAlarm, refusedBefore, uploadsWatch, Watcher } from "../server/watch.ts";
import { configDir, dataDir, privateDataDir } from "../shared/paths.ts";
import { latestCheckPath, weeklyModelCheck } from "./models.ts";

const USAGE = `usage: hub server [--config <path>] [--data <dir>] [--listen <host:port>]
       hub server install [--now]`;

function splitListen(spec: string): [string, string] {
  const idx = spec.lastIndexOf(":");
  if (idx === -1) return ["127.0.0.1", spec];
  return [spec.slice(0, idx) || "127.0.0.1", spec.slice(idx + 1)];
}

function runInstall(args: string[]): number {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: hub server install [--now]");
    return 0;
  }
  if (platform() !== "linux") {
    console.error("hub server install is linux-only");
    return 1;
  }
  const now = args.includes("--now");
  const result = installLinuxServer({ now });
  console.log(`wrote ${result.path}`);
  for (const cmd of result.commands) console.log(now ? `ran: ${cmd}` : cmd);
  return 0;
}

/** `hub server [--config <path>] [--data <dir>] [--listen <host:port>]` — runs until SIGINT/SIGTERM. */
export async function run(args: string[]): Promise<number> {
  if (args[0] === "install") return runInstall(args.slice(1));
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      data: { type: "string" },
      listen: { type: "string" },
    },
    strict: true,
  });
  const configPath = values.config ?? join(configDir(), "hub.yaml");
  const dataPath = values.data ?? dataDir();

  let loaded: ReturnType<typeof loadConfig>;
  try {
    loaded = loadConfig(configPath);
  } catch (err) {
    if (err instanceof ConfigError) {
      for (const issue of err.issues) console.error(issue);
    } else {
      console.error(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }

  const [hostname, portStr] = splitListen(values.listen ?? loaded.config.services.hub.listen);
  const port = Number(portStr);
  if (!Number.isFinite(port)) {
    console.error(`invalid --listen/services.hub.listen port: ${portStr}`);
    return 1;
  }

  privateDataDir(dataPath);
  const db = openDb(join(dataPath, "hub.sqlite"));
  const fileInboxDir = join(dataPath, "file-inbox");
  migrateServerDb(db, fileInboxDir);
  try {
    const { removed } = sweepPayloads(db, fileInboxDir);
    if (removed) console.error(`hub file inbox: removed ${removed} orphaned payload file(s)`);
  } catch {
    console.error("hub file inbox payload sweep failed");
  }
  const teamFilesDir = join(dataPath, "team-files");
  try {
    sweepTeamFiles(db, teamFilesDir);
  } catch {
    console.error("hub team files sweep failed");
  }
  const pruneFiles = () => {
    try {
      sweepTeamFiles(db, teamFilesDir, STALE_TEMP_MS);
      pruneExpiredFiles(db, Date.now(), fileInboxDir);
      // Retries payloads a receipt or cancel could not delete, and drops abandoned upload temp files.
      sweepPayloads(db, fileInboxDir, STALE_TEMP_MS);
    } catch {
      console.error("hub file inbox cleanup failed");
    }
  };
  // A server deploy restarts this process on the new build: rewrite this machine's installed skills.
  refreshManagedSkillsQuietly((level, msg) => (level === "error" ? console.error(msg) : console.log(msg)), { examples: false });
  const distDir = join(dataPath, "dist");
  const secrets = loadSecrets(loaded.config.secrets?.env_files ?? []);
  const services = buildServices(db, loaded.config, secrets);
  for (const w of services.warnings) console.error(w);

  // The owner's channel is on only with its bot token. Without one the block is dropped, so every
  // part of the server (not just the channel) behaves as if it had never been configured.
  let config = loaded.config;
  pruneFiles();
  let ownerChannel: OwnerChannel | undefined;
  const owner = ownerSettings(config);
  if (owner) {
    const token = secrets.get(owner.tokenSecret);
    if (token) {
      ownerChannel = new OwnerChannel({ db, config: () => config, token, chatId: owner.chatId, log: (m) => console.error(m) });
    } else {
      console.error(`rules.approvals.owner.telegram is set but the secret ${owner.tokenSecret} is missing or empty: the owner's channel is off`);
      const approvals = { ...config.rules!.approvals!, owner: undefined };
      config = { ...config, rules: { ...config.rules!, approvals } };
    }
  }

  // Nobody could answer a question left open for the owner while their channel is off.
  if (!ownerChannel) {
    const refused = refuseOwnerQuestions(db, Date.now());
    if (refused > 0) console.error(`owner's channel is off: refused ${refused} open question${refused === 1 ? "" : "s"} waiting on the owner`);
  }

  const uploads = uploadsWatch(createIngestStorageLook(dataPath, config.services.hub), refusedBefore(db));
  uploads.space(); // the first look, so there is an answer once the first batch comes
  const queryLog = startQueryLog(dataPath, config.query_log, config.redact?.extra_patterns);
  const server = createServer({
    db,
    config,
    queryLog,
    configVersion: loaded.version,
    distDir,
    fileInboxDir,
    teamFilesDir,
    fileInboxServerRoom: createStorageRoom(dataPath, config.services.hub),
    checkIngestStorage: () => uploads.space(),
    onIngest: uploads.ingested,
    port,
    hostname,
    retrieve: services.retrieve,
    ask: services.ask,
    askMaxPerMinute: services.askMaxPerMinute,
    embedStatus: services.embedStatus,
    classifier: services.classifier,
    modelCalls: () => services.providers.view(),
  });
  console.log(
    `hub server listening on http://${hostname}:${server.port} (config_version=${loaded.version}, ` +
      `semantic=${services.embedQueue ? "on" : "off"}, ask=${services.ask ? "on" : "off"}, ` +
      `router=${services.classifier?.name ?? "off"}, owner=${ownerChannel ? "on" : "off"}${config.team ? `, team=${Object.keys(config.team.people).length} people` : ""})`,
  );
  const nobodys = config.team ? Object.keys(config.nodes).filter((n) => !personOf(config, n)) : [];
  if (nobodys.length) console.error(`team: ${nobodys.join(", ")} belong${nobodys.length === 1 ? "s" : ""} to nobody in team.people, so what ${nobodys.length === 1 ? "it ships" : "they ship"} is hidden from everyone`);
  const between = (config.file_inbox?.allow ?? []).filter((r) => !samePerson(config, r.from, r.to)).map((r) => `${r.from} to ${r.to}`);
  if (between.length) console.error(`team: files go only between one person's machines, so these file_inbox routes do nothing: ${between.join(", ")}`);
  ownerChannel?.start();
  if (ownerChannel) services.providers.tell = (text) => ownerChannel!.sendNote(text);
  const embedding = new AbortController();
  const embedLoop = services.embedQueue?.run(embedding.signal);
  const inboxCleanup = setInterval(pruneFiles, 60_000).unref();
  // Runs nobody started in time are dropped even while their node stays away, and the owner is told.
  let tellingDropped = false;
  const queueExpiry = setInterval(() => {
    try {
      const dropped = expireQueued(db, config, Date.now());
      if (dropped.length) console.error(`hub runs: dropped ${dropped.join(", ")} (not started within rules.queue_expiry_hours)`);
    } catch {
      console.error("hub runs: dropping expired runs failed");
    }
    if (tellingDropped) return;
    tellingDropped = true;
    flushDroppedNotices(db, config, ownerChannel ? (text) => ownerChannel!.sendNote(text) : null, (m) => console.error(m))
      .catch(() => console.error("hub runs: the notice about dropped runs failed"))
      .finally(() => (tellingDropped = false));
  }, 60_000).unref();
  // Health changes (a target down, or back) go to the owner's channel once each.
  let flushing = false;
  let alarm: ReturnType<typeof databaseAlarm> | undefined;
  // What the server sees for itself goes the same way.
  const watcher = new Watcher(db, () => config, { uploads: uploads.look }, Date.now());
  const healthNotices = setInterval(() => {
    const send = ownerChannel ? (text: string) => ownerChannel!.sendNote(text) : null;
    alarm ??= databaseAlarm(config.health?.notify === false ? null : send);
    try {
      watcher.tick(Date.now());
      void alarm();
    } catch (err) {
      console.error(`health watch failed: ${(err as Error).message}`);
      void alarm(err as Error);
    }
    if (flushing) return;
    flushing = true;
    flushHealthNotices(db, config, send, (m) => console.error(m))
      .catch(() => console.error("health notices failed"))
      .finally(() => (flushing = false));
  }, 30_000).unref();
  // Once a week: is a newer model out for something hub uses? The owner is told; hub never switches.
  const checkWeekly = weeklyModelCheck({ config, secrets, path: latestCheckPath(dataPath), send: ownerChannel ? (text) => ownerChannel!.sendNote(text) : null, log: (m) => console.error(m) });
  const modelCheck = setInterval(() => void checkWeekly(), 10 * 60_000).unref();

  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(inboxCleanup);
      clearInterval(queueExpiry);
      clearInterval(healthNotices);
      clearInterval(modelCheck);
      embedding.abort();
      void ownerChannel?.stop();
      server.stop(true);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await queryLog?.close();
  await embedLoop;
  return 0;
}
