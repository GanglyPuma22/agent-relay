/**
 * `hub files ask|offer|requests|approve|accept|decline`: files between people in team mode (server/team-files.ts).
 * An agent can run all of them but approve and accept, which need the person's PIN, typed where no agent reads it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { TeamFile } from "../shared/api.ts";
import { FILE_INBOX_ID, FILE_INBOX_SHA256, formatBytes, validInboxFilename } from "../shared/file-inbox.ts";
import { dataDir } from "../shared/paths.ts";
import { readHidden } from "./claude-token.ts";
import { dispatchedByPerson } from "./delegate.ts";
import { checkOutboxFile, openOutboxStream, saveInboxStream, teamFileDestination, verifiedDestination } from "./file-inbox-local.ts";
import { FileCommandError, checkReceiveRoom, type HubRequest } from "./file-transfer.ts";
import { formatLocalTime } from "./search.ts";

export const TEAM_FILE_USAGE = `Between people, in team mode. Nothing moves until both have typed their own PIN (hub team pin):
       hub files ask <person> --what "<which file>" --why "<why>"
       hub files offer <person> --why "<why>" -- <path>
       hub files offer --for <id> [--why "<why>"] -- <path>   answer someone's request
       hub files requests [--all] [--json]                    what is open; --all: the whole record
       hub files approve <id>      your yes to send it: yours to type, not an agent's
       hub files accept <id>       your yes to receive it: the same
       hub files decline <id>      say no, or take back your own`;

export const TEAM_FILE_VERBS = ["ask", "offer", "requests", "approve", "accept", "decline"];
const ROOT = "/v1/team/files";

export interface TeamFileDeps {
  /** Asks for a PIN at the terminal; undefined when there is no person at one. Tests replace it. */
  readPin?: (prompt: string) => Promise<string | undefined>;
  log?: (line: string) => void;
  freeBytes?: (dir: string) => number | undefined;
}

/** Someone else wrote these words, or their agent did: shown as a quote, with nothing a terminal would act on. */
const quote = (s: string | null) => `"${(s ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")}"`;
const short = (id: string) => id.slice(0, 9);

/** Whether a person is at this terminal. Agents that say who they are are turned away so nobody types a PIN where an agent reads along; what stops the others is that they don't know it. */
export async function readPinHere(prompt: string): Promise<string | undefined> {
  if (!dispatchedByPerson(process.env, Boolean(process.stdin.isTTY && process.stderr.isTTY))) {
    throw new FileCommandError("This needs you, in a terminal window of your own: run the same command there. An agent can't do it for you, so never give one your PIN.");
  }
  process.stderr.write(prompt);
  const pin = (await readHidden(process.stdin))?.replace(/[\r\n]+$/, "");
  process.stderr.write("\n");
  return pin || undefined;
}

function checked(data: unknown): TeamFile {
  const f = data as TeamFile | null;
  const ok = f && FILE_INBOX_ID.test(f.id) && (f.filename === null || (validInboxFilename(f.filename) && FILE_INBOX_SHA256.test(f.sha256 ?? "") && Number.isSafeInteger(f.size)));
  if (!ok) throw new FileCommandError("Hub returned invalid file metadata.");
  return f;
}

const post = async (request: HubRequest, path: string, body: unknown) =>
  checked(await (await request(`${ROOT}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json());

async function list(request: HubRequest, query: Record<string, string>): Promise<{ files: TeamFile[]; more: boolean }> {
  const { files, more } = (await (await request(`${ROOT}?${new URLSearchParams(query)}`)).json()) as { files: unknown[]; more: boolean };
  return { files: files.map(checked), more };
}

/** By its id or the start of it. */
async function find(request: HubRequest, id: string): Promise<TeamFile> {
  if (!/^f[0-9a-f]{3,32}$/.test(id)) throw new FileCommandError(`"${id}" isn't an id: hub files requests shows them.`);
  const hits = (await list(request, { id })).files;
  if (hits.length !== 1) throw new FileCommandError(hits.length ? `${id} fits ${hits.length} of them: type more of it.` : `Nothing here is called ${id}: hub files requests shows what is open.`);
  return hits[0]!;
}

async function protectedPaths(request: HubRequest): Promise<string[]> {
  const { node } = (await (await request("/v1/config")).json()) as { node?: { protected_paths?: string[] } };
  return node?.protected_paths ?? [];
}

/** The file as it is, and its full path. A folder's name is shown to the person who decides, so it can't hold anything that would redraw their screen. */
function looked(input: string, guard: string[]) {
  const path = resolve(input);
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(path)) throw new FileCommandError("The path has characters in it that a terminal acts on. Move the file somewhere with a plain name.");
  return { path, ...checkOutboxFile(path, guard) };
}

/** Said after a right PIN, because that is when the count starts again. */
function wrongPins(f: TeamFile, log: (line: string) => void): void {
  const n = (f as TeamFile & { wrong_pins_before?: number }).wrong_pins_before;
  if (n) log(`Before this one, ${n} wrong PIN${n === 1 ? " was" : "s were"} tried. If that wasn't you, something on one of your machines is guessing: choose a new one with hub team pin.`);
}

/** Where an offered file is on this machine. The server never learns the folder. */
const offerPath = (id: string) => join(dataDir(), "team-offers", `${id}.json`);

function rememberOffer(id: string, path: string): void {
  mkdirSync(join(dataDir(), "team-offers"), { recursive: true, mode: 0o700 });
  writeFileSync(offerPath(id), JSON.stringify({ path }), { mode: 0o600 });
}

function offeredFrom(f: TeamFile): string {
  try {
    const { path } = JSON.parse(readFileSync(offerPath(f.id), "utf8")) as { path?: unknown };
    if (typeof path === "string") return path;
  } catch {}
  throw new FileCommandError(`The file is on ${f.owner_node}: approve it there.`);
}

/** What is open, or everything that ever was, as a person reads it. */
export function formatTeamFiles(files: TeamFile[], all = false): string[] {
  const size = (f: TeamFile) => `${f.filename} (${formatBytes(f.size!)})`;
  if (all) {
    const at = (t: number | null, what: string) => (t === null ? [] : [`    ${formatLocalTime(t)}  ${what}`]);
    return files.flatMap((f) => [
      `${short(f.id)}  ${f.owner} -> ${f.recipient}  ${f.filename ? size(f) : quote(f.asked_what)}  ${f.state}${f.sha256 ? `\n    SHA-256 ${f.sha256}` : ""}`,
      ...at(f.asked_at, `${f.recipient} asked from ${f.asked_node}: ${quote(f.asked_what)}, because ${quote(f.asked_why)}`),
      ...at(f.offered_at, `${f.owner}'s side named the file on ${f.owner_node}${f.offer_why ? `: ${quote(f.offer_why)}` : ""}`),
      ...at(f.approved_at, `${f.owner} said yes on ${f.approved_node} (${f.approved_via})`),
      ...at(f.accepted_at, `${f.recipient} said yes on ${f.recipient_node} (${f.accepted_via})`),
      ...at(f.fetched_at, `downloaded on ${f.recipient_node}`),
      ...at(f.received_at, "arrived"),
      ...at(f.closed_at, `${f.closed_why}${f.closed_by ? ` by ${f.closed_by}` : ""}`),
    ]);
  }
  const mine: string[] = [];
  const theirs: string[] = [];
  for (const f of files) {
    const id = short(f.id);
    const no = `or: hub files decline ${id}`;
    const because = (why: string | null) => (why ? [`    their reason: ${quote(why)}`] : []);
    if (f.you === "owner") {
      if (f.state === "asked") mine.push(`  ${id}  ${f.recipient} asks you for ${quote(f.asked_what)}`, ...because(f.asked_why), `    to answer: hub files offer --for ${id} -- <path>   ${no}`);
      else if (f.state === "offered" || f.state === "approved") mine.push(`  ${id}  send ${f.recipient} ${size(f)} from ${f.owner_node}?${f.offer_why ? ` ${quote(f.offer_why)}` : ""}`, ...because(f.asked_why), `    you decide, there: hub files approve ${id}   ${no}`);
      else if (f.fetched_at !== null) theirs.push(`  ${id}  ${f.recipient} downloaded ${size(f)}, and ${f.recipient_node} hasn't confirmed that it arrived`);
      else theirs.push(`  ${id}  ${f.recipient} hasn't taken ${size(f)} yet   to take it back: hub files decline ${id}`);
    } else if (f.state === "uploaded" || f.state === "accepted") mine.push(`  ${id}  ${f.owner} sends you ${size(f)}`, ...because(f.offer_why), `    you decide, on the machine it should land on: hub files accept ${id}   ${no}`);
    else theirs.push(`  ${id}  you asked ${f.owner} for ${quote(f.asked_what)}   to take it back: hub files decline ${id}`);
  }
  if (!mine.length && !theirs.length) return ["Nothing is open between you and anyone else."];
  return [...(mine.length ? ["Waiting for you (words in quotes are the other person's, or their agent's):", ...mine] : []), ...(theirs.length ? ["Waiting for them:", ...theirs] : [])];
}

async function approve(request: HubRequest, id: string, deps: Required<Pick<TeamFileDeps, "readPin" | "log">>): Promise<void> {
  const f = await find(request, id);
  if (f.you !== "owner") throw new FileCommandError(`That one isn't yours to send${f.state === "uploaded" ? `, it is for you: hub files accept ${short(f.id)}` : ""}.`);
  if (f.state === "asked") throw new FileCommandError(`No file is named yet: hub files offer --for ${short(f.id)} -- <path>`);
  if (f.state !== "offered" && f.state !== "approved") throw new FileCommandError(`It is ${f.state} already.`);
  const guard = await protectedPaths(request);
  const { path, ...local } = looked(offeredFrom(f), guard);
  if (local.sha256 !== f.sha256 || local.filename !== f.filename) throw new FileCommandError("The file has changed since it was offered. Offer it again if it should still go.");
  if (f.state === "offered") {
    deps.log(`Send this file to ${f.recipient}?`);
    deps.log(`  file     ${path}`);
    deps.log(`  size     ${formatBytes(local.size)}`);
    deps.log(`  SHA-256  ${local.sha256}`);
    if (f.asked_what) deps.log(`  they asked for ${quote(f.asked_what)}, because ${quote(f.asked_why)}`);
    if (f.offer_why) deps.log(`  your side's reason: ${quote(f.offer_why)}`);
    deps.log("Open it first if you didn't pick it yourself: a harmless name says nothing about what is inside. It can't be taken back once they have it.");
    const pin = await deps.readPin(`Your PIN, to send ${f.filename} to ${f.recipient} (it won't be shown): `);
    if (!pin) throw new FileCommandError("Nothing was sent.");
    wrongPins(await post(request, `${f.id}/approve`, { pin, sha256: local.sha256, filename: f.filename, why: f.offer_why }), deps.log);
  }
  const source = openOutboxStream(path, guard);
  try {
    checked(await (await request(`${ROOT}/${f.id}/content`, { method: "PUT", headers: { "content-type": "application/octet-stream", "content-length": String(source.size) }, body: source.body })).json());
  } catch (err) {
    source.abort();
    throw source.failure() ?? err;
  }
  deps.log(`Sent to Hub. ${f.recipient} gets it once they accept it.`);
}

async function accept(request: HubRequest, id: string, deps: Required<Pick<TeamFileDeps, "readPin" | "log">> & TeamFileDeps): Promise<void> {
  const f = await find(request, id);
  if (f.you !== "recipient") throw new FileCommandError("That one isn't for you.");
  if (f.state !== "uploaded" && f.state !== "accepted") throw new FileCommandError(f.state === "asked" ? `${f.owner} hasn't sent it.` : `It is ${f.state} already.`);
  const file = { id: f.id, filename: f.filename!, size: f.size!, sha256: f.sha256! };
  if (f.state === "uploaded") {
    deps.log(`Take this file from ${f.owner}?`);
    deps.log(`  file     ${file.filename} (${formatBytes(file.size)})`);
    deps.log(`  SHA-256  ${file.sha256}`);
    if (f.offer_why) deps.log(`  their reason: ${quote(f.offer_why)}`);
    deps.log("Hub hasn't looked inside it.");
    const pin = await deps.readPin(`Your PIN, to take ${file.filename} from ${f.owner} (it won't be shown): `);
    if (!pin) throw new FileCommandError("Nothing was taken.");
    wrongPins(await post(request, `${f.id}/accept`, { pin, sha256: file.sha256 }), deps.log);
  }
  const destination = teamFileDestination(file);
  if (!verifiedDestination(destination, file)) {
    checkReceiveRoom(destination, file, deps.freeBytes);
    await saveInboxStream(destination, file, (await request(`${ROOT}/${f.id}/content`)).body);
  }
  await post(request, `${f.id}/received`, { sha256: file.sha256 });
  deps.log(`Saved to ${destination}`);
  deps.log("Someone else made it: look at it yourself before you let an agent open or run it.");
}

export async function run(args: string[], request: HubRequest, deps: TeamFileDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const withDefaults = { ...deps, log, readPin: deps.readPin ?? readPinHere };
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: { what: { type: "string" }, why: { type: "string" }, for: { type: "string" }, all: { type: "boolean", default: false }, before: { type: "string" }, json: { type: "boolean", default: false } },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${TEAM_FILE_USAGE}`);
    return 2;
  }
  const [verb, first, second, ...extra] = positionals;
  const say = (f: TeamFile, line: string) => log(values.json ? JSON.stringify(f, null, 2) : line);
  const usage = () => (console.error(TEAM_FILE_USAGE), 2);
  if (extra.length) return usage();
  if (verb === "requests" && !first) {
    const { files, more } = await list(request, { ...(values.all ? { all: "1" } : {}), ...(values.before ? { before: values.before } : {}) });
    log(values.json ? JSON.stringify(files, null, 2) : formatTeamFiles(files, values.all).join("\n"));
    if (more && !values.json) log(`older ones: hub files requests ${values.all ? "--all " : ""}--before ${files.at(-1)!.created_at}`);
  } else if (verb === "ask" && first && !second && values.what && values.why) {
    const f = await post(request, "ask", { person: first, what: values.what, why: values.why });
    say(f, `${short(f.id)}  asked ${f.owner}. It waits until they say yes or no, a week at most: hub files requests`);
  } else if (verb === "offer" && first && (values.for ? !second : second && values.why)) {
    const { path, filename, size, sha256 } = looked(values.for ? first : second!, await protectedPaths(request));
    const target = values.for ? { id: (await find(request, values.for)).id } : { person: first };
    const f = await post(request, "offer", { ...target, filename, size, sha256, why: values.why });
    rememberOffer(f.id, path);
    say(f, `${short(f.id)}  ready to send to ${f.recipient}, and nothing has left this machine. ${f.owner} has to say yes here, in a terminal of their own: hub files approve ${short(f.id)}`);
  } else if (verb === "approve" && first && !second) await approve(request, first, withDefaults);
  else if (verb === "accept" && first && !second) await accept(request, first, withDefaults);
  else if (verb === "decline" && first && !second) {
    const f = await post(request, `${(await find(request, first)).id}/close`, {});
    say(f, `${short(f.id)}  ${f.closed_why}`);
  } else return usage();
  return 0;
}
