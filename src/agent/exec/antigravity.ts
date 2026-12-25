/** Antigravity CLI runs use their own home, settings and tool list. Credentials stay in the OS keyring. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { JobSpec } from "../../shared/api.ts";
import { antigravityPlan } from "../../config/antigravity-models.ts";
import type { EffortLevel } from "../../config/schema.ts";
import type { HarnessPlan } from "./preflight.ts";
import type { Invocation } from "./harness.ts";

const READ_TOOLS = ["view_file", "list_dir", "find_by_name", "grep_search"];
const EDIT_TOOLS = ["write_to_file", "replace_file_content", "multi_replace_file_content"];

/** Workspace customizations can execute hooks or start MCP servers before a permission check. */
export function antigravityWorkspaceProblem(paths: string[]): string | undefined {
  for (const dir of new Set(paths.map((p) => resolve(p)))) {
    for (const name of ["hooks.json", "mcp_config.json", "plugins", "agents"]) {
      const file = join(dir, ".agents", name);
      if (existsSync(file)) return `Antigravity hub runs cannot load workspace hooks, MCP servers, plugins or custom agents: ${file}`;
    }
  }
  return undefined;
}

/** Exact commands only; no shell composition or wildcard expansion in a grant. */
export function antigravityCommandProblem(command: string): string | undefined {
  if (!/^[a-zA-Z0-9_.\/\\: -]{1,200}$/.test(command) || command.startsWith("-")) {
    return "Antigravity command grants must be exact commands with simple arguments (no wildcards, quoting or shell operators)";
  }
  // Do not let an explicit command grant bypass hub's publishing/shared-git/privilege policy.
  const executable = command.split(" ")[0]!.replaceAll("\\", "/").split("/").pop()!;
  if (/^(?:git|gh|sudo|su|runas|powershell|pwsh|cmd|bash|sh|wsl)(?:\.(?:exe|cmd|bat))?$/i.test(executable)) {
    return "Antigravity command grants do not yet support git, gh, privileged commands or shell wrappers";
  }
  return undefined;
}

export function antigravityInvocation(
  job: JobSpec,
  opts: {
    bin: string;
    cwd: string;
    spoolDir: string;
    plan: Pick<HarnessPlan, "antigravity">;
    instructions: string;
    env: Invocation["env"];
  },
): Invocation {
  const plan = opts.plan.antigravity;
  if (!plan) throw new Error("Antigravity requires a permission plan");
  const problem = antigravityWorkspaceProblem([opts.cwd, ...plan.reads]);
  if (problem) throw new Error(problem);
  // A reply uses the original run's home, so --conversation sees precisely that thread's history.
  const root = join(dirname(opts.spoolDir), job.resume?.workdir_id ?? job.id, "antigravity-home");
  const config = join(root, ".gemini", "config");
  const settings = join(root, ".gemini", "antigravity-cli");
  mkdirSync(join(config, "agents"), { recursive: true });
  mkdirSync(settings, { recursive: true });
  const rulePath = (p: string) => {
    if (/[()*\r\n]/.test(p)) throw new Error("Antigravity permission paths cannot contain parentheses, wildcards or newlines");
    return p.replaceAll("\\", "/");
  };
  const deny = ["mcp(*)", "execute_url(*)", "read_url(*)", "unsandboxed(*)"];
  for (const p of [...plan.protected, root]) deny.push(`read_file(${rulePath(p)})`);
  for (const p of [opts.cwd, ...plan.reads]) deny.push(`write_file(${rulePath(join(p, ".agents"))})`);
  if (job.profile !== "edit") deny.push("write_file(*)", "command(*)");
  else {
    for (const p of plan.readonly) deny.push(`write_file(${rulePath(p)})`);
    if (!plan.commands.length) deny.push("command(*)");
  }
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const allow = plan.commands.map((c) => `command(regex:^${escape(c)}$)`);
  writeFileSync(
    join(settings, "settings.json"),
    JSON.stringify(
      {
        toolPermission: "request-review",
        agentMode: "accept-edits",
        allowNonWorkspaceAccess: false,
        enableTerminalSandbox: false,
        permissions: { allow, deny },
      },
      null,
      2,
    ),
  );
  const tools = [
    ...READ_TOOLS,
    ...(job.profile === "edit" ? EDIT_TOOLS : []),
    ...(plan.commands.length ? ["run_command", "manage_task"] : []),
  ];
  writeFileSync(
    join(config, "agents", "hub-run.md"),
    [
      "---",
      "name: hub-run",
      "description: A hub task with scoped file and command permissions",
      "mainAgent: true",
      "subagent: false",
      "tools:",
      ...tools.map((t) => `  - ${t}`),
      "---",
      opts.instructions,
    ].join("\n"),
  );
  const argv = [
    opts.bin,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--agent",
    "hub-run",
    "--mode",
    "accept-edits",
    "--disable-slash-commands",
    "--print-timeout",
    `${job.timeout_seconds}s`,
  ];
  for (const path of plan.reads.filter((p) => p !== opts.cwd)) argv.push("--add-dir", path);
  if (job.resume) argv.push("--conversation", job.resume.native_id);
  // The server already resolved these; this keeps a job queued by an older server from failing on agy's
  // "--effort is not supported" (which it also says for an unknown model id).
  const run = antigravityPlan(job.model ?? undefined, (job.effort as EffortLevel | null | undefined) ?? undefined);
  if (run.model) argv.push("--model", run.model);
  if (run.effort) argv.push("--effort", run.effort);
  const env = { ...opts.env };
  for (const key of Object.keys(env)) if (["HOME", "USERPROFILE"].includes(key.toUpperCase())) delete env[key];
  return {
    argv,
    stdin: `${JSON.stringify({ event: "user", message: { content: `${job.prompt}\n\n${opts.instructions}` } })}\n`,
    // Change only the child's home. APPDATA/LOCALAPPDATA retain access to the existing OS-keyring login.
    env: { ...env, HOME: root, USERPROFILE: root },
  };
}
