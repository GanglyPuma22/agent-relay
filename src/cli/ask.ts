import { parseArgs } from "node:util";
import type { AskRequest, AskResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { ASK_CLIENT_TIMEOUT_S } from "../shared/limits.ts";
import { formatLocalTime } from "./search.ts";

const USAGE =
  'usage: hub ask "<question>" [--machine <name>] [--harness claude|codex|openclaw]\n' +
  "               [--since 7d|YYYY-MM-DD] [--repo <name>] [--no-log] [--json]";


function printHuman(res: AskResponse): void {
  if (res.status === "synthesis_failed" || res.status === "uncited") {
    console.log(
      res.status === "synthesis_failed"
        ? `synthesis failed (${res.error ?? "no model answered"}); no answer was made. Raw search hits:`
        : `unsupported: the model's answer cited nothing, so don't rely on it:\n  ${res.answer.trim().replace(/\n/g, "\n  ")}\nRaw search hits:`,
    );
    for (const h of res.hits ?? []) {
      const label = h.title ? `"${h.title}"` : "(untitled)";
      console.log(`  [${h.n}] ${h.node} · ${h.harness} · ${label} · ${formatLocalTime(h.ts)} · ${h.role}`);
      console.log(`       ${h.excerpt.replace(/\s+/g, " ").slice(0, 240)}`);
      console.log(`       hub show ${h.session_id}@${h.seq}`);
    }
    return;
  }
  console.log(res.answer.trim());
  if (res.citations.length > 0) {
    console.log("\nSources:");
    for (const c of res.citations) {
      const label = c.title ? `"${c.title}"` : c.preview ? `(untitled) "${c.preview.slice(0, 50)}…"` : "(untitled)";
      const kind = c.kind !== "main" ? ` · ${c.kind}` : "";
      console.log(`  [${c.n}] ${c.node} · ${c.harness} · ${label} · ${formatLocalTime(c.ts)}${kind}`);
      console.log(`       hub show ${c.session_id}@${c.seq}`);
    }
  }
  console.log(`\n(${res.rounds} round${res.rounds === 1 ? "" : "s"}, ${(res.ms / 1000).toFixed(1)}s, ${res.model ?? "no model"})`);
}

/** `hub ask "<question>" [filters] [--json]` — a cited answer from every machine's sessions. */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      machine: { type: "string" },
      harness: { type: "string" },
      since: { type: "string" },
      repo: { type: "string" },
      "no-log": { type: "boolean" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const q = positionals.join(" ").trim();
  if (!q) {
    console.error(USAGE);
    return 2;
  }
  const req: AskRequest = {
    q,
    machine: values.machine,
    harness: values.harness as AskRequest["harness"],
    since: values.since,
    repo: values.repo,
    log: values["no-log"] ? false : undefined,
  };
  try {
    const res = await api<AskResponse>("POST", "/v1/ask", req, { timeoutMs: ASK_CLIENT_TIMEOUT_S * 1000 });
    if (values.json) console.log(JSON.stringify(res, null, 2));
    else printHuman(res);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
