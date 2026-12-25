/**
 * `hub status-mcp`: a tiny stdio MCP server with one tool, `machine_status`, that
 * returns the hub's live machine status. Added to the Claude desktop app as a local
 * MCP server, it lets a pinned page poll the hub
 * every second, since artifact pages can't fetch from the hub themselves.
 * No model calls; one HTTP GET per tool call.
 */
import { createInterface } from "node:readline";
import { resolveServerUrl } from "../shared/client.ts";
import { readNodeFile } from "../shared/nodefile.ts";
import { VERSION } from "../version.ts";

const TOOL = {
  name: "machine_status",
  description: "Read Hub roster, agent heartbeats, dispatch leases, sampler freshness and observed processes. Missing readings are unknown. Process counts do not establish session activity or eligibility for dispatch.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};

export async function run(args: string[], io = { input: process.stdin, output: process.stdout }): Promise<number> {
  if (args.includes("--help")) {
    console.log("hub status-mcp: stdio MCP server exposing machine_status (for the Claude desktop app)");
    return 0;
  }
  const node = readNodeFile();
  if (!node) {
    console.error("not enrolled - run `hub enroll` first");
    return 1;
  }
  const url = resolveServerUrl().replace(/\/$/, "") + "/v1/machine-status";
  const send = (msg: unknown) => io.output.write(JSON.stringify(msg) + "\n");
  const rl = createInterface({ input: io.input });
  for await (const line of rl) {
    let msg: { id?: number | string; method?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const { id, method } = msg;
    if (id === undefined) continue; // notifications need no answer
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hub-status", version: VERSION } } });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
    } else if (method === "tools/call") {
      try {
        const res = await fetch(url, { headers: { authorization: `Bearer ${node.token}` }, signal: AbortSignal.timeout(3000) });
        const text = await res.text();
        if (!res.ok) throw new Error(`hub answered ${res.status}: ${text.slice(0, 200)}`);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: JSON.parse(text) } });
      } catch (err) {
        send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `hub unreachable: ${(err as Error).message}` }] } });
      }
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
    }
  }
  return 0;
}
