/**
 * The open pull requests of hub.yaml `github.owner`, for `hub unfinished`. Cloud agents work on GitHub and
 * their conversations never reach hub, so an open pull request is what shows that such work isn't finished.
 *
 * One search call per 100 of them, only when someone looks and the last answer is older than FRESH_MS (the
 * weekly review looks when it starts). A failed look keeps the last answer and says so.
 */
import type { Database } from "bun:sqlite";
import { redactText } from "../agent/redact.ts";
import type { HubConfig } from "../config/schema.ts";

export const FRESH_MS = 10 * 60_000;
const TIMEOUT_MS = 10_000;
const PAGE = 100;
/** GitHub's search gives at most 1,000 results. */
const MAX_PAGES = 10;

/**
 * Claude Code in the cloud ends a pull request with a link to claude.ai/code; on someone's own machine it
 * links claude.com/claude-code. Pull requests of other cloud agents aren't told apart: they count as "others".
 */
const CLOUD = /\bclaude\.ai\/code\b/;

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

interface PullRequest {
  repo: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  cloud: boolean;
  created_at: number;
}

export interface PullRequestCheck {
  tried_at: number;
  checked_at: number | null;
  error: string | null;
}

export function lastCheck(db: Database): PullRequestCheck | null {
  return db.query("SELECT tried_at, checked_at, error FROM pull_request_checks WHERE id = 1").get() as PullRequestCheck | null;
}

function parse(item: unknown): PullRequest | null {
  const p = item as Record<string, unknown> | null;
  const repo = typeof p?.repository_url === "string" ? /\/repos\/([\w.-]+\/[\w.-]+)$/.exec(p.repository_url)?.[1] : undefined;
  const created = typeof p?.created_at === "string" ? Date.parse(p.created_at) : NaN;
  if (!p || !repo || typeof p.number !== "number" || typeof p.title !== "string" || !Number.isFinite(created)) return null;
  return {
    repo,
    number: p.number,
    title: p.title,
    url: `https://github.com/${repo}/pull/${p.number}`,
    draft: p.draft === true,
    cloud: typeof p.body === "string" && CLOUD.test(p.body),
    created_at: created,
  };
}

async function fetchOpen(owner: string, token: string, fetchImpl: FetchFn): Promise<PullRequest[]> {
  const out = new Map<string, PullRequest>();
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let page = 1; page <= MAX_PAGES; page++) {
    const q = new URLSearchParams({ q: `is:pr is:open archived:false user:${owner}`, sort: "created", order: "desc", per_page: String(PAGE), page: String(page) });
    const res = await fetchImpl(`https://api.github.com/search/issues?${q}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "hub" },
      redirect: "error",
      signal,
    });
    if (!res.ok) throw new Error(res.status === 401 ? "GitHub refused the token (401)" : `GitHub answered ${res.status}`);
    const body = (await res.json()) as { items?: unknown; total_count?: unknown; incomplete_results?: unknown };
    if (!Array.isArray(body.items) || body.incomplete_results === true) throw new Error("GitHub's answer was incomplete");
    for (const item of body.items) {
      const pr = parse(item);
      if (pr) out.set(`${pr.repo}#${pr.number}`, pr);
    }
    if (body.items.length < PAGE) break;
  }
  return [...out.values()];
}

/** Looks again when the last look is old. Never throws: what went wrong is kept with the last good answer. */
export async function refreshPullRequests(
  db: Database,
  config: HubConfig,
  secret: (name: string) => string | undefined,
  now: number,
  fetchImpl: FetchFn = fetch,
): Promise<void> {
  const github = config.github;
  if (!github) return;
  const last = lastCheck(db);
  if (last && !last.error && now - last.tried_at < FRESH_MS) return;
  let found: PullRequest[] = [];
  let error: string | null = null;
  try {
    const token = secret(github.token_env);
    if (!token) throw new Error(`the secret ${github.token_env} isn't set`);
    found = await fetchOpen(github.owner, token, fetchImpl);
  } catch (err) {
    error = redactText((err as Error).name === "TimeoutError" ? "GitHub didn't answer in time" : (err as Error).message, config.redact?.extra_patterns ?? []).slice(0, 200);
  }
  db.transaction(() => {
    db.query(
      `INSERT INTO pull_request_checks (id, tried_at, checked_at, error) VALUES (1, ?1, ?2, ?3)
       ON CONFLICT (id) DO UPDATE SET tried_at = ?1, checked_at = COALESCE(?2, checked_at), error = ?3`,
    ).run(now, error ? null : now, error);
    if (error) return;
    const seen = new Map((db.query("SELECT repo, number, first_seen_at FROM pull_requests").all() as { repo: string; number: number; first_seen_at: number }[]).map((p) => [`${p.repo}#${p.number}`, p.first_seen_at]));
    db.query("DELETE FROM pull_requests").run();
    const add = db.query("INSERT INTO pull_requests (repo, number, title, url, draft, cloud, created_at, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const p of found) add.run(p.repo, p.number, redactText(p.title, config.redact?.extra_patterns ?? []), p.url, p.draft ? 1 : 0, p.cloud ? 1 : 0, p.created_at, seen.get(`${p.repo}#${p.number}`) ?? now);
  })();
}
