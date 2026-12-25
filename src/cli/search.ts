import { parseArgs } from "node:util";
import type { SearchRequest, SearchResponse, SearchResultEntry } from "../shared/api.ts";
import { api } from "../shared/client.ts";

const USAGE =
  'usage: hub search "<query>" [--machine <name>] [--harness claude|codex|openclaw]\n' +
  "                  [--since 7d|YYYY-MM-DD] [--repo <name>] [--limit <n>] [--min-score <0..1>] [--no-log] [--json]\n" +
  "  --min-score <0..1>  leave out matches by meaning that score lower (default: embed.min_score in hub.yaml)";

/** "2026-09-24 12:41" in this machine's timezone. */
export function formatLocalTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function printHuman(response: SearchResponse): void {
  if (response.results.length === 0) {
    console.log("(no matches)");
    return;
  }
  for (const r of response.results) {
    printSession(r);
    console.log("");
  }
}

/** Collapses whitespace and caps length so a snippet stays on one line. */
function oneLine(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** `laptop · codex · "title" · 2026-09-24 12:41 · repo` */
function printSession(r: SearchResultEntry): void {
  const parts = [
    r.node,
    r.harness,
    r.title ? `"${oneLine(r.title, 80)}"` : r.preview ? `(untitled) "${oneLine(r.preview, 60)}"` : "(untitled)",
    r.last_event_at !== null ? formatLocalTime(r.last_event_at) : undefined,
    r.repo ?? undefined,
    r.kind !== "main" ? r.kind : undefined,
  ].filter((p): p is string => p !== undefined);
  console.log(parts.join(" · "));
  for (const hit of r.hits) {
    console.log(`  ${formatLocalTime(hit.ts)}  ${hit.role.padEnd(11)} ${oneLine(hit.snippet)}`);
  }
  const jumpSeq = r.hits[0]?.seq;
  console.log(`  -> hub show ${r.session_id}${jumpSeq !== undefined ? `@${jumpSeq}` : ""}`);
}

/** `hub search "<query>" [--machine m] [--harness h] [--since 7d|date] [--repo r] [--limit n] [--min-score 0..1] [--json]` */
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
      limit: { type: "string" },
      "min-score": { type: "string" },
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
  const limit = values.limit !== undefined ? Number(values.limit) : undefined;
  if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
    console.error(`invalid --limit: "${values.limit}"`);
    return 2;
  }
  // Number("") is 0, a real cutoff, so an empty value has to be caught.
  const minScore = values["min-score"] !== undefined ? Number(values["min-score"].trim() || NaN) : undefined;
  if (minScore !== undefined && !(minScore >= 0 && minScore <= 1)) {
    console.error(`invalid --min-score: "${values["min-score"]}" (a number from 0 to 1)`);
    return 2;
  }

  const req: SearchRequest = {
    q,
    machine: values.machine,
    harness: values.harness as SearchRequest["harness"],
    since: values.since,
    repo: values.repo,
    limit,
    min_score: minScore,
    log: values["no-log"] ? false : undefined,
  };

  try {
    const response = await api<SearchResponse>("POST", "/v1/search", req);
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
