import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Scope } from "../shared/api.ts";
import { jsonResponse } from "./respond.ts";

/** Crockford base32: excludes I, L, O, U (and lowercase) to avoid ambiguity. */
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A one-time enrollment code, e.g. "XVQ2-9K3M-7RTZ" (60 random bits, grouped for readability). */
export function newEnrollCode(): string {
  const raw = crypto.getRandomValues(new Uint8Array(8)); // 64 bits, top 60 used
  let bits = 0n;
  for (const byte of raw) bits = (bits << 8n) | BigInt(byte);
  bits >>= 4n; // keep the top 60 bits

  let chars = "";
  for (let i = 11; i >= 0; i--) {
    const idx = Number((bits >> BigInt(i * 5)) & 0x1fn);
    chars += CROCKFORD_ALPHABET[idx];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/**
 * Canonical form of a typed enroll code: uppercase, separators dropped,
 * Crockford look-alikes mapped (O→0, I/L→1), regrouped as XXXX-XXXX-XXXX.
 */
export function normalizeEnrollCode(input: string): string {
  const chars = input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (chars.length !== 12) return chars;
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/** A node's bearer token: "hub_" + 256 random bits, base64url. */
export function newToken(): string {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return "hub_" + Buffer.from(raw).toString("base64url");
}

export function sha256hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function isLoopback(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

/** Minimal shape of Bun.Server we need, so tests can pass a stub. */
export interface RequestIpSource {
  requestIP(req: Request): { address: string } | null;
}

/**
 * The socket's IP, unless it's loopback (i.e. we're behind `tailscale
 * serve`/a local reverse proxy) and an X-Forwarded-For header is present,
 * in which case the LAST XFF entry is used: proxies append the address they
 * saw, so earlier entries are client-controlled and can be spoofed.
 */
export function clientIp(req: Request, server: RequestIpSource): string {
  const socketIp = server.requestIP(req)?.address ?? "";
  const xff = req.headers.get("x-forwarded-for");
  if (isLoopback(socketIp) && xff) {
    return (xff.split(",").at(-1) ?? "").trim();
  }
  return socketIp;
}

export interface NodeRow {
  name: string;
  os: string;
  hostname: string | null;
  token_hash: string;
  scopes: string;
  tailnet_ip: string | null;
  enrolled_at: number | null;
  last_seen_at: number | null;
  agent_version: string | null;
  revoked_at: number | null;
}

export type AuthResult = { ok: true; node: NodeRow } | { ok: false; response: Response };

/**
 * Verifies the bearer token, the IP binding (if the node has a recorded
 * non-loopback tailnet_ip), and (if given) a required scope.
 */
export function authenticate(
  db: Database,
  req: Request,
  ip: string,
  requiredScope?: Scope,
): AuthResult {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) {
    return { ok: false, response: jsonResponse(401, { error: "missing_token" }) };
  }
  const tokenHash = sha256hex(match[1]!);
  const node = db
    .query("SELECT * FROM nodes WHERE token_hash = ? AND revoked_at IS NULL")
    .get(tokenHash) as NodeRow | null;
  if (!node) {
    return { ok: false, response: jsonResponse(401, { error: "token_rejected" }) };
  }
  if (node.tailnet_ip && !isLoopback(node.tailnet_ip) && node.tailnet_ip !== ip) {
    return { ok: false, response: jsonResponse(403, { error: "ip_mismatch" }) };
  }
  if (requiredScope) {
    const scopes = node.scopes.split(",").map((s) => s.trim());
    if (!scopes.includes(requiredScope)) {
      return {
        ok: false,
        response: jsonResponse(403, { error: "missing_scope", scope: requiredScope }),
      };
    }
  }
  return { ok: true, node };
}
