import type { ErrorResponse } from "./api.ts";
import { readNodeFile } from "./nodefile.ts";

export class HubClientError extends Error {
  constructor(
    message: string,
    /** HTTP status, when the server answered; undefined for network failures, a gateway's own errors included. */
    readonly status?: number,
    /** The server's `error` code, when it sent one; "not_sent" when the request never left. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** HUB_URL env wins; otherwise fall back to the server_url stored in node.json. */
export function resolveServerUrl(): string {
  if (process.env.HUB_URL) return process.env.HUB_URL;
  const nodeFile = readNodeFile();
  if (nodeFile?.server_url) return nodeFile.server_url;
  throw new HubClientError(
    "no hub server configured - set HUB_URL or run `hub enroll --code <code> --server <url>`",
    undefined,
    "not_sent",
  );
}

export interface ApiOptions {
  token?: string;
  serverUrl?: string;
  timeoutMs?: number;
}

/**
 * Calls the hub server API with a bearer token and a 10 s timeout.
 * Throws HubClientError with a friendly message for 401s and network
 * failures; other non-2xx responses surface the server's `error` field.
 */
export async function api<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  options: ApiOptions = {},
): Promise<T> {
  const serverUrl = options.serverUrl ?? resolveServerUrl();
  const token = options.token ?? readNodeFile()?.token;
  const url = new URL(path, serverUrl).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);

  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    // Part of the request: an answer cut off half-way is one that never came.
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted) {
      throw new HubClientError(`hub server at ${serverUrl} didn't answer within ${Math.round((options.timeoutMs ?? 10_000) / 1000)} s`);
    }
    // Refused: nothing was listening, so nothing was sent.
    const refused = /^(ECONNREFUSED|ConnectionRefused)$/.test(String((err as { code?: unknown })?.code));
    throw new HubClientError(`hub server unreachable at ${serverUrl}`, undefined, refused ? "not_sent" : undefined);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401) {
    throw new HubClientError("token rejected (revoked?) - re-enroll", 401);
  }
  if (!res.ok) {
    let message = `${method} ${path} failed: ${res.status}`;
    let code: string | undefined;
    try {
      const data = JSON.parse(text) as ErrorResponse;
      if (data?.error) {
        code = data.error;
        message = data.detail ? `${data.error}: ${data.detail}` : data.error;
      }
    } catch {
      // body wasn't JSON; keep the generic message
    }
    // A gateway's own error says nothing of what Hub did with the request: like no answer. Hub itself never sends 502 or 504.
    const gateway = res.status === 502 || res.status === 504 || (res.status === 503 && code === undefined);
    throw gateway ? new HubClientError(message) : new HubClientError(message, res.status, code);
  }
  if (res.status === 204) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HubClientError(`hub server at ${serverUrl} sent an answer that can't be read`);
  }
}
