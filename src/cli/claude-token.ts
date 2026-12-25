import { parseArgs } from "node:util";
import { CLAUDE_TOKEN_LIFE_MS, claudeTokenPath, clearClaudeToken, parseClaudeToken, readClaudeToken, writeClaudeToken } from "../shared/claude-token.ts";
import { readStdinText } from "../shared/stdin.ts";

const USAGE = `usage: hub claude-token set [--created <YYYY-MM-DD>]
       hub claude-token status
       hub claude-token clear
  A year-long Claude login for the Claude runs and health checks hub starts on this machine. Your
  own Claude sessions keep using their normal login.
  set: run \`claude setup-token\` first, then paste what it printed (it isn't shown), or pipe it in.
       --created: the day the token was made, if that wasn't today (it ends a year after that).
  status: whether one is saved and when it ends. Never prints the token.
  clear: forget it; hub's Claude runs go back to this machine's own login.`;

const DAY_MS = 24 * 60 * 60_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Keys typed or pasted at a prompt, without showing them. Ends at Enter; a wrapped paste (more text right after a line end) is taken whole. */
export function readHidden(
  input: Pick<NodeJS.ReadStream, "on" | "off" | "setRawMode" | "resume" | "pause">,
  settleMs = 250,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let text = "";
    let ending: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string | undefined) => {
      clearTimeout(ending);
      input.off("data", onData);
      input.off("end", onEnd);
      input.setRawMode?.(false);
      input.pause();
      resolve(value);
    };
    const onEnd = () => finish(text);
    const onData = (chunk: Buffer | string) => {
      clearTimeout(ending);
      ending = undefined;
      // Terminals may wrap a paste in "bracketed paste" marks.
      for (const ch of chunk.toString().replace(/\x1b\[20[01]~/g, "")) {
        if (ch === "\x03" || ch === "\x04") return finish(undefined);
        if (ch === "\x7f" || ch === "\b") text = text.slice(0, -1);
        else text += ch;
      }
      if (/[\r\n]\s*$/.test(text) && text.trim()) ending = setTimeout(() => finish(text), settleMs);
    };
    input.setRawMode?.(true);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
}

function created(value: string | undefined, now: number): number | string {
  if (value === undefined) return now;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (!Number.isFinite(at) || day(at) !== value) return "--created takes a day like 2026-12-21";
  // A day ahead is allowed: the day here may already be tomorrow in UTC.
  if (at > now + DAY_MS) return "--created is in the future";
  if (at + CLAUDE_TOKEN_LIFE_MS <= now) return "a token made that long ago has ended: make a new one with `claude setup-token`";
  return at;
}

/** `hub claude-token set|status|clear` */
export async function run(args: string[], now: number = Date.now()): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const [action, ...rest] = args;
  if (action !== "set" && action !== "status" && action !== "clear") {
    console.error(USAGE);
    return 2;
  }
  // Not for a dispatched run to look at or change.
  if (process.env.HUB_RUN_ID) {
    console.error("hub claude-token is refused inside a hub run");
    return 2;
  }
  let values: { created?: string };
  try {
    const parsed = parseArgs({ args: rest, options: action === "set" ? { created: { type: "string" } } : {}, strict: true, allowPositionals: true });
    if (parsed.positionals.length) {
      // The usual mistake, and one that leaves the token in the shell's history. Not echoed.
      console.error(action === "set" ? "don't put the token on the command line (it stays in your shell's history): run `hub claude-token set` and paste it when asked" : USAGE);
      return 2;
    }
    values = parsed.values as { created?: string };
  } catch {
    // parseArgs quotes what it didn't expect, which could be a pasted token.
    console.error(USAGE);
    return 2;
  }

  try {
    if (action === "clear") {
      console.log(clearClaudeToken() ? "removed this machine's Claude token from hub. Hub's Claude runs now use the machine's own login. The token itself still works until it ends or you revoke it in your Claude account." : "no Claude token was saved on this machine");
      return 0;
    }
    if (action === "status") {
      const saved = readClaudeToken();
      if (!saved) {
        console.log("no Claude token saved on this machine: hub's Claude runs use the machine's own login");
        return 0;
      }
      const left = Math.floor((saved.expires_at - now) / DAY_MS);
      console.log(
        left < 0
          ? `the saved Claude token ended on ${day(saved.expires_at)}: hub's Claude runs use the machine's own login. Make a new one with \`claude setup-token\``
          : `a Claude token is saved on this machine; it ends about ${day(saved.expires_at)} (${left} days left)`,
      );
      return 0;
    }
    const at = created(values.created, now);
    if (typeof at === "string") {
      console.error(at);
      return 2;
    }
    let text: string | undefined;
    if (process.stdin.isTTY) {
      process.stderr.write("Paste the token `claude setup-token` printed, then press Enter (it won't be shown): ");
      text = await readHidden(process.stdin);
      process.stderr.write("\n");
      if (text === undefined) {
        console.error("cancelled, nothing saved");
        return 1;
      }
    } else text = await readStdinText();
    const parsed = parseClaudeToken(text);
    if ("error" in parsed) {
      console.error(`${parsed.error}. Nothing saved.`);
      return 1;
    }
    const saved = writeClaudeToken(parsed.token, at);
    console.log(`saved a token of ${parsed.token.length} characters in ${claudeTokenPath()} (only you can read it). It ends about ${day(saved.expires_at)}.\nCheck it works: hub health run, then hub health`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
