import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CommandRunner, writeOwnerOnly } from "./nodefile.ts";
import { configDir } from "./paths.ts";

/**
 * <configDir>/claude-token.json: this machine's year-long Claude token (`claude setup-token`), for
 * hub's own Claude runs and Claude health checks. A `/login` ends after about a month whether it's
 * used or not; this doesn't. It sits in hub's config folder, which no run may read, and only
 * `claudeTokenEnv` hands it out: never to another harness, never to the agent's own environment.
 */
export interface ClaudeToken {
  token: string;
  /** When it was made (as far as hub knows: when it was saved, unless told otherwise). */
  created_at: number;
  expires_at: number;
}

export const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
/** `claude setup-token` makes a one-year token; the token itself doesn't say when it ends. */
export const CLAUDE_TOKEN_LIFE_MS = 365 * 24 * 60 * 60_000;

/** What `claude setup-token` makes, for finding one that isn't the saved one. */
export const CLAUDE_TOKEN_SHAPE = "sk-ant-oat\\d{2}-[A-Za-z0-9_-]{40,}";

/** Takes the token out of an environment, and returns it. On Windows a name's capitals don't matter to who reads it, but do in a copy. */
export function takeClaudeToken(env: Record<string, string | undefined>): string | undefined {
  let found: string | undefined;
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() !== CLAUDE_TOKEN_ENV) continue;
    found ??= env[k];
    delete env[k];
  }
  return found;
}

export function claudeTokenPath(): string {
  return join(configDir(), "claude-token.json");
}

/**
 * The pasted text as a token, or why it isn't one. A terminal wraps the long line it's printed on, so
 * line ends inside a paste are dropped; anything else around it isn't guessed at, and a prompt that
 * shows nothing invites pasting twice.
 */
export function parseClaudeToken(text: string): { token: string } | { error: string } {
  const lines = text.trim().split(/\r\n|\r|\n/).map((l) => l.trim());
  const token = lines.join("");
  if (!token) return { error: "nothing was pasted" };
  if (/^sk-ant-api/.test(token)) return { error: "that is an API key (sk-ant-api…), which bills per use; paste what `claude setup-token` printed" };
  if ((token.match(/sk-ant-/g) ?? []).length > 1) return { error: "that is more than one token; paste it once" };
  if (lines.includes("") || !/^sk-ant-oat[A-Za-z0-9_-]{30,300}$/.test(token)) return { error: "that doesn't look like a Claude token; paste only the sk-ant-oat… text that `claude setup-token` printed" };
  return { token };
}

/** The saved token, undefined when there is none. Throws when the file is there but can't be used. */
export function readClaudeToken(path = claudeTokenPath()): ClaudeToken | undefined {
  if (!existsSync(path)) return undefined;
  let data: Partial<ClaudeToken>;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as Partial<ClaudeToken>;
  } catch (err) {
    // Not the parser's message: it can quote the file.
    throw new Error(`${path} can't be read (${(err as NodeJS.ErrnoException).code ?? "not valid JSON"})`);
  }
  if (!data || typeof data.token !== "string" || !data.token || typeof data.created_at !== "number" || typeof data.expires_at !== "number") {
    throw new Error(`${path} isn't a token file hub wrote`);
  }
  return { token: data.token, created_at: data.created_at, expires_at: data.expires_at };
}

/** Replaces the saved token (owner-only, in one step, so a run never reads half a file). */
export function writeClaudeToken(token: string, createdAt: number, options: { runner?: CommandRunner; path?: string } = {}): ClaudeToken {
  const path = options.path ?? claudeTokenPath();
  const data: ClaudeToken = { token, created_at: createdAt, expires_at: createdAt + CLAUDE_TOKEN_LIFE_MS };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeOwnerOnly(tmp, JSON.stringify(data, null, 2) + "\n", options.runner);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  return data;
}

/** Whether there was one to remove. */
export function clearClaudeToken(path = claudeTokenPath()): boolean {
  const had = existsSync(path);
  rmSync(path, { force: true });
  return had;
}

/**
 * The token a Claude process hub starts should get: the saved one while it lasts. With none, one
 * that has ended, or a file that can't be used, Claude falls back to this machine's own login.
 */
export function usableClaudeToken(now: number, log: (msg: string) => void = () => {}, path = claudeTokenPath()): ClaudeToken | undefined {
  try {
    const saved = readClaudeToken(path);
    return saved && saved.expires_at > now ? saved : undefined;
  } catch (err) {
    log(`claude token not used: ${(err as Error).message}`);
    return undefined;
  }
}
