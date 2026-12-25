import { join } from "node:path";
import { ConfigError, loadConfig } from "../config/load.ts";
import { configDir } from "../shared/paths.ts";

const USAGE = "usage: hub config check [<path>]";

/** `hub config check [<path>]` */
export function run(args: string[]): number {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  if (args[0] !== "check") {
    console.error(USAGE);
    return 2;
  }
  const path = args[1] ?? join(configDir(), "hub.yaml");
  try {
    const { config, version } = loadConfig(path);
    const nodeCount = Object.keys(config.nodes).length;
    console.log(`ok (version ${version}, ${nodeCount} nodes)`);
    return 0;
  } catch (err) {
    if (err instanceof ConfigError) {
      for (const issue of err.issues) console.error(issue);
    } else {
      console.error(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }
}
