import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import { authenticate } from "./auth.ts";
import { jsonResponse } from "./respond.ts";

interface ServiceRequest {
  id: string; service: string; requester_node: string; environment: string;
  session_ref: string | null; run_ref: string | null; prompt: string;
  state: "queued" | "claimed" | "answered" | "delivered" | "expired";
  created_at: number; updated_at: number; expires_at: number;
  claimed_at: number | null; lease_until: number | null; claim_token: string | null;
  response: string | null; answered_at: number | null; delivered_at: number | null;
}
const LEASE_MS = 10 * 60_000;
const TTL_MS = 24 * 60 * 60_000;
function view(row: ServiceRequest) {
  const { claim_token, ...publicRow } = row;
  return publicRow;
}

/** Workers have two exact-service capabilities, not run-write or cross-service access. */
export async function handleServiceRequest(req: Request, ip: string,
  ctx: { db: Database; config: HubConfig; now: () => number }, service: string, id?: string, action?: string,
) {
  const registration = ctx.config.service_targets?.[service];
  const reply = (status: number, body: unknown) => ({response: jsonResponse(status, body)});
  if (!registration) return reply(404, {error:"service_not_found"});
  const workerOp = (!id && req.method === "GET") || action === "claim" || action === "response";
  const auth = authenticate(ctx.db, req, ip, workerOp ? `service:${service}:${action === "response" ? "respond" : "claim"}` : "dispatch");
  if (!auth.ok) return {response: auth.response};
  const node = auth.node.name;
  if (workerOp && node !== registration.worker) return reply(403, {error:"not_service_worker"});
  const db = ctx.db;
  let now = ctx.now();
  // Lazy maintenance keeps this queue independent of the agent run scheduler.
  const maintain = () => {
  db.query("UPDATE service_requests SET state='expired', updated_at=?, claim_token=NULL WHERE service=? AND expires_at<=? AND state IN ('queued','claimed','answered')").run(now,service,now);
  db.query("UPDATE service_requests SET state='queued', updated_at=?, claim_token=NULL, lease_until=NULL WHERE service=? AND state='claimed' AND lease_until<=?").run(now,service,now);
  };
  maintain();
  if (!id && req.method === "GET") {
    const state = new URL(req.url).searchParams.get("state") ?? "queued";
    if (!["queued","claimed","answered","delivered","expired"].includes(state)) return reply(400,{error:"invalid_state"});
    const rows = db.query("SELECT * FROM service_requests WHERE service=? AND state=? ORDER BY created_at,id LIMIT 100").all(service,state) as ServiceRequest[];
    return reply(200,{requests: rows.map(view)});
  }
  let body: Record<string,unknown> = {};
  if (req.method === "POST" && action !== "claim" && action !== "delivered") {
    // Bound decoded input as well as declared body size (including chunked bodies).
    const text = await req.text();
    if (text.length > 200_000) return reply(413,{error:"body_too_large"});
    try { const parsed = JSON.parse(text); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error(); body=parsed; }
    catch { return reply(400,{error:"invalid_json"}); }
    now = ctx.now();
    maintain();
  }
  if (!id && req.method === "POST") {
    const allowed = ["prompt","environment","session_ref","run_ref"];
    if (Object.keys(body).some(k=>!allowed.includes(k)) || typeof body.prompt!=="string" || !body.prompt.trim() || body.prompt.length>32_000 || typeof body.environment!=="string" || !Object.hasOwn(ctx.config.nodes[node]?.harnesses ?? {}, body.environment)) return reply(400,{error:"invalid_request"});
    for (const key of ["session_ref","run_ref"]) if (body[key]!==undefined && (typeof body[key]!=="string" || (body[key] as string).length>512)) return reply(400,{error:"invalid_reference"});
    // Node is authenticated; environment and session are metadata, not extra auth principals.
    if (body.run_ref && !db.query("SELECT 1 FROM runs WHERE id=? AND target_node=? AND harness=?").get(body.run_ref as string,node,body.environment)) return reply(400,{error:"invalid_run_reference"});
    const count = db.query("SELECT count(*) AS n FROM service_requests WHERE requester_node=? AND created_at>?").get(node,now-3600_000) as {n:number};
    if (count.n>=30) return reply(429,{error:"rate_limited"});
    const newId = `s${crypto.randomUUID()}`;
    db.query("INSERT INTO service_requests(id,service,requester_node,environment,session_ref,run_ref,prompt,state,created_at,updated_at,expires_at) VALUES (?,?,?,?,?,?,?,'queued',?,?,?)").run(newId,service,node,body.environment,body.session_ref as string ?? null,body.run_ref as string ?? null,body.prompt,now,now,now+TTL_MS);
    const row = db.query("SELECT * FROM service_requests WHERE id=?").get(newId) as ServiceRequest;
    return reply(201,view(row));
  }
  const row = db.query("SELECT * FROM service_requests WHERE id=? AND service=?").get(id ?? "",service) as ServiceRequest | null;
  if (!row) return reply(404,{error:"request_not_found"});
  if (!workerOp && row.requester_node!==node) return reply(403,{error:"not_your_request"});
  if (req.method === "GET" && !action) return reply(200,view(row));
  if (req.method !== "POST") return reply(405,{error:"method_not_allowed"});
  if (action === "claim") {
    const token=crypto.randomUUID();
    const updated=db.query("UPDATE service_requests SET state='claimed',claimed_at=?,lease_until=?,claim_token=?,updated_at=? WHERE id=? AND state='queued' RETURNING *").get(now,now+LEASE_MS,token,now,id!) as ServiceRequest | null;
    return updated ? reply(200,{...view(updated),claim_token:token}) : reply(409,{error:"not_queued"});
  }
  if (action === "response") {
    if (typeof body.response!=="string" || !body.response.trim() || body.response.length>128_000 || typeof body.claim_token!=="string") return reply(400,{error:"invalid_response"});
    // Retry of the same committed response is safe if the worker lost the HTTP acknowledgement.
    if ((row.state==="answered" || row.state==="delivered") && row.claim_token===body.claim_token && row.response===body.response) return reply(200,view(row));
    const updated=db.query("UPDATE service_requests SET state='answered',response=?,answered_at=?,updated_at=? WHERE id=? AND state='claimed' AND claim_token=? AND lease_until>? RETURNING *").get(body.response,now,now,id!,body.claim_token,now) as ServiceRequest | null;
    return updated ? reply(200,view(updated)) : reply(409,{error:"invalid_or_expired_claim"});
  }
  if (action === "delivered") {
    if (row.state!=="answered" && row.state!=="delivered") return reply(409,{error:"not_answered"});
    db.query("UPDATE service_requests SET state='delivered', delivered_at=COALESCE(delivered_at,?),updated_at=? WHERE id=?").run(now,now,id!);
    return reply(200,view(db.query("SELECT * FROM service_requests WHERE id=?").get(id!) as ServiceRequest));
  }
  return reply(405,{error:"method_not_allowed"});
}
