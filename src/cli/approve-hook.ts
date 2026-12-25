import { parseArgs } from "node:util";
import { approveHook } from "../agent/exec/approvals.ts";
import { readStdinText } from "../shared/stdin.ts";

/** `hub _approve-hook <approvals-dir> [--wait <seconds>]` — started by Claude as a hook of a run in ask mode, not by people. */
export async function run(args: string[], deps: { readStdin?: () => Promise<string> } = {}): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { wait: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const dir = positionals[0];
  const wait = values.wait === undefined ? 600 : Number(values.wait);
  if (!dir || positionals.length > 1 || !Number.isFinite(wait) || wait <= 0) {
    console.error("usage: hub _approve-hook <approvals-dir> [--wait <seconds>]");
    return 2;
  }
  // Exit 2 is the one failure Claude reads as "no": it blocks the tool call (PreToolUse) or denies the
  // permission (PermissionRequest). Any other failure counts as no opinion, and for the check on
  // leaving the sandbox no opinion would let an allow-listed command through.
  try {
    const event: unknown = JSON.parse(await (deps.readStdin ?? readStdinText)());
    const out = await approveHook(event, dir, { waitMs: wait * 1000 });
    if (out) console.log(JSON.stringify(out));
    return 0;
  } catch (err) {
    console.error(`hub couldn't check this action (${(err as Error).message}), so it is refused.`);
    return 2;
  }
}
