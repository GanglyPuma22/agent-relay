import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { excerptsFor, putRight, riskOf, sentencesOf, toCheck } from "../src/server/ask-check.ts";
import { computersIn, computersOf, namesIn, newestMentions } from "../src/server/ask-names.ts";
import { ask, namesToFollow, type AskDeps } from "../src/server/ask.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { ingestBatch } from "../src/server/ingest.ts";
import type { LlmTarget } from "../src/server/llm.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { search, type RetrieveRequest } from "../src/server/search.ts";
import { shareProject, syncTeam, viewerOf, type Viewer } from "../src/server/team.ts";
import type { HubConfig } from "../src/config/schema.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-20T12:00:00Z");
const TARGET: LlmTarget = { name: "one", baseUrl: "https://llm.example/v1", model: "m", apiKey: "k" };

/** [computer, session, days ago, who, text, repo]. Sessions are in the order given. */
type Line = [string, string, number, "user" | "assistant" | "tool_result", string, string?];

function dbWith(lines: Line[]) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-fewer-")), "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const seq = new Map<string, number>();
  for (const [node, id, days, role, text, repo] of lines) {
    const n = (seq.get(id) ?? 0) + 1;
    seq.set(id, n);
    const ts = NOW - days * DAY;
    ingestBatch(db, node, {
      harness: "claude",
      sessions: [{ native_id: id, kind: "main", title: `About ${id}`, repo, started_at: ts, last_event_at: ts }],
      events: [{ session_native_id: id, seq: n, ts, role, text, orig_len: text.length, raw_pos: n }],
      source_health: { state: "ok" },
    }, ts);
  }
  return db;
}

interface Sent {
  step: "plan" | "pick" | "answer" | "check";
  system: string;
  user: string;
  thinking?: string;
}

/** Runs one ask with replies by step, and says what each call was sent. */
async function run(db: ReturnType<typeof dbWith>, q: string, replies: Partial<Record<Sent["step"], unknown>>, extra: Partial<AskDeps> = {}, viewer?: Viewer) {
  const sent: Sent[] = [];
  const f = (async (_: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[]; reasoning_effort?: string };
    const system = body.messages[0]!.content;
    const step = system.includes("into search queries") ? "plan" : system.includes("to read in full") ? "pick" : system.startsWith("You check sentences") ? "check" : "answer";
    sent.push({ step, system, user: body.messages.at(-1)!.content, thinking: body.reasoning_effort });
    const reply = step in replies ? replies[step] : step === "plan" ? { queries: [] } : step === "pick" ? { pick: [] } : { answer: "ok [1]", cited: [1] };
    if (reply === 500) return new Response("no", { status: 500 });
    return Response.json({ choices: [{ message: { content: JSON.stringify(typeof reply === "function" ? reply(sent.at(-1)!) : reply) } }] });
  }) as typeof fetch;
  const logs: string[] = [];
  const res = await ask({ db, targets: [TARGET], retrieve: async (req) => search(db, req, NOW), maxRounds: 1, timeoutMs: 5000, fetch: f, now: () => NOW, log: (m) => logs.push(m), ...extra }, { q, viewer });
  return { res, sent, logs, of: (step: Sent["step"]) => sent.filter((s) => s.step === step) };
}

const block = (prompt: string, words: string) => prompt.split(/\n\n(?=\[\d+\] )/).find((b) => b.includes(words));

describe("pull requests and branches", () => {
  test("are found however they are written, and paths, versions and other numbers are not", () => {
    expect(namesIn("PR #65, pull/12, the pull request 7 and (#8), MR 9; feat/right-passage. PR65 again").map((n) => n.label)).toEqual(["PR 65", "PR 12", "PR 7", "PR 8", "PR 9", "feat/right-passage"]);
    expect(namesIn("PRs #61, #64 and 66 merged, then merged #67").map((n) => n.label)).toEqual(["PR 61", "PR 64", "PR 66", "PR 67"]);
    expect(namesIn("Merged PR 65, 12 tests added; PR 70 and 3 tests; PR 71 and #72, PR-73").map((n) => n.label)).toEqual(["PR 65", "PR 70", "PR 71", "PR 72", "PR 73"]);
    expect(namesIn("docs/team.md, claude/settings.json, v1.2, 65 tests, issue&#39;s, abc#4, PR 1.5, src/feat/x, issue #12, step #2, CR2032, docker pull 3 images, #123456")).toEqual([]);
  });

  test("the newest message that says how far one is comes first; other repositories, longer numbers and tool output don't count", () => {
    const db = dbWith([
      ["box", "old", 9, "assistant", "PR 65 is a draft for now", "hub"],
      ["box", "merged", 3, "assistant", `${"long story ".repeat(80)}and then I merged PR #65`, "hub"],
      ["box", "plain", 2, "user", "what was PR 65 about?", "hub"],
      ["box", "list", 1, "tool_result", "PR 65 open", "hub"],
      ["box", "more", 1, "assistant", "PR 650 is open", "hub"],
      ["box", "game", 1, "assistant", "PR 65 is closed", "game"],
    ]);
    const name = namesIn("PR 65")[0]!;
    const found = newestMentions(db, name, {}, "hub", NOW, 3);
    expect(found.map((m) => m.title)).toEqual(["About merged", "About old", "About plain"]);
    expect(found[0]!.snippet).toEndWith("merged PR #65");
    expect(found[0]!.snippet.length).toBeLessThan(330);
    expect(newestMentions(db, name, {}, null, NOW, 1)[0]!.title).toBe("About game");
    expect(newestMentions(db, name, { repo: "game" }, "hub", NOW, 9)).toHaveLength(1); // the asker's own filter wins
    expect(newestMentions(db, name, { since: "4d" }, "hub", NOW, 9)).toHaveLength(2);
  });

  test("a list names each, a question about one isn't news of it, and a session without a repository counts", () => {
    const db = dbWith([
      ["box", "draft", 9, "assistant", "PR 64 is still a draft", "hub"],
      ["box", "list", 4, "assistant", "PRs #61, #63 and #64 merged"],
      ["box", "ask1", 3, "user", "is PR 64 merged?", "hub"],
      ["box", "ask2", 2, "user", "Tell me, is PR 64 live? Or closed?", "hub"],
      ["box", "ask3", 1, "assistant", "Should I merge PR 64 now?", "hub"],
    ]);
    const name = namesIn("PR 64")[0]!;
    expect(newestMentions(db, name, {}, "hub", NOW, 3).map((m) => m.title)).toEqual(["About list", "About draft", "About ask3"]);
    expect(newestMentions(db, name, {}, "hub", NOW, 1, (m) => m.title === "About list")[0]!.title).toBe("About draft");
    expect(newestMentions(db, name, { repo: "hub" }, "hub", NOW, 1)[0]!.title).toBe("About draft"); // asked for one repository only
  });

  test("a report is news though it ends in a question, and one in another folder that names the repository counts", () => {
    const db = dbWith([
      ["box", "older", 9, "assistant", "PR 64 is blocked", "hub"],
      ["box", "elsewhere", 7, "assistant", "PR 64 of Hub is ready for review", "home"],
      ["box", "comma", 5, "assistant", "PR 64 is merged, want me to deploy it?", "hub"],
      ["box", "report", 3, "assistant", "Done:\n\n- PR 64 merged and live\n- docs updated\n\nWant me to start on the next one?", "hub"],
      ["box", "only-asks", 2, "user", "is PR 64 (v1.2) live?", "hub"],
      ["box", "other", 1, "assistant", "PR 64 of the shed is closed", "home"],
      ...Array.from({ length: 60 }, (_, i): Line => ["box", `noise${i}`, 1, "assistant", `PR 57 is up, 64 tests added, run ${i}`, "hub"]),
    ]);
    expect(newestMentions(db, namesIn("PR 64")[0]!, {}, "hub", NOW, 9).map((m) => m.title)).toEqual(["About report", "About comma", "About elsewhere", "About older", "About only-asks"]);
  });

  test("those in the question are followed, and those two of the first passages speak of, in their repository", () => {
    const first = [
      { excerpt: "PR 1 and PR 2", repo: "hub" },
      { excerpt: "PR 2, PR 3", repo: "hub" },
      { excerpt: "PR 1", repo: "game" },
      { excerpt: "PR 1", repo: "game" },
    ];
    expect(namesToFollow("is PR 9 live?", first).map((n) => [n.name.label, n.repo])).toEqual([["PR 9", undefined], ["PR 1", "game"], ["PR 2", "hub"]]);
  });

  test("the last word on a pull request is shown though no search found it", async () => {
    const db = dbWith([
      ["box", "work", 9, "assistant", "The passage picker is in PR 65, still a draft", "hub"],
      ["box", "other", 1, "assistant", "Cleaned up, and merged PR 65 on the way", "hub"],
    ]);
    const { of } = await run(db, "how far is the passage picker in PR 65?", {}, { retrieve: async (req) => search(db, { ...req, q: "passage picker" }, NOW) });
    const shown = block(of("answer")[0]!.user, "merged PR 65");
    expect(shown).toMatch(/^\[2\] .* · repo hub · .*· one of the newest messages about PR 65\n/);
    expect(block(of("answer")[0]!.user, "still a draft")).toContain("one of the newest messages");
  });
});

test("what was said later is searched for once more, from the middle of what was found on, and comes among the first", async () => {
  const old = Array.from({ length: 40 }, (_, i): Line => ["box", `old${i}`, 30 - i / 10, "assistant", `exporter queue exporter queue note ${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))}`]);
  const db = dbWith([...old, ["box", "new", 1, "assistant", `${"unrelated words here ".repeat(60)} the exporter writes to a new folder now`]]);
  const asked: RetrieveRequest[] = [];
  const retrieve = async (req: RetrieveRequest) => {
    asked.push(req);
    const res = search(db, req, NOW);
    // As live: a long message about something else ranks far down.
    return req.since ? res : { ...res, results: res.results.filter((r) => r.title !== "About new") };
  };
  const { of } = await run(db, "exporter", { plan: { queries: ["queue", "exporter queue", "exporter format"] } }, { retrieve });
  const again = asked.filter((r) => r.since);
  expect(again.map((r) => r.q)).toEqual(["exporter", "queue"]);
  const from = Date.parse(again[0]!.since!);
  expect(from).toBeGreaterThan(NOW - 31 * DAY);
  expect(from).toBeLessThan(NOW - DAY);
  expect(of("pick")[0]!.user.split("\n").findIndex((l) => l.includes("About new"))).toBeLessThan(15);
  expect(of("answer")[0]!.user).toContain("new folder now");
});

test("the search among newer messages brings no copies when it finds nothing else", async () => {
  const db = dbWith([["box", "a", 9, "assistant", "the invoice exporter is on port 17"], ["box", "b", 1, "user", "# AGENTS.md instructions for invoice exporter <INSTRUCTIONS>exporter rules</INSTRUCTIONS>"]]);
  expect((await run(db, "invoice exporter", {})).of("answer")[0]!.user).not.toContain("exporter rules");
});

test("a time window of the plan's that finds nothing is dropped, whatever is known of a pull request", async () => {
  const db = dbWith([["box", "a", 9, "assistant", "PR 71 brings the date parser", "hub"], ["box", "b", 8, "assistant", "date parser notes", "hub"]]);
  const { of } = await run(db, "what of the date parser in PR 71?", { plan: { queries: ["date parser"], since: "2d" } });
  expect(of("answer")[0]!.user).toContain("date parser notes");
});

test("a picked message is shown longer than the others", async () => {
  const text = (id: string) => `${id} vault ${"filler ".repeat(230)}END-${id} ${"more ".repeat(600)}`;
  const ids = Array.from({ length: 30 }, (_, i) => `s${String.fromCharCode(97 + (i % 26))}${i < 26 ? "" : "x"}`);
  const db = dbWith(ids.flatMap((id, i): Line[] => [["box", id, 3 + i / 100, "user", `please look into the lock of ${id}`], ["box", id, 3 + i / 100, "assistant", text(id)]]));
  const { of } = await run(db, "vault", { pick: (s: Sent) => ({ pick: [Number(/\[(\d+)\] [^\n]*About sd /.exec(s.user)![1])] }) });
  expect(of("pick")[0]!.user).toContain("About sd · assistant: ");
  const prompt = of("answer")[0]!.user;
  expect(prompt).toContain("END-sd");
  expect(prompt.match(/END-/g)).toHaveLength(1);
});

describe("computers", () => {
  const lines: Line[] = [
    ["atticpc", "a", 3, "assistant", "the disk check found 12 gigabytes free"],
    ["office-pc", "b", 2, "assistant", "the disk check found 900 gigabytes free"],
    ["office-pc", "c", 1, "assistant", "the disk check on Atticpc found 14 gigabytes, all told"],
  ];

  test("a name counts only whole", () => {
    expect(computersIn("on Atticpc, not on office-pc-2 or pipeline", ["atticpc", "office-pc", "pi"])).toEqual(["atticpc"]);
  });

  test("the model is told which one is asked about, and which excerpts aren't about it", async () => {
    const { of } = await run(dbWith(lines), "what did the disk check on atticpc find?", {});
    const prompt = of("answer")[0]!.user;
    expect(prompt).toContain("\nComputers in Hub: atticpc, office-pc. The question is about atticpc: ");
    expect(block(prompt, "900 gigabytes")).toContain("(ran on office-pc and doesn't name atticpc)");
    expect(block(prompt, "12 gigabytes")).not.toContain("(ran on");
    expect(block(prompt, "14 gigabytes")).not.toContain("(ran on");
    // Named far from the part that is shown: still about it.
    const far = dbWith([...lines, ["office-pc", "d", 1, "assistant", `On Atticpc I ran it all. ${"filler ".repeat(600)} the disk check found 16 gigabytes in the end ${"filler ".repeat(600)}`]]);
    const long = block((await run(far, "what did the disk check on atticpc find?", {})).of("answer")[0]!.user, "16 gigabytes");
    expect(long).not.toContain("On Atticpc");
    expect(long).not.toContain("(ran on");
    // No name, no remark.
    const other = (await run(dbWith(lines), "what did the disk check find?", {})).of("answer")[0]!.user;
    expect(other).toContain("\nComputers in Hub: atticpc, office-pc.\n");
    expect(other).not.toContain("(ran on");
  });
});

test("a finding that differs only in a number is shown each time, a prompt that does only once", async () => {
  const db = dbWith([1, 2, 3].flatMap((d): Line[] => [["box", `run${d}`, d, "user", `nightly disk check number ${d}: ${"look at every disk and say what you find. ".repeat(6)}`], ["box", `run${d}`, d, "assistant", `disk check: ${d}0 of 40 clean`]]));
  const prompt = (await run(db, "disk check", {})).of("answer")[0]!.user;
  expect(prompt.match(/of 40 clean/g)).toHaveLength(3);
  expect(prompt.match(/^nightly disk check number/gm)).toHaveLength(1);
});

test("the notes come before the answer, and are no part of it", async () => {
  const { res, of } = await run(dbWith([["box", "a", 3, "assistant", "the pump is a Tefen"]]), "which pump?", { answer: { notes: ["[1] box, done, still so"], answer: "A Tefen [1, 1].", cited: [1] } });
  expect(of("answer")[0]!.system).toContain('{"notes": [strings], "answer": string');
  expect(res.answer).toBe("A Tefen [1][1].");
});

describe("the check", () => {
  test("splits an answer into sentences with their sources, and keeps those that are easily wrong", () => {
    const answer = "PR 65 is still a draft [1]. The word came from Dutch [2].\n- **Now:** it runs v4.1 on Atticpc. [3][4]\n- Nothing was tried!\nIt is blue";
    expect(sentencesOf(answer).map((s) => s.text)).toEqual(["PR 65 is still a draft [1].", "The word came from Dutch [2].", "**Now:** it runs v4.1 on Atticpc. [3][4]", "Nothing was tried!", "It is blue"]);
    for (const s of sentencesOf(answer)) expect(answer.slice(s.start, s.start + s.text.length)).toBe(s.text);
    expect(toCheck(answer, ["atticpc"]).map((s) => s.text)).toEqual(["PR 65 is still a draft [1].", "**Now:** it runs v4.1 on Atticpc. [3][4]", "Nothing was tried!"]);
    expect(sentencesOf("1. It runs on e.g. the Pi, i.e. at home [1]. Yes").map((s) => s.text)).toEqual(["It runs on e.g. the Pi, i.e. at home [1].", "Yes"]);
    expect(riskOf("The word came from Dutch", ["atticpc"])).toBe(0);
  });

  test("a sentence comes with what it cites, what was found for it and later excerpts about the same", () => {
    const e = (n: number, excerpt: string) => ({ n, ts: n, excerpt });
    const evidence = [e(1, "greenhouse pump was a Marlow"), e(2, "the greenhouse pump is the Tefen model now"), e(3, "a recipe"), e(4, "older greenhouse pump model list")].map((x) => (x.n === 4 ? { ...x, ts: 0 } : x));
    const [s] = sentencesOf("The greenhouse pump model is a Marlow now [1].");
    expect(excerptsFor([s!], evidence, [e(9, "fresh")]).map((x) => x.n)).toEqual([1, 2, 9]);
  });

  test("puts right only what a shown excerpt proves wrong", () => {
    const answer = "It is a draft [1]. It is small [2]. It is new.";
    const sentences = sentencesOf(answer);
    const fix = (f: Partial<{ sentence: number; problem: string; excerpt: number; instead: string }>) => putRight(answer, sentences, [{ sentence: 1, problem: "outdated", excerpt: 3, instead: "It was merged [3].", ...f }], new Set([1, 3]));
    expect(fix({})).toEqual({ answer: "It was merged [3]. It is small [2]. It is new.", faults: 1 });
    expect(fix({ instead: "It was merged." }).answer).toStartWith("It was merged [3]. It is small");
    expect(fix({ instead: "" }).answer).toBe("It is small [2]. It is new.");
    for (const f of [{ problem: "none" }, { excerpt: 2 }, { sentence: 4 }, { sentence: 0 }, { sentence: 2, problem: "not_in_excerpts" }, { sentence: 3, problem: "not_in_excerpts" }]) expect(fix(f)).toEqual({ answer, faults: 0 });
    // A list keeps its marks, an item with nothing left goes, and what isn't put right isn't touched.
    const list = "Set `a    = 1` first:\n1. It runs on e.g. the Pi [1].\n2. It is off [1].  \n   - It is old [1].";
    const items = sentencesOf(list);
    const put = (f: object[]) => putRight(list, items, f.map((x) => ({ sentence: 2, problem: "outdated", excerpt: 3, instead: "1. It runs on Atticpc [3].", ...x })), new Set([1, 3])).answer;
    expect(put([])).toBe(list);
    expect(put([{}])).toBe(list.replace("It runs on e.g. the Pi [1].", "It runs on Atticpc [3]."));
    expect(put([{ sentence: 3, instead: "" }])).toBe("Set `a    = 1` first:\n1. It runs on e.g. the Pi [1].\n   - It is old [1].");
    // Nothing with a source left: the first answer stands.
    expect(putRight("It is a draft [1].", sentencesOf("It is a draft [1]."), [{ sentence: 1, problem: "outdated", excerpt: 1, instead: "" }], new Set([1])).answer).toBe("It is a draft [1].");
  });

  const lines: Line[] = [
    ["box", "work", 9, "assistant", "The date parser is up for review as PR 71", "hub"],
    ["box", "other", 1, "assistant", "Tidied the shed, and PR 71 was closed without merging", "hub"],
  ];
  // The search and the question name no pull request, so only the check can find the later message.
  const retrieve = (db: ReturnType<typeof dbWith>) => async (req: RetrieveRequest) => search(db, req, NOW);
  const draft = { answer: "It is open as PR 71 [1]. The parser is for a date [1].", cited: [1] };

  test("looks up the newest word on what the answer speaks of, and is off without its setting", async () => {
    const db = dbWith(lines);
    const check = (s: Sent) => ({ faults: [{ sentence: 1, problem: "outdated", excerpt: Number(/\[(\d+)\] [^\n]*\n(?:\([^\n]*\n)?Tidied/.exec(s.user)![1]), instead: "It was PR 71, closed without merging [2]." }] });
    const on = await run(db, "where is the date parser?", { answer: draft, check }, { retrieve: retrieve(db), check: {} });
    expect(on.of("answer")[0]!.user).not.toContain("Tidied");
    expect(on.of("check")).toHaveLength(1);
    expect(on.of("check")[0]!.user).toContain("Sentences:\n1. It is open as PR 71 [1].\n\nExcerpts:");
    expect(on.of("check")[0]!.thinking).toBe("low");
    expect(on.res.answer).toBe("It was PR 71, closed without merging [2]. The parser is for a date [1].");
    expect(on.res.citations.map((c) => c.n)).toEqual([1, 2]);
    expect(on.logs).toContain("check: 1 claims with a fault, 0 parts left out, answer changed");
    const off = await run(db, "where is the date parser?", { answer: draft, check }, { retrieve: retrieve(db) });
    expect([off.of("check").length, off.res.answer]).toEqual([0, draft.answer]);
  });

  test("a number that stood for no excerpt doesn't come to mean one the check brings in", async () => {
    const db = dbWith(lines);
    const { res, of } = await run(db, "where is the date parser?", { answer: { answer: "It is open as PR 71 [1][2]. It is new [2].", cited: [1, 2] }, check: { faults: [] } }, { check: {} });
    expect(of("check")[0]!.user).toContain("[2] box");
    expect(res.answer).toBe("It is open as PR 71 [1]. It is new .");
    expect(res.citations.map((c) => c.n)).toEqual([1]);
  });

  test("a check that fails, or an answer with nothing to check, changes nothing", async () => {
    const db = dbWith(lines);
    for (const check of [500, "no", { faults: "x" }]) expect((await run(db, "where is the date parser?", { answer: draft, check }, { check: {} })).res.answer).toBe(draft.answer);
    const calm = await run(db, "what is the parser for?", { answer: { answer: "A date [1].", cited: [1] } }, { check: {} });
    expect(calm.of("check")).toHaveLength(0);
  });
});

test("in team mode, what others keep private is neither looked up by name nor counted among the computers", async () => {
  const db = dbWith([
    ["ana-laptop", "mine", 9, "assistant", "The date parser is up as PR 71", "hub"],
    ["ben-laptop", "theirs", 1, "assistant", "Tidied up, and PR 71 was closed, password: hunter2hunter2", "hub"],
  ]);
  const config = { nodes: { "ana-laptop": {}, "ben-laptop": {} }, team: { people: { ana: { nodes: ["ana-laptop"] }, ben: { nodes: ["ben-laptop"] } } } } as unknown as HubConfig;
  syncTeam(db, config, NOW);
  const name = namesIn("PR 71")[0]!;
  expect(() => newestMentions(db, name, {}, "hub", NOW, 3)).toThrow(/without a viewer/);
  expect(() => computersOf(db)).toThrow(/without a viewer/);
  const answer = { answer: "It is open as PR 71 [1].", cited: [1] };
  const once = async () => {
    const viewer = viewerOf(config, "ana-laptop")!;
    const r = await run(db, "where is the date parser in PR 71?", { answer, check: { faults: [] } }, { check: {}, retrieve: async (req) => search(db, { ...req, q: "date parser" }, NOW) }, viewer);
    return { sent: r.sent.map((s) => s.user).join("\n"), seen: [...viewer.seen] };
  };
  const before = await once();
  expect(before.sent).toContain("The date parser is up as PR 71");
  expect(before.sent).not.toMatch(/Tidied|ben-laptop/);
  expect(before.seen).toEqual(["ana-laptop:claude:mine"]);
  shareProject(db, config, viewerOf(config, "ben-laptop")!, { project: "hub", with: "ana", level: "full" }, NOW);
  const after = await once();
  expect(after.sent).toContain("PR 71 was closed");
  expect(after.sent).not.toContain("hunter2");
  expect(after.seen.sort()).toEqual(["ana-laptop:claude:mine", "ben-laptop:claude:theirs"]); // so the read is logged
});
