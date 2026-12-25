import { hostname as osHostname } from "node:os";
import { parseArgs } from "node:util";
import type { EnrollResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { readNodeFile, writeNodeFile } from "../shared/nodefile.ts";
import { currentOs } from "../shared/os.ts";
import { VERSION } from "../version.ts";

const USAGE = "usage: hub enroll --code <code> [--server <url>] [--force]";

/** `hub enroll --code <code> [--server <url>] [--force]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { values } = parseArgs({
    args,
    options: {
      code: { type: "string" },
      server: { type: "string" },
      force: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!values.code) {
    console.error(USAGE);
    return 2;
  }
  const serverUrl = values.server ?? process.env.HUB_URL;
  if (!serverUrl) {
    console.error("no server url given - pass --server <url> or set HUB_URL");
    return 2;
  }
  if (readNodeFile() && !values.force) {
    console.error("node.json already exists (use --force to overwrite)");
    return 1;
  }

  try {
    const res = await api<EnrollResponse>(
      "POST",
      "/v1/enroll",
      {
        code: values.code,
        os: currentOs(),
        hostname: osHostname(),
        agent_version: VERSION,
      },
      { serverUrl },
    );
    // Keep the URL that just worked (e.g. http://127.0.0.1:7440 on the server's
    // own box) rather than the advertised one, which may route via the tailnet.
    writeNodeFile({ server_url: serverUrl, node: res.node, token: res.token }, { force: true });
    console.log(`enrolled as "${res.node}" (scopes: ${res.scopes.join(", ")})`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
