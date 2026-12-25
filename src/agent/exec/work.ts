/**
 * Whether a run that ended normally did any work. A harness calls a turn that ran into a broken machine a
 * success, and an agent that forgets the HUB_BLOCKED line (or answers in JSON, where it can't write one)
 * would then count as done. So two things have to agree before hub says "blocked": nothing the run tried
 * could run, and its own message says so. Either one alone leaves the state as it is; the requester is told
 * (shared/work.ts) and can read the message.
 */
import type { RunWork } from "../../shared/api.ts";
import { plainApostrophes } from "../../shared/work.ts";

/** A longer message carries a result of some kind, whatever it says first. */
const MAX_PROSE_CHARS = 1000;
/** The opening sentence says that nothing was done, not only that one thing wasn't. */
const NOTHING_DONE =
  /\bnothing (was |could be )?(done|read|run|reviewed|checked|started)\b(?! wrong)|\bno (commands?|tools?) (could|would) (be )?run\b|\b(could not|couldn't|unable to) run (any|a single) (command|tool)/i;
/** The opening sentence says that something wasn't done... */
const NOT_DONE = /\b(could not|couldn't|cannot|can't|unable to|(was not|wasn't) able to) (run|read|open|access|start|create|write|edit|inspect|list|execute|load|proceed|continue|begin|complete)\b/i;
/** ...and the message says that this machine is why. */
const MACHINE = /\b(command|execution|shell|tool|sandbox|runner|host|executable)s?\b[^.!?\n]{0,80}\b(missing|failed|could not|couldn't|not found|unavailable|(won't|wouldn't|would not|does not|doesn't) start)\b|\bno shell\b/i;
/** Every other sentence speaks of the failure too. One that doesn't is a result, and a job with a result isn't blocked. */
const OF_THE_FAILURE = /\b(missing|failed|could not|couldn't|unable|refused|denied|not found|unavailable|blocked|nothing|unchanged|stopped|no (files?|changes?|commands?|tests?|shell)|(not|n't) start)\b|n't start\b/i;
/** It couldn't do one thing and did another. */
const WENT_ON = /\b(but|however|instead|nonetheless|nevertheless|still|although|though)\b/i;

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/^[\s#>*_-]+|[*_\s]+$/g, "")).filter(Boolean);
}

/** The whole message as a JSON object (alone, or as the only code block), or undefined. */
export function jsonMessage(text: string | undefined): Record<string, unknown> | undefined {
  const t = text?.trim() ?? "";
  const body = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(t)?.[1]?.trim() ?? t;
  if (!body.startsWith("{")) return undefined;
  try {
    const v: unknown = JSON.parse(body);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The opening sentence is about this run, not about what it was asked to look at. Widen this list with care:
 * test/fixtures/exec/final-messages.json holds what must not be called blocked.
 */
const OWN =
  /^(?:(?:I|we) (?:could|was|were|can)|(?:could not|couldn't|unable to|cannot|can't) |blocked(?: before|, nothing)|the (?:run|job|task|trial|work) was blocked before|nothing (?:was|could be) \w+\W*$|no (?:commands?|tools?) could (?:be )?run(?: here)?\W*$)/i;
/** The words of a review or an answer. A job that uses them may have given one, whatever it couldn't do. */
const ANSWER = /\b(tests?|suite|diff|patch|lint|bugs?|findings?|issues?|review found|merge|line \d+|your)\b/i;

/** `broken`: the machine kept calls from running. With refusals only it has to be plain: a run often goes on without a refused command. */
function proseSaysNothingDone(text: string, broken: boolean): boolean {
  const all = sentences(plainApostrophes(text.trim()));
  // A title ("Result") says nothing by itself: the sentence after it is the opening one.
  const said = all.length > 1 && !/[.!?:]$/.test(all[0]!) && all[0]!.split(/\s+/).length <= 4 && !OF_THE_FAILURE.test(all[0]!) ? all.slice(1) : all;
  if (!said.length || WENT_ON.test(said.join(" ")) || !said.slice(1).every((s) => OF_THE_FAILURE.test(s))) return false;
  if (!OWN.test(said[0]!) || ANSWER.test(said.join(" "))) return false;
  // A file name's dot ends no sentence.
  const whole = said.join(" ").replaceAll(/(?<=\w)\.(?=\w)/g, "_");
  const machine = MACHINE.test(whole);
  if (/\bblocked before\b/i.test(said[0]!)) return machine || /\b(refused|denied|approval)\b/i.test(whole);
  return NOTHING_DONE.test(said[0]!) || (broken && machine && NOT_DONE.test(said[0]!));
}

/** Fields that say what went wrong rather than hold a result. */
const WHY_NOT = /^(limits?|limitations?|blockers?|blocked|errors?|problems?|notes?|reason|message|summary|status|state|outcome|title|id)$/i;

/** A JSON answer with no result in it that calls itself blocked, or whose one filled list says why nothing was done. */
function jsonSaysNothingDone(v: Record<string, unknown>, broken: boolean): boolean {
  const empty = (x: unknown) => x === null || x === "" || (Array.isArray(x) && !x.length);
  const lists = Object.values(v).filter(Array.isArray);
  if (!lists.length || Object.entries(v).some(([k, x]) => !WHY_NOT.test(k) && !empty(x))) return false;
  const outcome = [v.status, v.state, v.outcome].find((s) => typeof s === "string" && s.trim()) as string | undefined;
  const whys = Object.values(v).flat().filter((x): x is string => typeof x === "string" && Boolean(x.trim()));
  // "blocked" may be what was found out about something else: it counts with this machine as the reason.
  if (outcome !== undefined) return broken && /^blocked$/i.test(outcome.trim()) && whys.some((x) => MACHINE.test(plainApostrophes(x))) && !ANSWER.test(whys.join(" "));
  return whys.length > 0 && proseSaysNothingDone(whys.join("\n"), broken);
}

/** What stopped a run that ended normally without having done anything, or undefined: then it stands as it ended. */
export function nothingRan(finalText: string | undefined, work: RunWork | undefined): string | undefined {
  if (!work || work.ran > 0 || !finalText) return undefined;
  const broken = work.failed > 0 || work.no_commands === true;
  if (!broken && !work.refused) return undefined;
  const json = jsonMessage(finalText);
  const said = json ? jsonSaysNothingDone(json, broken) : finalText.trim().length <= MAX_PROSE_CHARS && proseSaysNothingDone(finalText, broken);
  if (!said) return undefined;
  return `nothing the run tried could run${work.problem ? `: ${work.problem}` : work.refused ? ": every tool call was refused" : ""}`;
}
