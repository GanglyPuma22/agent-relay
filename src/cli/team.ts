import { parseArgs } from "node:util";
import type { TeamHideResponse, TeamInfo, TeamRead, TeamReadsResponse, TeamSession, TeamShare, TeamShareResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { connect } from "./files.ts";
import { formatLocalTime } from "./search.ts";
import { readPinHere } from "./team-files.ts";

const USAGE = `usage: hub team                                     who you are here, and what is shared
       hub team share <project> --with <person>|everyone --level summary|full [--yes]
       hub team unshare <project> [--with <person>|everyone]
       hub team hide <session_id> [--off]           keep one session private though its project is shared
       hub team sessions [--person <name>] [--project <name>] [--limit <n>]
       hub team reads [--limit <n>] [--before <time>]   who read your sessions
       hub team pin [--forgot]                      choose or change your PIN, in a terminal of your own
  For a hub with several people on it (hub.yaml team:). Your sessions are private until you share their project.
  summary: that a session exists: title, project, agent, dates. full: its text too, in search, ask and show.
  Sharing lets people read. Nobody can run a job on someone else's machine or use their agents. A file goes from one
  person to another only after both have typed their PIN for that one file (hub files --help).
  share without --yes only says what it would cover. All of them take --json.`;

const READ_ONLY = "Shared sessions can be read, and nothing more: nobody can run a job on someone else's machine, use their agents or take a file from it.";

function filesLine({ approvals: a, files_waiting: n }: TeamInfo): string {
  if (!a.way) return "Files between people: off. hub.yaml names no way to ask a person (team.approvals).";
  if (!a.pin) return "Files between people: nobody can send you one or ask you for one until you have a PIN. Get a code from whoever runs the server, then run hub team pin in your own terminal.";
  const wrong = a.pin.wrong ? ` ${a.pin.wrong} wrong PIN${a.pin.wrong === 1 ? " was" : "s were"} tried since the last right one: if that wasn't you, something on your machine is guessing.` : "";
  return `Files between people: each one needs your PIN (set ${formatLocalTime(a.pin.set_at)} on ${a.pin.set_node}).${wrong}${n ? ` ${n} wait${n === 1 ? "s" : ""} for you: hub files requests` : ""}`;
}

const who = (s: string) => (s === "*" ? "everyone" : s);

function shareLine(s: TeamShare, given: boolean): string {
  return `  ${s.project.padEnd(24)} ${s.level.padEnd(8)} ${given ? `with ${who(s.shared_with)}` : `from ${s.owner}`}  since ${formatLocalTime(s.created_at)}`;
}

export function formatTeam(t: TeamInfo): string[] {
  const lines = [`you are ${t.person} (${t.machines.join(", ")})`, `people here: ${t.people.join(", ")}`, "", "You share:"];
  lines.push(...(t.given.length ? t.given.map((s) => shareLine(s, true)) : ["  nothing: your sessions are private"]));
  if (t.hidden.length) lines.push(`  kept private: ${t.hidden.join(", ")}`);
  lines.push("", "Shared with you:", ...(t.received.length ? t.received.map((s) => shareLine(s, false)) : ["  nothing"]));
  lines.push("", READ_ONLY, filesLine(t));
  return lines;
}

export function formatShare(r: TeamShareResponse): string[] {
  const what = r.level === "full" ? "the full text of" : "the titles and dates (no text) of";
  const lines = [`${r.applied ? "shared" : "this would share"} ${what} ${r.sessions} session${r.sessions === 1 ? "" : "s"} in "${r.project}" with ${who(r.shared_with)}, and every later one`];
  if (r.folders.length) lines.push("from:", ...r.folders.map((f) => `  ${f}`));
  lines.push(READ_ONLY);
  if (!r.sessions) lines.push("no session of yours has that project name: the name is what hub search shows at the end of a result's first line");
  if (!r.applied) lines.push("nothing is shared yet: run it again with --yes");
  return lines;
}

const HOW: Record<TeamRead["how"], string> = { search: "found it in a search", ask: "hub ask read it for them", show: "opened it", raw: "fetched the original" };

/** `hub team pin`. Typed twice at a terminal; it goes to the server over HTTPS only, and is kept nowhere here. */
async function choosePin(forgot: boolean): Promise<number> {
  try {
    const request = connect();
    const { approvals } = (await (await request("/v1/team")).json()) as TeamInfo;
    if (!approvals.way) throw new Error("hub.yaml has no team.approvals: pin, so there is nothing a PIN would be for");
    const hasPin = approvals.pin !== null && !forgot;
    const current = hasPin ? await readPinHere("Your PIN now: ") : undefined;
    const code = hasPin ? undefined : await readPinHere("The code from whoever runs the server: ");
    if (!current && !code) throw new Error("nothing was changed");
    const pin = await readPinHere("Your new PIN (6 characters or more; no agent should ever see it): ");
    if (!pin || pin !== (await readPinHere("Once more: "))) throw new Error("they aren't the same: nothing was changed");
    await request("/v1/team/pin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin, current, code }) });
    console.log("Your PIN is set.");
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** `hub team …` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: {
        with: { type: "string" },
        level: { type: "string" },
        yes: { type: "boolean", default: false },
        off: { type: "boolean", default: false },
        forgot: { type: "boolean", default: false },
        person: { type: "string" },
        project: { type: "string" },
        limit: { type: "string" },
        before: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const [sub = "", name, ...extra] = positionals;
  if (sub === "pin" && !name) return await choosePin(values.forgot);
  const needsName = ["share", "unshare", "hide"].includes(sub);
  if (!["", "share", "unshare", "hide", "sessions", "reads"].includes(sub) || extra.length || needsName !== (name !== undefined) || (sub === "share" && (!values.with || !values.level))) {
    console.error(USAGE);
    return 2;
  }
  const print = <T>(r: T, lines: (r: T) => string[]) => console.log(values.json ? JSON.stringify(r, null, 2) : lines(r).join("\n"));
  const query = (o: Record<string, string | undefined>) => {
    const q = new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined)).toString();
    return q ? `?${q}` : "";
  };
  try {
    if (sub === "") print(await api<TeamInfo>("GET", "/v1/team"), formatTeam);
    else if (sub === "share") print(await api<TeamShareResponse>("POST", "/v1/team/share", { project: name, with: values.with, level: values.level, dry_run: !values.yes }), formatShare);
    else if (sub === "unshare") {
      print(await api<{ removed: number }>("POST", "/v1/team/unshare", { project: name, with: values.with }), (r) => [r.removed ? `"${name}" is no longer shared${values.with ? ` with ${values.with}` : ""}` : `"${name}" wasn't shared${values.with ? ` with ${values.with}` : ""}`]);
    } else if (sub === "hide") {
      print(await api<TeamHideResponse>("POST", "/v1/team/hide", { session_id: name, hidden: !values.off }), (r) => [r.hidden ? `${r.session_id} and every sub-agent under it stay private (jobs it sent with hub d are sessions of their own)` : `${r.session_id} follows its project's sharing again`]);
    } else if (sub === "sessions") {
      print(await api<{ sessions: TeamSession[] }>("GET", `/v1/team/sessions${query({ person: values.person, project: values.project, limit: values.limit })}`), (r) =>
        r.sessions.length
          ? r.sessions.map((s) => `${s.last_event_at === null ? "-".padEnd(16) : formatLocalTime(s.last_event_at)}  ${s.owner} · ${s.project ?? "-"} · ${s.harness} · ${s.title ?? "(untitled)"}\n  ${s.access === "full" ? `-> hub show ${s.session_id}` : `${s.session_id} (no text shared)`}`)
          : ["(no sessions)"],
      );
    } else {
      const before = values.before === undefined ? undefined : /^\d{11,}$/.test(values.before) ? Number(values.before) : Date.parse(values.before);
      if (Number.isNaN(before)) {
        console.error(`invalid --before: "${values.before}" (a date, or the number the last page ended with)`);
        return 2;
      }
      print(await api<TeamReadsResponse>("GET", `/v1/team/reads${query({ limit: values.limit, before: before?.toString() })}`), (r) => [
        ...(r.reads.length ? r.reads.map((x) => `${formatLocalTime(x.at)}  ${x.reader} (${x.reader_node}) ${HOW[x.how]}${x.times > 1 ? ` ${x.times} times` : ""}: ${x.title ?? x.session_id}`) : ["nobody else has read your sessions"]),
        ...(r.more ? [`older ones: hub team reads --before ${r.reads.at(-1)!.at}`] : []),
      ]);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
