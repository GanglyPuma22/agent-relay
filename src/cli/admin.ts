import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/load.ts";
import { createEnrollCode, listNodes, revokeNode } from "../server/admin.ts";
import { openDb } from "../server/db.ts";
import { createPinCode } from "../server/team-approvals.ts";
import { migrateServerDb } from "../server/file-inbox-store.ts";
import type { Scope } from "../shared/api.ts";
import { configDir, dataDir } from "../shared/paths.ts";
import * as storedSecrets from "./stored-secrets.ts";

const USAGE = `usage: hub admin enroll <node> [--scopes ingest,claim,search,dispatch] [--config <path>] [--data <dir>]
       hub admin revoke <node> [--data <dir>]
       hub admin nodes [--json] [--data <dir>]
       hub admin secrets scan|clean [--help]
       hub admin team-code <person> [--config <path>] [--data <dir>]   lets them choose their PIN
       hub admin service-scopes <worker> --service <target> [--config <path>] [--data <dir>]`;

const VALID_SCOPES: Scope[] = ["ingest", "claim", "search", "dispatch"];

function openAdminDb(dataPath: string): Database {
  const db = openDb(join(dataPath, "hub.sqlite"));
  migrateServerDb(db, join(dataPath, "file-inbox"));
  return db;
}

function enrollAdmin(args: string[]): number {
  const { positionals, values } = parseArgs({
    args,
    options: {
      scopes: { type: "string", default: "ingest,claim,search,dispatch" },
      config: { type: "string" },
      data: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const nodeName = positionals[0];
  if (!nodeName) {
    console.error(USAGE);
    return 2;
  }
  const scopes = values.scopes!.split(",").map((s) => s.trim()) as Scope[];
  for (const s of scopes) {
    if (!VALID_SCOPES.includes(s)) {
      console.error(`invalid scope: "${s}" (valid: ${VALID_SCOPES.join(", ")})`);
      return 2;
    }
  }

  const configPath = values.config ?? join(configDir(), "hub.yaml");
  const dataPath = values.data ?? dataDir();
  let hubUrl = "http://127.0.0.1:7440";
  let ttlMinutes = 10;
  try {
    const { config } = loadConfig(configPath);
    hubUrl = config.services.hub.url;
    ttlMinutes = config.auth.enroll_code_ttl_minutes;
    if (!config.nodes[nodeName]) {
      console.error(`warning: "${nodeName}" is not listed under nodes: in ${configPath}`);
    }
  } catch (err) {
    console.error(`warning: could not read ${configPath} (${(err as Error).message}); using defaults`);
  }

  const db = openAdminDb(dataPath);
  const { code, expiresAt } = createEnrollCode(db, nodeName, scopes, ttlMinutes);
  console.log(`code: ${code}`);
  console.log(`expires: ${new Date(expiresAt).toISOString()}`);
  console.log(`run on ${nodeName}: hub enroll --code ${code} --server ${hubUrl}`);
  return 0;
}

function revoke(args: string[]): number {
  const { positionals, values } = parseArgs({
    args,
    options: { data: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const nodeName = positionals[0];
  if (!nodeName) {
    console.error(USAGE);
    return 2;
  }
  const db = openAdminDb(values.data ?? dataDir());
  const ok = revokeNode(db, nodeName);
  console.log(ok ? `revoked ${nodeName}` : `${nodeName} not found or already revoked`);
  return 0;
}

function nodes(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean", default: false }, data: { type: "string" } },
    strict: true,
  });
  const db = openAdminDb(values.data ?? dataDir());
  const rows = listNodes(db);
  if (values.json) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  for (const n of rows) {
    console.log(`${n.name}\t${n.os}\t${n.revoked_at ? "revoked" : "active"}`);
  }
  return 0;
}

/** Local-only administration: no bridge endpoint and no token rotation. */
function serviceScopes(args: string[]): number {
  const {positionals, values} = parseArgs({args, options:{service:{type:"string"},config:{type:"string"},data:{type:"string"}},allowPositionals:true,strict:true});
  const worker=positionals[0], service=values.service;
  if (positionals.length!==1 || !worker || !service) {console.error(USAGE);return 2;}
  const {config}=loadConfig(values.config ?? join(configDir(),"hub.yaml"));
  if (config.service_targets?.[service]?.worker!==worker) {console.error("worker must match the registered service target");return 2;}
  const db=openAdminDb(values.data ?? dataDir());
  try {
    return db.transaction(()=>{
      const row=db.query("SELECT scopes FROM nodes WHERE name=? AND revoked_at IS NULL").get(worker) as {scopes:string}|null;
      if (!row) {console.error("active worker token not found");return 2;}
      const scopes=[...new Set([...row.scopes.split(",").map(s=>s.trim()).filter(Boolean),`service:${service}:claim`,`service:${service}:respond`])];
      db.query("UPDATE nodes SET scopes=? WHERE name=?").run(scopes.join(","),worker);
      console.log(`${worker}: ${scopes.join(",")} (existing token unchanged)`);
      return 0;
    })();
  } finally {db.close();}
}

/** A one-time code for `hub team pin`. */
function teamCode(args: string[]): number {
  const { positionals, values } = parseArgs({ args, options: { config: { type: "string" }, data: { type: "string" } }, allowPositionals: true, strict: true });
  const [person, ...extra] = positionals;
  if (!person || extra.length) {
    console.error(USAGE);
    return 2;
  }
  const { config } = loadConfig(values.config ?? join(configDir(), "hub.yaml"));
  if (!Object.hasOwn(config.team?.people ?? {}, person)) {
    console.error(`nobody called "${person}" in hub.yaml team.people`);
    return 2;
  }
  if (config.team!.approvals !== "pin") console.error("note: hub.yaml has no team.approvals: pin, so a PIN does nothing yet");
  const { code, expiresAt } = createPinCode(openAdminDb(values.data ?? dataDir()), person, Date.now());
  console.log(`code: ${code}\nexpires: ${new Date(expiresAt).toISOString()}`);
  console.log(`Give it to ${person} yourself, not through an agent. They run this in their own terminal: hub team pin`);
  return 0;
}

/** `hub admin enroll|revoke|nodes|secrets|team-code` */
export function run(args: string[]): number {
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(USAGE);
    return sub ? 0 : 2;
  }
  if (sub === "service-scopes") return serviceScopes(rest);
  if (sub === "team-code") return teamCode(rest);
  if (sub === "secrets") return storedSecrets.run(rest);
  if (sub === "enroll") return enrollAdmin(rest);
  if (sub === "revoke") return revoke(rest);
  if (sub === "nodes") return nodes(rest);
  console.error(USAGE);
  return 2;
}
