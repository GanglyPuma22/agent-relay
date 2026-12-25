import type { CreateRunRequest, RunDetail } from "../shared/api.ts";
import { api, HubClientError } from "../shared/client.ts";

/** Choosing a model can take 15 s on the server; the usual 10 s limit gave up on runs that had started. */
export const SEND_TIMEOUT_MS = 30_000;
const TRIES = 3;

/**
 * Dispatches a run exactly once. The request carries its own id, so when the answer is lost the server is
 * asked what came of it: the run it started, or nothing, and only then is it sent again. A server too old
 * to know request ids can't say, so there the error tells the caller to look before sending again.
 */
export async function sendRun(req: CreateRunRequest, opts: { timeoutMs?: number; pauseMs?: number } = {}): Promise<RunDetail> {
  const request_id = req.request_id ?? crypto.randomUUID();
  const began = Date.now(); // counts a sleep of the machine, which performance.now() may not
  for (let attempt = 1; ; attempt++) {
    try {
      return await api<RunDetail>("POST", "/v1/runs", { ...req, request_id }, { timeoutMs: opts.timeoutMs ?? SEND_TIMEOUT_MS });
    } catch (err) {
      if (!(err instanceof HubClientError) || err.status !== undefined) throw err;
      // Nobody was listening the first time either: there is nothing to look up.
      if (err.code === "not_sent" && attempt === 1) throw err;
      const found = await sentRun(request_id, began, opts.pauseMs ?? 1_000);
      if (typeof found === "object") return found;
      if (found === "absent" && attempt < TRIES) continue;
      throw new HubClientError(found === "absent" ? `${err.message}; nothing was started` : `${err.message}; the run may have started: check \`hub runs\` before sending it again`);
    }
  }
}

/** The run a request id started, "absent" when the server says there is none, "unknown" when it can't say. */
async function sentRun(requestId: string, began: number, pauseMs: number): Promise<RunDetail | "absent" | "unknown"> {
  for (let tries = 0; tries < 2; tries++) {
    if (tries > 0) await Bun.sleep(pauseMs);
    try {
      // The server waits with its answer while the request is still being worked on.
      return await api<RunDetail>("GET", `/v1/runs/by-request/${requestId}?sent_ago_ms=${Math.max(1, Date.now() - began)}`, undefined, { timeoutMs: SEND_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof HubClientError && err.status !== undefined) return err.code === "request_not_found" ? "absent" : "unknown";
    }
  }
  return "unknown";
}
