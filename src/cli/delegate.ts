import * as serviceCli from "./service.ts";
import { parseArgs } from "node:util";
import { EFFORT_LEVELS, MODEL_TIERS } from "../config/schema.ts";
import { isRunProfile, type CreateRunRequest, type ModelTier, type RouteDecision, type RunDetail, type RunProfile } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { MAX_TAGS, TAG_PATTERN } from "../shared/limits.ts";
import { readStdinText } from "../shared/stdin.ts";
import { formatDecision } from "./route.ts";
import { exitCodeFor, formatAge, formatRunDetail, waitForRun } from "./runs.ts";
import { sendRun } from "./send.ts";

/** `hub d` without --to when the router wants someone to choose (the run was not created). */
export const EXIT_NEEDS_CHOICE = 4;

const USAGE =
  'usage: hub d [--to <node:harness[:model]>] [--model <m> | --tier top|worker] [--effort <level>] [--profile read|research|edit]\n' +
  '              [--repo <name> [--base <pr:N|branch|sha>]] [--title <t>] [--timeout <minutes>] [--notify openclaw:<topic>|telegram:dm]\n' +
  '              [--no-fallback] [--again] [--decision <id>] [--tag <t>]... [--wait] [--json] ["<prompt>" | -]\n' +
  '              [--path <dir> [--base <ref|pr:N>] [--in-place] [--read-path <dir>]... [--authorize-paths]]\n' +
  '              [--auto | --ask] [--publish] [--allow-command "<pattern>"]... [--allow-host <domain>]... [--no-sandbox] [--check]\n' +
  '  --repo <name>       a repo from hub.yaml (hub targets lists them, with their machines): a new worktree on the\n' +
  "                      target, from --base, default the HEAD of the checkout there, which may be behind\n" +
  '  --base <b>          the code to start from: pr:N, or a branch, tag or sha. pr:N and origin/<branch> are fetched\n' +
  "                      first (origin/HEAD: the default branch), and with --repo so is a plain branch name.\n" +
  "                      Read runs take it too, with --repo or --path: they get a worktree they only read\n" +
  '  --path <dir>        work on an existing directory on the target: a git repo gets an isolated worktree\n' +
  '                      (from --base, default its HEAD); the original is read-only and left as it is\n' +
  "  --in-place          edit --path itself (needed for a directory that isn't a git repo)\n" +
  "  --read-path <dir>   another directory the run may read (repeatable)\n" +
  "  --authorize-paths   allow paths outside the node's path_roots, for this task only\n" +
  "  --auto              default for Claude/Codex edit runs: the harness's reviewer answers refusals\n" +
  "                      (claude: auto mode, inside the OS sandbox where there is one; codex: approval\n" +
  "                      review, and a command its reviewer approves runs outside the codex sandbox)\n" +
  "  --ask               the run stops at an action that would be refused and waits for your answer:\n" +
  "                      hub runs wait exits 5, hub runs show prints the action, hub runs approve <id>\n" +
  "                      <question> [--deny] answers it. No answer in time counts as a refusal (claude; codex where the node allows it)\n" +
  '  --publish           allow git push and PR comments/edits (the GitHub login is hidden otherwise)\n' +
  '  --allow-command <p> command pattern (claude), or exact command with simple arguments (antigravity)\n' +
  "  --allow-host <d>    sandboxed Claude edit runs: one more domain the run may reach, e.g. registry.npmjs.org\n" +
  "                      or *.expo.dev (repeatable or comma-separated; on top of the node's sandbox_domains)\n" +
  "  --no-sandbox        Claude edit runs: skip the OS sandbox for this run (commands then write and\n" +
  "                      reach the network as you; use for builds that need npm/Expo caches and registries;\n" +
  "                      automatic review is the default; explicit allowlist mode needs --allow-command)\n" +
  '  --check             preflight only: resolve paths, git state and permissions; start no model (waits)\n' +
  '  --tier top|worker   skip the model gate: top = the target\'s best model, worker = its cheaper one\n' +
  '  --effort <level>    low|medium|high|xhigh|max (claude), also ultra (codex); default high; OpenClaw ignores it\n' +
  '                      antigravity: each model takes its own (neon low..xhigh, carbon low..high; none for\n' +
  '                      gemini-4-neon-high style ids); an unsupported one is lowered or dropped, and the run says so\n' +
  '  without --model or --tier, the model gate picks the tier (top unless the task is clearly simple)\n' +
  '  without --to, the router picks the target: it runs when confident, otherwise it asks\n' +
  '  (at a terminal) or exits 4 with the options; then choose with --to <target> --decision <id>\n' +
  '  --notify openclaw:<topic>  when the run ends, post to that Telegram topic and wake its OpenClaw session\n' +
  '  --notify telegram:dm       when the run ends, post a note to the owner\'s bot DM (no agent turn)\n' +
  "  --timeout <minutes>        up to the target's max_timeout_minutes (default: its timeout_minutes)\n" +
  "  --no-fallback              run on --to even if its quota pool is limited (default: the target's fallback)\n" +
  "  --again                    start another run even if this same prompt is already waiting or running there\n" +
  "                             (default: hub joins that run instead of repeating it)\n" +
  '  --tag <t>                  label the run (repeatable, up to 5); tag smoke tests and experiments "test"\n' +
  "                             so hub report and the weekly review leave them out";

export interface DelegateDeps {
  /** Reads all of stdin as text; injectable so tests can feed a fake prompt. */
  readStdin?: () => Promise<string>;
  /** Whether stdin is a TTY (no piped input); injectable for tests. */
  isStdinTTY?: boolean;
  /** Asks the person at the terminal (prints `question`, returns their line, or null at EOF); injectable for tests. */
  readLine?: (question: string) => Promise<string | null>;
}

async function readLineFromTerminal(question: string): Promise<string | null> {
  process.stdout.write(question);
  for await (const line of console) return line;
  return null;
}

/**
 * At a terminal: offers the router's top two (or any target typed in). Returns
 * the chosen "node:harness[:model]", or null when the person declines.
 */
async function chooseAtTerminal(decision: RouteDecision, readLine: (q: string) => Promise<string | null>): Promise<string | null> {
  for (const line of formatDecision(decision, { top: 2 })) console.log(line);
  const top = decision.ranked.slice(0, 2);
  const numbers = top.map((_, i) => String(i + 1)).join("/");
  for (let tries = 0; tries < 3; tries++) {
    const answer = (await readLine(`run on [${numbers}], another target (node:harness), or n to cancel: `))?.trim() ?? null;
    if (answer === null || answer === "" || /^(n|no|q)$/i.test(answer)) return null;
    const n = Number(answer);
    if (Number.isInteger(n) && n >= 1 && n <= top.length) return top[n - 1]!.target;
    if (/^[a-z0-9_-]+:[a-z]+(:\S+)?$/i.test(answer)) return answer;
    console.log(`"${answer}" isn't one of the choices`);
  }
  return null;
}

/** `hub d` / `hub delegate --to <node:harness[:model]> [options] ["<prompt>" | -]` */
export async function run(args: string[], deps: DelegateDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  // The stable corpus service is not an agent harness; keep run profiles untouched.
  const separator = args.indexOf("--");
  const optionArgs = separator === -1 ? args : args.slice(0, separator);
  const serviceTo = optionArgs.findIndex(a => a === "--to");
  const serviceTarget = serviceTo >= 0 ? optionArgs[serviceTo + 1] : optionArgs.find(a => a.startsWith("--to="))?.slice(5);
  if (serviceTarget && (serviceTarget === "library:corpus" || optionArgs.some(a => a === "--environment" || a.startsWith("--environment=")))) {
    const rest = optionArgs.filter((a, i) => !a.startsWith("--to=") && i !== serviceTo && !(serviceTo >= 0 && i === serviceTo + 1));
    const literalArgs = separator === -1 ? [] : args.slice(separator);
    return serviceCli.run(["dispatch", serviceTarget, ...rest, ...literalArgs]);
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      to: { type: "string" },
      model: { type: "string" },
      tier: { type: "string" },
      effort: { type: "string" },
      profile: { type: "string" },
      repo: { type: "string" },
      title: { type: "string" },
      timeout: { type: "string" },
      notify: { type: "string" },
      "no-fallback": { type: "boolean", default: false },
      again: { type: "boolean", default: false },
      decision: { type: "string" },
      path: { type: "string" },
      "read-path": { type: "string", multiple: true },
      "authorize-paths": { type: "boolean", default: false },
      base: { type: "string" },
      "in-place": { type: "boolean", default: false },
      auto: { type: "boolean", default: false },
      ask: { type: "boolean", default: false },
      publish: { type: "boolean", default: false },
      "allow-command": { type: "string", multiple: true },
      check: { type: "boolean", default: false },
      "no-sandbox": { type: "boolean", default: false },
      "allow-host": { type: "string", multiple: true },
      tag: { type: "string", multiple: true },
      wait: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  if (!values.to && values.model !== undefined) {
    console.error("--model needs --to (a model belongs to one harness)");
    return 2;
  }
  if (!values.to && values.decision !== undefined) {
    console.error("--decision goes with --to: it records which target you chose for that routing decision");
    return 2;
  }
  if (values.base !== undefined && !values.base.trim()) {
    console.error("--base is empty (an unset variable?): name a branch, a commit or pr:<number>");
    return 2;
  }
  if (values.base !== undefined && values.repo === undefined && values.path === undefined) {
    console.error("--base needs --repo <name> or --path <dir>: it says which commit of it to start from");
    return 2;
  }
  if (!values.to && (values.path !== undefined || values["read-path"]?.length || values.check || values["no-sandbox"] || values["allow-host"]?.length)) {
    console.error("--path, --read-path, --check, --no-sandbox and --allow-host need --to (they belong to one machine and harness)");
    return 2;
  }

  // Checked before routing: a bad tag shouldn't cost a classifier call and leave a dropped decision.
  const tags = values.tag?.flatMap((t) => t.split(",")).map((t) => t.trim()).filter(Boolean) ?? [];
  if (tags.length > MAX_TAGS || tags.some((t) => !TAG_PATTERN.test(t))) {
    console.error(`--tag takes up to ${MAX_TAGS} lowercase words (letters, digits, dashes), e.g. --tag test`);
    return 2;
  }

  let profile: RunProfile | undefined;
  if (values.profile !== undefined) {
    if (!isRunProfile(values.profile)) {
      console.error(`invalid --profile: "${values.profile}" (must be read, research or edit)`);
      return 2;
    }
    profile = values.profile;
  }

  if (values.tier !== undefined && !(MODEL_TIERS as readonly string[]).includes(values.tier)) {
    console.error(`invalid --tier: "${values.tier}" (must be ${MODEL_TIERS.join(" or ")})`);
    return 2;
  }
  if (values.effort !== undefined && !(EFFORT_LEVELS as readonly string[]).includes(values.effort)) {
    console.error(`invalid --effort: "${values.effort}" (must be ${EFFORT_LEVELS.join("|")})`);
    return 2;
  }
  if (values.tier !== undefined && values.model !== undefined) {
    console.error("name a model (--model) or a tier (--tier), not both");
    return 2;
  }
  if (values.auto && values.ask) {
    console.error("--auto and --ask are two answers to the same question: pick one");
    return 2;
  }

  let timeoutMinutes: number | undefined;
  if (values.timeout !== undefined) {
    timeoutMinutes = Number(values.timeout);
    if (!Number.isInteger(timeoutMinutes) || timeoutMinutes <= 0) {
      console.error(`invalid --timeout: "${values.timeout}"`);
      return 2;
    }
  }

  const isStdinTTY = deps.isStdinTTY ?? Boolean(process.stdin.isTTY);
  const readStdin = deps.readStdin ?? readStdinText;

  let promptSource: string;
  // A --check run needs no prompt, so it only reads stdin when told to ("-").
  const promptFromStdin = (positionals.length === 1 && positionals[0] === "-") || (positionals.length === 0 && !isStdinTTY && !values.check);
  if (promptFromStdin) {
    promptSource = await readStdin();
  } else {
    promptSource = positionals.join(" ");
  }
  const prompt = promptSource.trim() || (values.check ? "(preflight check)" : "");
  if (!prompt) {
    console.error(USAGE);
    return 2;
  }

  // No --to: the router picks, or someone chooses from its options.
  let to = values.to;
  let decisionId = values.decision;
  if (!to) {
    let decision: RouteDecision;
    try {
      decision = await api<RouteDecision>("POST", "/v1/route", {
        prompt,
        repo: values.repo,
        profile,
        ...(values.tier !== undefined ? { tier: values.tier as ModelTier } : {}),
        ...(tags.length ? { tags } : {}),
        ...(values.check ? { check: true } : {}),
      });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
    decisionId = decision.id;
    if (decision.action === "run" && decision.target) {
      to = decision.target;
      if (!values.json) console.error(`routed: ${decision.reason}`);
    } else if (!values.json && isStdinTTY && !promptFromStdin) {
      const chosen = await chooseAtTerminal(decision, deps.readLine ?? readLineFromTerminal);
      if (!chosen) {
        console.error("not started");
        return 1;
      }
      to = chosen;
    } else {
      if (values.json) console.log(JSON.stringify({ decision }, null, 2));
      else {
        for (const line of formatDecision(decision, { top: 2 })) console.log(line);
        console.log(`choose: hub d --to <target> --decision ${decision.id} ... (or ask the owner)`);
      }
      return EXIT_NEEDS_CHOICE;
    }
  }

  const toParts = to.split(":");
  const node = toParts[0];
  const harness = toParts[1];
  const modelFromTo = toParts.length > 2 ? toParts.slice(2).join(":") : undefined;
  if (!node || !harness) {
    console.error("--to must be node:harness[:model]");
    return 2;
  }
  if (modelFromTo !== undefined && values.model !== undefined && values.model !== modelFromTo) {
    console.error(`--model "${values.model}" conflicts with the model already given in --to ("${modelFromTo}")`);
    return 2;
  }
  const model = modelFromTo ?? values.model;
  if (model !== undefined && values.tier !== undefined) {
    console.error(`--tier conflicts with the model given in --to ("${model}")`);
    return 2;
  }

  const req: CreateRunRequest = {
    to: `${node}:${harness}`,
    prompt,
    model,
    ...(values.tier !== undefined ? { tier: values.tier as ModelTier } : {}),
    ...(values.effort !== undefined ? { effort: values.effort } : {}),
    profile,
    repo: values.repo,
    title: values.title,
    timeout_minutes: timeoutMinutes,
    notify: values.notify,
    ...(dispatchedByPerson(process.env, isStdinTTY && Boolean(process.stdout.isTTY)) ? { by_person: true } : {}),
    ...(values.again || values.check ? {} : { join_active: true }),
    ...(values["no-fallback"] ? { no_fallback: true } : {}),
    ...(decisionId ? { decision_id: decisionId } : {}),
    ...(values.to && decisionId ? { manual_target: true } : {}),
    ...(values.path !== undefined ? { path: values.path } : {}),
    ...(values["read-path"]?.length ? { read_paths: values["read-path"] } : {}),
    ...(values["authorize-paths"] ? { authorize_paths: true } : {}),
    ...(values.base !== undefined ? { base: values.base } : {}),
    ...(values["in-place"] ? { in_place: true } : {}),
    ...(values.auto ? { mode: "auto" as const } : values.ask ? { mode: "ask" as const } : {}),
    ...(values.publish ? { publish: true } : {}),
    ...(values["allow-command"]?.length ? { allow_commands: values["allow-command"] } : {}),
    ...(values.check ? { check: true } : {}),
    ...(values["no-sandbox"] ? { no_sandbox: true } : {}),
    ...(tags.length ? { tags } : {}),
    ...(values["allow-host"]?.length ? { allow_hosts: values["allow-host"].flatMap((h) => h.split(",")).map((h) => h.trim()).filter(Boolean) } : {}),
  };

  try {
    const created = await sendRun(req);
    const waiting = values.wait || values.check;
    // Said before any waiting, on stderr (stdout is the result): whoever is cut off can pick the run up again by its id.
    if (created.joined) {
      console.error(`already sent: run ${created.id} (${created.state}, sent ${formatAge(created.created_at)} ago) has this same prompt, so no new run was started; --again starts another`);
    }
    if (waiting && !values.check) console.error(`run ${created.id} → ${created.target_node}:${created.harness}; if this wait is cut off: hub runs wait ${created.id}`);
    if (created.route_note && (waiting || !values.json)) console.error(`note: ${created.route_note}`);
    if (created.model_note && !values.json && !values.check) console.error(`model: ${created.model_note}`);
    // A check is over in seconds and its report is the point: always wait for it.
    if (waiting) {
      const waited = await waitForRun(created.id, { onActivity: (text) => console.error(`… ${text}`) });
      if (values.json) console.log(JSON.stringify(waited, null, 2));
      else for (const line of formatRunDetail(waited)) console.log(line);
      return exitCodeFor(waited);
    }
    if (values.json) {
      console.log(JSON.stringify(created, null, 2));
      return 0;
    }
    console.log(
      `run ${created.id} ${created.joined ? created.state : "queued"} → ${created.target_node}:${created.harness} (${[created.model ?? "default model", created.effort ? `effort ${created.effort}` : undefined, created.profile].filter(Boolean).join(", ")})`,
    );
    console.log(`  hub runs wait ${created.id}    hub runs show ${created.id}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** Env vars an agent harness sets in the shells it runs: their presence means an agent, not a person, typed the command. */
const AGENT_ENV = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_THREAD_ID", "CODEX_CI", "HUB_RUN_ID", "OPENCLAW_SESSION", "OPENCLAW_GATEWAY_TOKEN"];

/**
 * Whether a person ran `hub d` (an interactive terminal, no agent harness around it): a question the run
 * ends with is then the owner's, not the dispatching agent's (question_for).
 *
 * A heuristic, and only a label (it changes who a question is shown for, never what a run may do):
 * a person piping a prompt in (`echo … | hub d`) reads as an agent; an agent in a harness that sets
 * none of AGENT_ENV and gives it a real terminal (tmux, a pty wrapper) reads as a person; a person
 * typing in a Claude Code `!` shell reads as an agent. Anyone can set these env vars, so it is not
 * evidence of who ran it.
 */
export function dispatchedByPerson(env: NodeJS.ProcessEnv, interactive: boolean): boolean {
  return interactive && !AGENT_ENV.some((k) => env[k] !== undefined && env[k] !== "");
}
