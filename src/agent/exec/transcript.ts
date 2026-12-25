/**
 * Claude keeps a run's session itself (`<home>/projects/<project>/<session>.jsonl`, and a folder beside it for
 * subagents and long tool results). A command that printed its environment leaves the token in there, where a
 * reply to the run would read it again.
 */
import type { Dirent } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { CLAUDE_TOKEN_SHAPE } from "../../shared/claude-token.ts";

const MARK = "[REDACTED:claude_token]";
/** Looking stops after this long: a run's result mustn't wait for a disk that doesn't answer. */
const LIMIT_MS = 20_000;

async function entries(dir: string): Promise<Dirent[]> {
  return readdir(dir, { withFileTypes: true }).catch(() => []);
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await entries(dir)) {
    if (e.isDirectory()) out.push(...(await filesUnder(join(dir, e.name))));
    else if (e.isFile()) out.push(join(dir, e.name));
  }
  return out;
}

/** What Claude has kept of a session. */
async function sessionFiles(home: string, session: string): Promise<string[]> {
  const out: string[] = [];
  for (const p of await entries(join(home, "projects"))) {
    if (!p.isDirectory()) continue;
    const at = join(home, "projects", p.name);
    if ((await entries(at)).some((e) => e.isFile() && e.name === `${session}.jsonl`)) out.push(join(at, `${session}.jsonl`));
    out.push(...(await filesUnder(join(at, session))));
  }
  return out;
}

/**
 * Overwrites the token in what Claude kept of a session that nobody writes to now, byte for byte: the files keep
 * their length, so whoever reads on from a position (hub's own indexer) isn't thrown off. Never throws. Returns
 * how many it found.
 */
export async function hideInSession(session: string, env: Record<string, string | undefined>, log: (m: string) => void, secret?: string): Promise<number> {
  if (!/^[0-9a-f-]{36}$/i.test(session)) return 0; // it becomes a path
  const want = new RegExp([...(secret ? [secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")] : []), CLAUDE_TOKEN_SHAPE].join("|"), "g");
  const home = env.CLAUDE_CONFIG_DIR || join((platform() === "win32" ? env.USERPROFILE : env.HOME) || homedir(), ".claude");
  let found = 0;
  let late = false;
  const work = async () => {
    for (const path of await sessionFiles(home, session)) {
      // One character a byte, so a match's place is its place in the file.
      const kept = (await readFile(path)).toString("latin1");
      const hits = [...kept.matchAll(want)];
      if (late) return;
      if (!hits.length) continue;
      const file = await open(path, "r+");
      try {
        for (const h of hits) {
          await file.write(Buffer.from(MARK.padEnd(h[0].length, "*").slice(0, h[0].length)), 0, h[0].length, h.index);
          found++;
        }
      } finally {
        await file.close();
      }
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, no) => (timer = setTimeout(() => ((late = true), no(new Error("it took too long"))), LIMIT_MS)));
  try {
    await Promise.race([work(), limit]);
  } catch (err) {
    log(`couldn't look through Claude's own record of the session for its token: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
  if (found) log(`a command had printed this machine's Claude token: taken out of Claude's own record of the session (${found} times)`);
  return found;
}
