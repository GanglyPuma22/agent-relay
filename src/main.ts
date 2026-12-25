import * as serviceCli from "./cli/service.ts";
import * as adminCli from "./cli/admin.ts";
import * as approveHookCli from "./cli/approve-hook.ts";
import * as askCli from "./cli/ask.ts";
import * as agentCli from "./cli/agent.ts";
import * as claudeTokenCli from "./cli/claude-token.ts";
import * as configCli from "./cli/config.ts";
import * as delegateCli from "./cli/delegate.ts";
import * as enrollCli from "./cli/enroll.ts";
import * as filesCli from "./cli/files.ts";
import * as healthCli from "./cli/health.ts";
import { printHelp } from "./cli/help.ts";
import * as noteCli from "./cli/note.ts";
import * as quotaCli from "./cli/quota.ts";
import * as embedCli from "./cli/embed.ts";
import * as modelsCli from "./cli/models.ts";
import * as reportCli from "./cli/report.ts";
import * as reviewCli from "./cli/review.ts";
import * as routeCli from "./cli/route.ts";
import * as runsCli from "./cli/runs.ts";
import * as searchCli from "./cli/search.ts";
import * as serverCli from "./cli/server.ts";
import * as showCli from "./cli/show.ts";
import * as skillCli from "./cli/skill.ts";
import * as skillsCli from "./cli/skills.ts";
import * as statusCli from "./cli/status.ts";
import * as statusMcpCli from "./cli/status-mcp.ts";
import * as superviseCli from "./cli/supervise.ts";
import * as targetsCli from "./cli/targets.ts";
import * as unfinishedCli from "./cli/unfinished.ts";
import * as updateCli from "./cli/update.ts";
import * as teamCli from "./cli/team.ts";
import * as versionCli from "./cli/version.ts";

/**
 * Inside a research run (the agent sets HUB_RUN_PROFILE), the hub CLI does only what the run's
 * permission rules allow it: search, show without --raw/--out, ask. A second wall behind Claude's
 * rules, which match the command's text, so a quoted or escaped `--raw` can't slip past both.
 */
export function researchRefusal(verb: string, rest: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.HUB_RUN_PROFILE !== "research") return undefined;
  if (!["search", "show", "ask", "version", "--version", "-v"].includes(verb)) {
    return `hub ${verb} is refused in a research run (only search, show and ask)`;
  }
  const end = rest.indexOf("--");
  const opts = end < 0 ? rest : rest.slice(0, end);
  if (verb === "show" && opts.some((a) => /^--(raw|out)(=|$)/.test(a))) return "hub show --raw and --out are refused in a research run";
  return undefined;
}

/** argv (without node/script) -> exit code. Exported for tests. */
export async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  if (!verb) {
    printHelp();
    return 2;
  }
  if (verb === "help" || verb === "--help" || verb === "-h") {
    printHelp();
    return 0;
  }
  const refused = researchRefusal(verb, rest);
  if (refused) {
    console.error(refused);
    return 2;
  }
  switch (verb) {
    case "version":
    case "--version":
    case "-v":
      return versionCli.run();
    case "server":
      return serverCli.run(rest);
    case "agent":
      return agentCli.run(rest);
    case "enroll":
      return enrollCli.run(rest);
    case "status":
      return statusCli.run(rest);
    case "status-mcp":
      return statusMcpCli.run(rest);
    case "admin":
      return adminCli.run(rest);
    case "claude-token":
      return claudeTokenCli.run(rest);
    case "config":
      return configCli.run(rest);
    case "ask":
      return askCli.run(rest);
    case "search":
      return searchCli.run(rest);
    case "show":
      return showCli.run(rest);
    case "d":
    case "delegate":
      return delegateCli.run(rest);
    case "runs":
      return runsCli.run(rest);
    case "service":
      return serviceCli.run(rest);
    case "files":
      return filesCli.run(rest);
    case "health":
      return healthCli.run(rest);
    case "targets":
      return targetsCli.run(rest);
    case "quota":
      return quotaCli.run(rest);
    case "route":
      return routeCli.run(rest);
    case "models":
      return modelsCli.run(rest);
    case "embed":
      return embedCli.run(rest);
    case "report":
      return reportCli.run(rest);
    case "unfinished":
      return unfinishedCli.run(rest);
    case "note":
      return noteCli.run(rest);
    case "review":
      return reviewCli.run(rest);
    case "skill":
      return skillCli.run(rest);
    case "skills":
      return skillsCli.run(rest);
    case "team":
      return teamCli.run(rest);
    case "update":
      return updateCli.run(rest);
    case "_supervise":
      return superviseCli.run(rest);
    case "_approve-hook":
      return approveHookCli.run(rest);
    case "_update-finish":
      return updateCli.runFinish(rest);
    default:
      console.error(`unknown verb: ${verb}\n`);
      printHelp();
      return 2;
  }
}
