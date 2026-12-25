import { parseArgs } from "node:util";
import { apiReporter, supervise } from "../agent/exec/supervisor.ts";
import { resolveServerUrl } from "../shared/client.ts";
import { readNodeFile } from "../shared/nodefile.ts";
import { dataDir } from "../shared/paths.ts";

/** `hub _supervise <run-id> [--data-dir <dir>]` — started by the agent, not by people. */
export async function run(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { "data-dir": { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (!id || !/^r[a-z0-9]{6}$/.test(id)) {
    console.error("usage: hub _supervise <run-id> [--data-dir <dir>]");
    return 2;
  }
  const nodeFile = readNodeFile();
  if (!nodeFile) {
    console.error("not enrolled");
    return 1;
  }
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  const exit = await supervise({
    dataDir: values["data-dir"] ?? dataDir(),
    id,
    reporter: apiReporter(resolveServerUrl(), nodeFile.token),
    stopSignal: stop.signal,
  });
  return exit ? 0 : 1;
}
