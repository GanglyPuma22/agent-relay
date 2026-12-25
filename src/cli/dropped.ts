import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type { DroppedRun, DroppedRunsResponse, RelaunchRunRequest, RunDetail } from "../shared/api.ts";
import { redactText } from "../agent/redact.ts";
import { api, HubClientError } from "../shared/client.ts";
import { hideHubTokens } from "../shared/hub-token.ts";
import { dispatchedByPerson } from "./delegate.ts";
import { formatAge, formatRunDetail } from "./runs.ts";
import { formatLocalTime } from "./search.ts";
import { SEND_TIMEOUT_MS } from "./send.ts";

const RUN_ID_RE = /^r[a-z0-9]{6}$/;

const LIST_USAGE =
  "usage: hub runs dropped [--all] [--json]\n" +
  "  jobs whose machine didn't start them in time (rules.queue_expiry_hours): kept, and never started again by themselves\n" +
  "  --all   also the ones already started again or dismissed";
const RELAUNCH_USAGE =
  "usage: hub runs relaunch <id> [--to <node>[:<harness>]] [--path <folder>] [--yes] [--json]\n" +
  "  shows a dropped job, asks, and starts it again as a new run; asked twice, it still starts only one\n" +
  "  --to    another machine or agent than the one it was for\n" +
  "  --path  the folder to work in there, for a job that named one\n" +
  "  --yes   don't ask first\n" +
  "  For a person in a terminal of their own: agents are refused.";
const DISMISS_USAGE = "usage: hub runs dismiss <id>... [--json]\n  the dropped job isn't needed any more (it stays in hub runs dropped --all). For a person in a terminal of their own.";

export interface DroppedDeps {
  /** A person at a terminal, with no agent around the command. */
  person?: boolean;
  /** Asks a yes/no question. */
  confirm?: (question: string) => Promise<boolean>;
}

async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

const isPerson = (deps: DroppedDeps) => deps.person ?? dispatchedByPerson(process.env, Boolean(process.stdin.isTTY && process.stdout.isTTY));

function refuseAgent(command: string): number {
  console.error(`only a person starts a dropped job again or dismisses it, in a terminal of their own (not an agent's, and not piped). Ask the owner to run: ${command}`);
  return 2;
}

function failed(err: unknown): number {
  console.error(err instanceof Error ? err.message : String(err));
  return 1;
}

/** One dropped run, for the list. */
export function formatDropped(d: DroppedRun, now: number = Date.now()): string[] {
  const settled = d.resolution === "relaunched" ? ` (started again as ${d.relaunch_id})` : d.resolution === "dismissed" ? " (dismissed)" : "";
  return [
    `${d.id}  ${d.target}  from ${d.requester}  sent ${formatAge(d.created_at, now)} ago, dropped ${formatAge(d.dropped_at, now)} ago${settled}  ${d.title}`,
    `    ${d.reason}${d.sent_again && !d.resolution ? `; the same prompt was sent again since as ${d.sent_again}` : ""}${d.thread_went_on && !d.resolution ? `; its thread went on since with ${d.thread_went_on}` : ""}`,
  ];
}

/** `hub runs dropped [--all] [--json]` */
export async function droppedCmd(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(LIST_USAGE);
    return 0;
  }
  const { values } = parseArgs({ args, options: { all: { type: "boolean", default: false }, json: { type: "boolean", default: false } }, strict: true });
  try {
    const { dropped } = await api<DroppedRunsResponse>("GET", `/v1/runs/dropped${values.all ? "?all=1" : ""}`);
    if (values.json) {
      console.log(JSON.stringify({ dropped }, null, 2));
      return 0;
    }
    if (!dropped.length) {
      console.log(values.all ? "no dropped jobs" : "no dropped jobs waiting for you");
      return 0;
    }
    for (const d of dropped) for (const l of formatDropped(d)) console.log(l);
    if (dropped.some((d) => !d.resolution)) {
      console.log("");
      console.log("look: hub runs show <id>    start again: hub runs relaunch <id> [--to <node>]    not needed: hub runs dismiss <id>");
    }
    return 0;
  } catch (err) {
    return failed(err);
  }
}

/** `hub runs relaunch <id> [--to <node>[:<harness>]] [--path <folder>] [--yes] [--json]` */
export async function relaunchCmd(args: string[], deps: DroppedDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(RELAUNCH_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: { to: { type: "string" }, path: { type: "string" }, yes: { type: "boolean", default: false }, json: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (!id || positionals.length > 1 || !RUN_ID_RE.test(id)) {
    console.error(id && !RUN_ID_RE.test(id) ? `invalid run id: "${id}"` : RELAUNCH_USAGE);
    return 2;
  }
  if (!isPerson(deps)) return refuseAgent(["hub runs relaunch", id, ...(values.to ? ["--to", values.to] : []), ...(values.path ? ["--path", `"${values.path}"`] : [])].join(" "));
  try {
    const run = await api<RunDetail>("GET", `/v1/runs/${id}`);
    if (!run.dropped) {
      console.error(`run ${id} wasn't dropped for running out of time (it is ${run.state})`);
      return 1;
    }
    const to = values.to ? (values.to.includes(":") ? values.to : `${values.to}:${run.harness}`) : run.dropped.target;
    if (!run.dropped.relaunch_id && !values.yes) {
      const print = values.json ? console.error : console.log;
      for (const l of [...formatRunDetail(run), ""]) print(l);
      if (!(await (deps.confirm ?? askYesNo)(`start it again on ${to}${values.path ? ` in ${values.path}` : ""}? [y/N] `))) {
        console.error("nothing started");
        return 1;
      }
    }
    const req: RelaunchRunRequest = { by_person: true, ...(values.to ? { to } : {}), ...(values.path ? { path: values.path } : {}) };
    const created = await api<RunDetail>("POST", `/v1/runs/${id}/relaunch`, req, { timeoutMs: SEND_TIMEOUT_MS });
    if (values.json) {
      console.log(JSON.stringify(created, null, 2));
      return 0;
    }
    if (created.joined) console.log(`${id} was already started again as ${created.id} (${created.state}) on ${created.target_node}:${created.harness}; nothing new was started`);
    else {
      if (created.route_note) console.error(`note: ${created.route_note}`);
      console.log(`run ${created.id} queued → ${created.target_node}:${created.harness} (${[created.model ?? "default model", created.effort ? `effort ${created.effort}` : undefined, created.profile].filter(Boolean).join(", ")}), ${id} again`);
    }
    console.log(`  hub runs wait ${created.id}    hub runs show ${created.id}`);
    return 0;
  } catch (err) {
    const code = failed(err);
    // An answer that got lost: the job may have started, and asking again is safe.
    if (!(err instanceof HubClientError) || err.status === undefined) console.error(`if in doubt, run the same command again: ${id} is never started twice`);
    return code;
  }
}

/** `hub runs dismiss <id>... [--json]` */
export async function dismissCmd(args: string[], deps: DroppedDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(DISMISS_USAGE);
    return 0;
  }
  const { values, positionals: ids } = parseArgs({ args, options: { json: { type: "boolean", default: false } }, allowPositionals: true, strict: true });
  const bad = ids.find((id) => !RUN_ID_RE.test(id));
  if (!ids.length || bad !== undefined) {
    console.error(bad !== undefined ? `invalid run id: "${bad}"` : DISMISS_USAGE);
    return 2;
  }
  if (!isPerson(deps)) return refuseAgent(`hub runs dismiss ${ids.join(" ")}`);
  let code = 0;
  const done: DroppedRun[] = [];
  for (const id of ids) {
    try {
      done.push(await api<DroppedRun>("POST", `/v1/runs/${id}/dismiss`, { by_person: true }));
      if (!values.json) console.log(`${id}: dismissed`);
    } catch (err) {
      code = failed(err);
    }
  }
  if (values.json) console.log(JSON.stringify({ dropped: done }, null, 2));
  return code;
}

/** What `hub runs show` adds for a run that was dropped: the request as it was sent, and what to do about it. */
export function formatDroppedDetail(run: RunDetail): string[] {
  const d = run.dropped;
  if (!d) return [];
  const a = run.access;
  const asked = a
    ? [
        a.path && `folder ${a.path}${a.in_place ? " (in place)" : ""}${a.base ? ` from ${a.base}` : ""}`,
        !a.path && a.base && `from ${a.base}`,
        a.read_paths.length && `reads ${a.read_paths.join(", ")}`,
        a.authorize_paths && "those folders authorized for this job",
        `mode ${a.mode}`,
        a.publish && "publish",
        a.no_sandbox && "no sandbox",
        a.allow_commands.length && `commands ${a.allow_commands.join(", ")}`,
        a.allow_hosts?.length && `hosts ${a.allow_hosts.join(", ")}`,
      ].filter(Boolean)
    : [];
  const out = [`  dropped:   ${formatLocalTime(d.dropped_at)}: ${d.reason}`];
  out.push(`  asked for: ${[...asked, `up to ${Math.round(run.timeout_seconds / 60)} min`].join(" · ")}`);
  if (d.sent_again) out.push(`  sent again: the same prompt went out since as ${d.sent_again} (hub runs show ${d.sent_again})`);
  if (d.thread_went_on) out.push(`  thread:    went on since with ${d.thread_went_on}, so this message may be out of date (hub runs show ${d.thread_went_on})`);
  if (d.resolution) {
    out.push(`  settled:   ${d.resolution === "relaunched" ? `started again as ${d.relaunch_id}` : "dismissed"} from ${d.resolved_by}${d.resolved_at ? ` at ${formatLocalTime(d.resolved_at)}` : ""}`);
  }
  const hide = (text: string) => hideHubTokens(redactText(text));
  const prompt = hide(run.prompt);
  out.push(`  prompt:${prompt === run.prompt ? "" : " (a secret in it is hidden here; started again, the job gets it as it was sent)"}`, ...prompt.split("\n").map((l) => `    ${l}`));
  if (d.resolution !== "relaunched") {
    out.push("", `start it again: hub runs relaunch ${run.id}${run.parent_id ? "" : " [--to <node>]"}${d.resolution ? "" : `    not needed: hub runs dismiss ${run.id}`}`);
  }
  // Commands and hosts it was given may hold one too.
  return out.map(hide);
}
