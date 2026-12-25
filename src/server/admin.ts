import type { Database } from "bun:sqlite";
import type { Scope } from "../shared/api.ts";
import { newEnrollCode, sha256hex, type NodeRow } from "./auth.ts";

/**
 * Admin operations. These run against the DB file directly (no HTTP
 * endpoint) because `hub admin …` is local-only by design — it's only
 * ever run on the server's own disk.
 */

export interface EnrollCodeResult {
  code: string;
  expiresAt: number;
}

/** Issues a one-time enroll code bound to `nodeName`, valid for `ttlMinutes`. */
export function createEnrollCode(
  db: Database,
  nodeName: string,
  scopes: Scope[],
  ttlMinutes: number,
  now: number = Date.now(),
): EnrollCodeResult {
  const code = newEnrollCode();
  const codeHash = sha256hex(code);
  const expiresAt = now + ttlMinutes * 60_000;
  db.query(
    `INSERT INTO enroll_codes (code_hash, node_name, scopes, created_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  ).run(codeHash, nodeName, scopes.join(","), now, expiresAt);
  return { code, expiresAt };
}

/** Revokes a node's token. Returns false if the node doesn't exist or is already revoked. */
export function revokeNode(db: Database, nodeName: string, now: number = Date.now()): boolean {
  const result = db
    .query("UPDATE nodes SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL")
    .run(now, nodeName);
  return result.changes > 0;
}

/** Lists all enrolled nodes (revoked or not). */
export function listNodes(db: Database): NodeRow[] {
  return db.query("SELECT * FROM nodes ORDER BY name").all() as NodeRow[];
}
