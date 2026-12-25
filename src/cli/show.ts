import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import type { RawFetchResponse, SessionShowResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { formatLocalTime } from "./search.ts";

const USAGE =
  "usage: hub show <session_id>[@seq] [--context <n>] [--json]\n" +
  "       hub show <session_id> --raw [--out <file>]   the original transcript, fetched from its node";

/** A node has 2 min to answer before the hub gives up on it. */
const RAW_WAIT_MS = 150_000;

/** `hub show <session_id> --raw`: asks the owning node for the original transcript. */
async function runRaw(sessionId: string, out: string | undefined, json: boolean): Promise<number> {
  try {
    let f = await api<RawFetchResponse>("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/raw`);
    const until = Date.now() + RAW_WAIT_MS;
    while (f.state !== "done" && f.state !== "failed" && Date.now() < until) {
      f = await api<RawFetchResponse>("GET", `/v1/fetches/${f.id}?wait=25`, undefined, { timeoutMs: 40_000 });
    }
    if (json) {
      console.log(JSON.stringify(f, null, 2));
      return f.state === "done" ? 0 : 1;
    }
    if (f.state !== "done") {
      console.error(f.error ?? `${f.node} didn't answer`);
      return 1;
    }
    if (f.truncated) console.error(`(the newest part only: the original is ${f.bytes} bytes)`);
    if (out) {
      writeFileSync(out, f.content ?? "");
      console.error(`wrote ${out}`);
    } else {
      process.stdout.write(f.content ?? "");
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const WINDOWS_PATH = /^([A-Za-z]:[\\/]|\\\\)/;

/**
 * Builds the "resume this on its own machine" hint from session metadata.
 * A Windows cwd gets PowerShell syntax (5.1 has no `&&`). Sub-agent and
 * guardian threads can't be resumed on their own, so the hint points at
 * the parent.
 */
export function resumeHint(session: SessionShowResponse["session"]): string[] {
  if (session.harness === "openclaw") {
    const sessionKey = session.raw_ref?.includes("#") ? session.raw_ref.split("#").slice(1).join("#") : undefined;
    return [`openclaw session on ${session.node}: ${sessionKey ?? session.native_id}${session.title ? ` (${session.title})` : ""}`];
  }
  if (session.harness !== "codex" && session.harness !== "claude") {
    return [`native id on ${session.node}: ${session.native_id}`];
  }

  const lines: string[] = [];
  let resumeId = session.native_id;
  if (session.kind === "subagent" || session.kind === "guardian") {
    if (!session.parent_id) return [`${session.kind} thread on ${session.node}; it can't be resumed on its own`];
    lines.push(`${session.kind} thread; its parent is hub show ${session.node}:${session.harness}:${session.parent_id}`);
    resumeId = session.parent_id;
  }
  const cmd = session.harness === "codex" ? `codex resume ${resumeId}` : `claude --resume ${resumeId}`;
  if (session.cwd && WINDOWS_PATH.test(session.cwd)) {
    const app = session.harness === "codex" ? "Codex" : "Claude";
    lines.push(`resume on ${session.node} (PowerShell): cd "${session.cwd}"; ${cmd}`);
    lines.push(`  (${session.harness}.exe isn't on PATH when only the ${app} desktop app is installed;`);
    lines.push(`   a session started in the app can be reopened there)`);
  } else {
    const cd = session.cwd ? `cd "${session.cwd}" && ` : "";
    lines.push(`resume on ${session.node}: ${cd}${cmd}`);
  }
  return lines;
}

function printHuman(response: SessionShowResponse): void {
  const { session, events } = response;
  if (response.shared !== "summary") {
    for (const line of resumeHint(session)) console.log(line);
    console.log("");
  }
  const header = [
    session.title ?? "(untitled session)",
    `[${session.node}/${session.harness}/${session.kind}]`,
    session.repo ? `repo=${session.repo}` : undefined,
    session.git_branch ? `branch=${session.git_branch}` : undefined,
    session.model ? `model=${session.model}` : undefined,
  ]
    .filter(Boolean)
    .join("  ");
  console.log(header);
  console.log(`session: ${session.id}`);
  console.log("");
  if (response.shared === "summary") {
    console.log("(its owner shares that this session exists, not its text)");
    return;
  }
  if (events.length === 0) {
    console.log("(no events in this window)");
    return;
  }
  for (const e of events) {
    const ts = formatLocalTime(e.ts);
    const label = e.tool_name ? `${e.role}:${e.tool_name}` : e.role;
    console.log(`--- seq=${e.seq}  ${ts}  ${label} ---`);
    console.log(e.text);
    console.log("");
  }
}

/** `hub show <session_id>[@seq] [--context <n>] [--json]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      context: { type: "string" },
      json: { type: "boolean", default: false },
      raw: { type: "boolean", default: false },
      out: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });

  const target = positionals[0];
  if (!target) {
    console.error(USAGE);
    return 2;
  }
  const atIndex = target.lastIndexOf("@");
  const sessionId = atIndex >= 0 ? target.slice(0, atIndex) : target;
  const aroundStr = atIndex >= 0 ? target.slice(atIndex + 1) : undefined;
  const around = aroundStr !== undefined ? Number(aroundStr) : undefined;
  if (around !== undefined && !Number.isFinite(around)) {
    console.error(`invalid @seq in "${target}"`);
    return 2;
  }
  if (values.raw) return runRaw(sessionId, values.out, values.json);
  const context = values.context !== undefined ? Number(values.context) : undefined;
  if (context !== undefined && (!Number.isFinite(context) || context < 0)) {
    console.error(`invalid --context: "${values.context}"`);
    return 2;
  }

  const query = new URLSearchParams();
  if (around !== undefined) query.set("around", String(around));
  if (context !== undefined) query.set("context", String(context));
  const qs = query.toString();
  const path = `/v1/sessions/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ""}`;

  try {
    const response = await api<SessionShowResponse>("GET", path);
    if (values.json) {
      console.log(JSON.stringify(response, null, 2));
      return 0;
    }
    printHuman(response);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
