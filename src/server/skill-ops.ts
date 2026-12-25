/** Durable, deterministic jobs. These never create a run or call a model. */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { HubConfig } from "../config/schema.ts";
import type { SkillOperationInput, SkillOperationResult, SkillOperationSpec, SkillOperationView } from "../shared/skill-ops.ts";
import { RunError } from "./runs.ts";

export const SKILL_OPERATION_MAX_BYTES = 32 * 1024 * 1024;
const LEASE_MS = 120_000;
const inputSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{7,99}$/),
  node: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  target: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}:[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  action: z.enum(["inventory", "inspect", "history", "apply", "rollback"]),
  worker_digest: z.string().regex(/^[a-f0-9]{64}$/),
  // Keep the JSON record verbatim: z.record reconstructs it and drops __proto__ keys,
  // which would otherwise collapse distinct operation payloads onto one identity.
  request: z.custom<Record<string, unknown>>((value) => value !== null && typeof value === "object" && !Array.isArray(value)),
}).strict();
const resultSchema = z.object({
  ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional(), indeterminate: z.boolean().optional(),
}).strict();

interface OperationRow {
  id: string;
  node: string;
  requester: string;
  input_json: string;
  state: SkillOperationView["state"];
  response_json: string | null;
  created_at: number;
  finished_at: number | null;
}

/** JSON object order does not change an operation's identity; array order does. */
function canonicalJson(value: unknown): string {
  const sort = (v: unknown, depth: number): unknown => {
    if (depth > 128) throw new RunError(400, "invalid_request", "skill operation JSON is too deeply nested");
    if (Array.isArray(v)) return v.map((entry) => sort(entry, depth + 1));
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map((key) => [key, sort((v as Record<string, unknown>)[key], depth + 1)]));
    }
    return v;
  };
  const json = JSON.stringify(sort(value, 0));
  if (Buffer.byteLength(json) > SKILL_OPERATION_MAX_BYTES) throw new RunError(413, "payload_too_large", "skill operation exceeds 32 MiB");
  return json;
}

/** Bound streamed requests too, not just client-supplied Content-Length. */
export async function readSkillOperationJson(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length")) > SKILL_OPERATION_MAX_BYTES) {
    throw new RunError(413, "payload_too_large", "skill operation exceeds 32 MiB");
  }
  if (!req.body) throw new RunError(400, "invalid_request", "expected JSON object");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > SKILL_OPERATION_MAX_BYTES) {
        await reader.cancel();
        throw new RunError(413, "payload_too_large", "skill operation exceeds 32 MiB");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch (error) {
    if (error instanceof RunError) throw error;
    throw new RunError(400, "invalid_request", "expected valid JSON");
  } finally {
    reader.releaseLock();
  }
}

function row(db: Database, id: string): OperationRow | null {
  return db.query("SELECT * FROM skill_operations WHERE id = ?").get(id) as OperationRow | null;
}
function spec(r: OperationRow): SkillOperationSpec {
  return { ...JSON.parse(r.input_json) as SkillOperationInput, requester: r.requester };
}
function view(r: OperationRow): SkillOperationView {
  return { ...spec(r), state: r.state, response: r.response_json === null ? null : JSON.parse(r.response_json), created_at: r.created_at, finished_at: r.finished_at };
}

export function createSkillOperation(db: Database, config: HubConfig, requester: string, body: unknown, now: number): SkillOperationView {
  const parsed = inputSchema.safeParse(body);
  if (!parsed.success) throw new RunError(400, "invalid_request", "invalid skill operation envelope");
  const input = parsed.data;
  if (input.target.split(":")[0] !== input.node) throw new RunError(400, "invalid_request", "target must belong to destination node");
  const inputJson = canonicalJson(input);
  return db.transaction(() => {
    const existing = row(db, input.id);
    if (existing) {
      if (existing.requester !== requester || existing.input_json !== inputJson) {
        throw new RunError(409, "skill_operation_conflict", "operation ID already belongs to a different request");
      }
      return view(existing);
    }
    const enrolled = db.query("SELECT name FROM nodes WHERE name = ? AND enrolled_at IS NOT NULL AND revoked_at IS NULL").get(input.node);
    if (!Object.hasOwn(config.nodes, input.node) || !enrolled) throw new RunError(400, "invalid_request", "destination node must be configured and enrolled");
    db.query("INSERT INTO skill_operations (id, node, requester, input_json, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)")
      .run(input.id, input.node, requester, inputJson, now);
    return view(row(db, input.id)!);
  })();
}

/** HTTP layer already requires dispatch or claim scope; the row is private to its two parties. */
export function getSkillOperation(db: Database, caller: string, id: string): SkillOperationView {
  const r = row(db, id);
  if (!r || (r.requester !== caller && r.node !== caller)) throw new RunError(404, "skill_operation_not_found", "no skill operation for this node");
  return view(r);
}

export function claimSkillOperation(db: Database, config: HubConfig, node: string, now: number): SkillOperationSpec | null {
  if (!Object.hasOwn(config.nodes, node)) return null;
  // Off in team mode. What was queued before stays where it is.
  if (config.team) return null;
  const r = db.query(`UPDATE skill_operations SET state = 'claimed', lease_until = ?
    WHERE id = (SELECT id FROM skill_operations WHERE node = ?
      AND (state = 'queued' OR (state = 'claimed' AND lease_until <= ?))
      ORDER BY created_at, id LIMIT 1) RETURNING *`).get(now + LEASE_MS, node, now) as OperationRow | null;
  return r ? spec(r) : null;
}

export function finishSkillOperation(db: Database, node: string, id: string, body: unknown, now: number): SkillOperationView {
  return db.transaction(() => {
    const r = row(db, id);
    if (!r || r.node !== node) throw new RunError(404, "skill_operation_not_found", "no skill operation for this node");
    const parsed = resultSchema.safeParse(body);
    if (!parsed.success) throw new RunError(400, "invalid_request", "invalid skill operation result");
    const result: SkillOperationResult = parsed.data;
    const responseJson = canonicalJson(result);
    if (r.state === "succeeded" || r.state === "failed") {
      if (r.response_json !== responseJson) throw new RunError(409, "skill_operation_conflict", "terminal result cannot change");
      return view(r);
    }
    if (r.state !== "claimed") throw new RunError(409, "skill_operation_not_claimed", "operation must be claimed before finish");
    db.query("UPDATE skill_operations SET state = ?, response_json = ?, finished_at = ?, lease_until = NULL WHERE id = ?")
      .run(result.ok ? "succeeded" : "failed", responseJson, now, id);
    return view(row(db, id)!);
  })();
}
