import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILLS, renderSkill, run as skillRun } from "../src/cli/skill.ts";
import { run as skillsRun } from "../src/cli/skills.ts";
import { main } from "../src/main.ts";
import {
  atomicWrite,
  classify,
  contentHash,
  managedSkillRoots,
  managedSkillStatus,
  parseCopy,
  refreshManagedSkills,
  refreshManagedSkillsQuietly,
  withHeader,
} from "../src/shared/managed-skills.ts";

const MAIN_SRC = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");
const VERBS = new Set([...MAIN_SRC.matchAll(/case "([a-z_-]+)":/g)].map((m) => m[1]!));
/** Verbs whose next word is a subcommand (the others take free text or flags next). */
const SUBCOMMAND_VERBS = new Set(["runs", "service", "files", "quota", "skills", "skill", "agent", "server", "admin", "review", "note"]);

async function quiet<T>(fn: () => Promise<T> | T): Promise<{ value: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
  try {
    return { value: await fn(), stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

/** What the real CLI prints for `hub <verb> [sub] --help`. */
const helpCache = new Map<string, string>();
async function helpFor(verb: string, sub?: string): Promise<string> {
  const key = `${verb} ${sub ?? ""}`;
  if (!helpCache.has(key)) {
    const { stdout, stderr } = await quiet(() => main(sub ? [verb, sub, "--help"] : [verb, "--help"]));
    helpCache.set(key, `${stdout}\n${stderr}`);
  }
  return helpCache.get(key)!;
}

/** `hub runs wait`, `hub runs [list]`, `hub service show|wait`. */
const subRe = (verb: string, sub: string) => new RegExp(`hub ${verb} \\[?(?:[a-z-]+\\|)*${sub}\\b`);

/**
 * The part of a help text that documents one subcommand: its usage line(s) (`hub runs wait ...`,
 * or `hub runs [list]`) and their continuation lines. When the help has no such line (a
 * subcommand that prints only its own usage), the whole help is that subcommand's.
 */
function subcommandSection(help: string, verb: string, sub: string): string {
  const starts = subRe(verb, sub);
  const picked: string[] = [];
  let inside = false;
  for (const line of help.split("\n")) {
    if (starts.test(line)) { inside = true; picked.push(line); continue; }
    if (inside && /^\s+(\[|--)/.test(line) && !/hub /.test(line)) { picked.push(line); continue; }
    inside = false;
  }
  return picked.length ? picked.join("\n") : help;
}

/** Every `hub ...` command a skill teaches: inline code spans and lines in fenced blocks. */
function commandsIn(markdown: string): string[] {
  // The section naming verbs that don't exist is checked separately, the other way round.
  const text = markdown.replace(/\\`/g, "`").replace(/## Verbs that do not exist[\s\S]*?(?=\n## |$)/, "");
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (!fenced) continue;
    const at = line.search(/(^|\| )hub /);
    if (at >= 0) out.push(line.slice(line.indexOf("hub ", at)).replace(/#.*$/, ""));
  }
  for (const m of text.matchAll(/`(hub [^`]+)`/g)) out.push(m[1]!);
  return out;
}

async function checkCommand(cmd: string): Promise<string[]> {
  const tokens = cmd.replace(/[[\]()]/g, " ").split(/\s+/).filter(Boolean);
  const verb = tokens[1]!;
  if (verb.startsWith("-")) return ["--help", "-h", "--version", "-v"].includes(verb) ? [] : [`${cmd}: unknown top-level flag ${verb}`];
  if (!VERBS.has(verb)) return [`${cmd}: unknown verb "${verb}"`];
  const problems: string[] = [];
  const flags = tokens.slice(2).map((t) => /^--([a-z][a-z-]*)/.exec(t)?.[1]).filter((f): f is string => !!f && f !== "help");
  const sub = tokens[2];
  const subs = SUBCOMMAND_VERBS.has(verb) && sub && /^[a-z][a-z|-]*$/.test(sub) ? sub.split("|") : [];
  if (subs.length === 0) {
    const help = await helpFor(verb);
    for (const f of flags) if (!help.includes(`--${f}`)) problems.push(`${cmd}: hub ${verb} --help has no --${f}`);
    return problems;
  }
  for (const s of subs) {
    const help = await helpFor(verb, s);
    if (!subRe(verb, s).test(help) && !(verb === "skill" && help.includes(s))) {
      problems.push(`${cmd}: hub ${verb} has no subcommand "${s}"`);
      continue;
    }
    const section = subcommandSection(help, verb, s);
    for (const f of flags) if (!section.includes(`--${f}`)) problems.push(`${cmd}: hub ${verb} ${s} has no --${f}`);
  }
  return problems;
}

describe("hub skill print: the single source", () => {
  test("every hub command in every printed skill names a real verb, subcommand and per-subcommand flag", async () => {
    for (const [name, text] of Object.entries(SKILLS)) {
      const commands = commandsIn(text);
      expect(commands.length).toBeGreaterThan(name === "hub" ? 30 : 2);
      const problems = (await Promise.all(commands.map(checkCommand))).flat();
      expect({ skill: name, problems }).toEqual({ skill: name, problems: [] });
    }
  });

  test("the validator catches guessed verbs, subcommands and flags of another subcommand", async () => {
    expect(await checkCommand("hub dispatch --to x")).not.toEqual([]);
    expect(await checkCommand("hub runs inspect r123456")).not.toEqual([]);
    expect(await checkCommand("hub service list")).not.toEqual([]);
    expect(await checkCommand("hub show abc --around 3")).not.toEqual([]);
    expect(await checkCommand("hub runs wait r123456 --allow-command x")).not.toEqual([]);
    expect(await checkCommand("hub runs show r123456 --timeout 5")).not.toEqual([]);
    expect(await checkCommand("hub quota clear codex --for 2h")).not.toEqual([]);
    expect(await checkCommand("hub service targets --environment claude")).not.toEqual([]);
    expect(await checkCommand("hub service wait library:corpus <id> --timeout 60 --json")).toEqual([]);
    expect(await checkCommand("hub runs reply r123456 --allow-command x --wait --json")).toEqual([]);
  });

  test("the verbs the skill warns about really are refused by the CLI", async () => {
    for (const verb of ["dispatch", "nodes"]) {
      const { value } = await quiet(() => main([verb]));
      expect(value).toBe(2);
    }
    expect(SKILLS.hub!).toContain("## Verbs that do not exist");
  });

  test("the hub skill covers services, research, antigravity, files and dispatch-then-wait", () => {
    const hub = SKILLS.hub!.replace(/\\`/g, "`");
    for (const needle of [
      "hub service dispatch",
      "hub service wait",
      "exit `3` means it is still pending",
      "--profile research",
      "laptop:antigravity",
      "hub files send --to",
      "## Dispatch, get the id, come back later",
      "hub runs wait <run> --timeout <minutes> --json",
    ]) {
      expect(hub).toContain(needle);
    }
  });

  test("corpus-ask is built on the library:corpus service", () => {
    const text = renderSkill("corpus-ask");
    expect(text).toContain("hub service dispatch library:corpus --environment <harness> --json -");
    expect(text).toContain("hub service wait library:corpus <id> --timeout <seconds> --json");
    expect(text).not.toContain("--prompt-file");
    expect(text).not.toContain("--tags");
    expect(text.startsWith("---\nname: corpus-ask\n")).toBe(true);
  });

  test("hub skill print [name] and hub skill list", async () => {
    const printed = await quiet(() => skillRun(["print", "corpus-ask"]));
    expect(printed.value).toBe(0);
    expect(`${printed.stdout}\n`).toBe(renderSkill("corpus-ask"));
    const def = await quiet(() => skillRun(["print"]));
    expect(`${def.stdout}\n`).toBe(renderSkill("hub"));
    const list = await quiet(() => skillRun(["list"]));
    expect(list.stdout.split("\n")).toEqual(["hub", "corpus-ask"]);
    const bad = await quiet(() => skillRun(["print", "nope"]));
    expect(bad.value).toBe(2);
  });
});

describe("installed copies", () => {
  let home: string;
  let targetsPath: string;
  let backupDir: string;
  let optInRoot: string;
  let claude: string;
  let codex: string;
  let openclaw: string;
  const savedOff = process.env.HUB_MANAGED_SKILLS;
  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (vars: Record<string, string>) => {
    for (const [k, v] of Object.entries(vars)) {
      if (!(k in savedEnv)) savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
  };

  beforeEach(() => {
    delete process.env.HUB_MANAGED_SKILLS;
    home = mkdtempSync(join(tmpdir(), "hub-skills-home-"));
    optInRoot = join(home, "other", "skills");
    claude = join(home, ".claude", "skills");
    codex = join(home, ".codex", "skills");
    openclaw = join(home, ".openclaw", "workspace", "skills");
    for (const r of [optInRoot, claude, codex, openclaw]) mkdirSync(r, { recursive: true });
    backupDir = join(home, "data", "skill-backups");
    targetsPath = join(home, "skills-targets.json");
    writeFileSync(targetsPath, JSON.stringify({
      schema: "hub-skills-targets/v1",
      targets: {
        "x:extra": { transport: "local", root: optInRoot, selected: [] },
        "remote:claude": { transport: "ssh", host: "elsewhere", root: join(home, "remote-only"), selected: [] },
      },
    }));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    if (savedOff === undefined) delete process.env.HUB_MANAGED_SKILLS;
    else process.env.HUB_MANAGED_SKILLS = savedOff;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedEnv[k];
    }
  });
  const opts = (version = "1.0.0") => ({ home, targetsPath, backupDir, version });
  const install = (root: string, skill: string, text: string) => {
    mkdirSync(join(root, skill), { recursive: true });
    writeFileSync(join(root, skill, "SKILL.md"), text);
  };
  const stateOf = (path: string) => managedSkillStatus(opts()).find((c) => c.path === path)?.state;
  const cliEnv = () => setEnv({ HOME: home, USERPROFILE: home, HUB_SKILLS_TARGETS: targetsPath, HUB_DATA_DIR: join(home, "data") });

  test("roots: opted-in targets plus every harness whose home exists; ssh and absent harnesses skipped", () => {
    const roots = managedSkillRoots(opts());
    expect(roots.map((r) => r.root).sort()).toEqual([optInRoot, claude, codex, openclaw].sort());
    expect(roots.every((r) => r.optIn)).toBe(true);
    rmSync(join(home, ".codex"), { recursive: true });
    rmSync(claude, { recursive: true }); // ~/.claude stays: its skills/ folder is created on install
    const after = managedSkillRoots(opts()).map((r) => r.root);
    expect(after).not.toContain(codex);
    expect(after).toContain(claude);
  });

  test("every present harness gets both skills, skills/ created if needed; absent harnesses get nothing", async () => {
    rmSync(claude, { recursive: true });
    rmSync(join(home, ".openclaw"), { recursive: true });
    install(codex, "hub", "old hand copy\n");
    const written = refreshManagedSkills(opts()).filter((r) => r.action === "written").map((r) => r.path).sort();
    expect(written).toEqual([
      join(claude, "hub", "SKILL.md"), join(claude, "corpus-ask", "SKILL.md"),
      join(codex, "hub", "SKILL.md"), join(codex, "corpus-ask", "SKILL.md"),
      join(optInRoot, "hub", "SKILL.md"), join(optInRoot, "corpus-ask", "SKILL.md"),
    ].sort());
    expect(existsSync(join(home, ".openclaw"))).toBe(false);
    cliEnv();
    expect((await quiet(() => skillsRun(["status"]))).value).toBe(0);
  });

  test("a missing copy in a present harness is drift: status reports missing and exits 1", async () => {
    refreshManagedSkills(opts());
    rmSync(join(codex, "hub"), { recursive: true });
    expect(stateOf(join(codex, "hub", "SKILL.md"))).toBe("missing");
    cliEnv();
    const status = await quiet(() => skillsRun(["status"]));
    expect(status.value).toBe(1);
    expect(status.stdout).toContain("not installed yet");
  });

  test("HUB_MANAGED_SKILLS=existing keeps the old behaviour: harness folders only get skills they have", async () => {
    process.env.HUB_MANAGED_SKILLS = "existing";
    rmSync(openclaw, { recursive: true });
    install(claude, "hub", "old hand copy\n");
    const written = refreshManagedSkills(opts()).filter((r) => r.action === "written").map((r) => r.path).sort();
    expect(written).toEqual([join(claude, "hub", "SKILL.md"), join(optInRoot, "hub", "SKILL.md"), join(optInRoot, "corpus-ask", "SKILL.md")].sort());
    expect(existsSync(join(claude, "corpus-ask"))).toBe(false);
    expect(existsSync(join(codex, "hub"))).toBe(false);
    expect(existsSync(openclaw)).toBe(false);
    expect(stateOf(join(codex, "hub", "SKILL.md"))).toBe("not_installed");
    expect(managedSkillRoots({ ...opts(), installMissing: true }).map((r) => r.root)).toContain(openclaw);
    cliEnv();
    expect((await quiet(() => skillsRun(["status"]))).value).toBe(0);
  });

  test("the hub skill names this machine's hub path outside the hash: builds at different paths don't flap", () => {
    const winPath = "C:\\Users\\me\\AppData\\Local\\hub\\hub.exe";
    refreshManagedSkills({ ...opts(), hubPath: winPath });
    const path = join(claude, "hub", "SKILL.md");
    const text = readFileSync(path, "utf8");
    expect(text).toContain(`If \`hub\` isn't on PATH, run it by its full path on this machine: \`${winPath}\`.`);
    expect(text.indexOf(winPath)).toBeGreaterThan(text.indexOf("<!-- generated by hub"));
    expect(parseCopy(text)).toMatchObject({ hubPath: winPath, body: renderSkill("hub") });
    expect(readFileSync(join(claude, "corpus-ask", "SKILL.md"), "utf8")).not.toContain(winPath);
    const other = "/usr/local/bin/hub";
    expect(managedSkillStatus({ ...opts(), hubPath: other }).find((c) => c.path === path)?.state).toBe("current");
    expect(refreshManagedSkills({ ...opts(), hubPath: other }).every((r) => r.action !== "written")).toBe(true);
    expect(managedSkillStatus({ ...opts(), hubPath: winPath }).find((c) => c.path === path)?.state).toBe("current");
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(withHeader(renderSkill("hub"), "1")).not.toContain("isn't on PATH, run it");
  });

  test("an update rewrites installed copies, header after the frontmatter; stale ones without a backup", () => {
    install(claude, "hub", withHeader("---\nname: hub\n---\nold text\n", "0.9.0"));
    install(codex, "corpus-ask", withHeader(renderSkill("corpus-ask"), "0.9.0"));
    const path = join(claude, "hub", "SKILL.md");
    expect(stateOf(path)).toBe("stale");
    expect(stateOf(join(codex, "corpus-ask", "SKILL.md"))).toBe("current");
    const results = refreshManagedSkills(opts("1.1.0"));
    expect(results.find((r) => r.path === path)?.backup).toBeUndefined();
    expect(existsSync(backupDir)).toBe(false);
    const text = readFileSync(path, "utf8");
    expect(text.startsWith("---\nname: hub\n")).toBe(true);
    expect(text.split("\n").findIndex((l) => l.startsWith("<!-- generated by hub 1.1.0;"))).toBeGreaterThan(2);
    expect(parseCopy(text).body).toBe(renderSkill("hub"));
    expect(refreshManagedSkills(opts("1.2.0")).every((r) => r.action !== "written")).toBe(true);
  });

  test("a hand-edited copy is backed up once, overwritten, and each overwrite is logged", () => {
    refreshManagedSkills(opts());
    const path = join(optInRoot, "corpus-ask", "SKILL.md");
    const edited = readFileSync(path, "utf8").replace("hub service dispatch", "hubx service dispatch");
    writeFileSync(path, edited);
    expect(stateOf(path)).toBe("modified");

    const lines: string[] = [];
    refreshManagedSkillsQuietly((level, msg) => lines.push(`${level} ${msg}`), opts());
    expect(lines.some((l) => l.includes(`overwrote hand-edited ${path}`) && l.includes("backup:"))).toBe(true);
    expect(parseCopy(readFileSync(path, "utf8")).body).toBe(renderSkill("corpus-ask"));

    const files = () => readdirSync(backupDir, { recursive: true }).filter((f) => String(f).endsWith(".md"));
    expect(files()).toHaveLength(1);
    expect(readFileSync(join(backupDir, String(files()[0])), "utf8")).toBe(edited);
    writeFileSync(path, edited);
    refreshManagedSkills(opts());
    expect(files()).toHaveLength(1);
    writeFileSync(path, "no header at all\n");
    refreshManagedSkills(opts());
    expect(files()).toHaveLength(2);
  });

  test("symlinked skill folders and SKILL.md files are never replaced or written through", () => {
    const real = join(home, "real");
    install(real, "hub", "linked folder\n");
    symlinkSync(join(real, "hub"), join(claude, "hub"), "dir");
    const target = join(home, "linked-file.md");
    writeFileSync(target, "linked file\n");
    mkdirSync(join(codex, "hub"), { recursive: true });
    symlinkSync(target, join(codex, "hub", "SKILL.md"));

    const lines: string[] = [];
    refreshManagedSkillsQuietly((_l, msg) => lines.push(msg), opts());
    expect(readFileSync(join(real, "hub", "SKILL.md"), "utf8")).toBe("linked folder\n");
    expect(readFileSync(target, "utf8")).toBe("linked file\n");
    expect(stateOf(join(claude, "hub", "SKILL.md"))).toBe("symlink");
    expect(stateOf(join(codex, "hub", "SKILL.md"))).toBe("symlink");
    expect(lines.filter((l) => l.includes("skipped") && l.includes("symlink"))).toHaveLength(2);
  });

  test("CRLF copies hash as LF: a current autocrlf checkout is not rewritten", () => {
    const crlf = withHeader(renderSkill("hub"), "1.0.0").replace(/\n/g, "\r\n");
    install(claude, "hub", crlf);
    expect(stateOf(join(claude, "hub", "SKILL.md"))).toBe("current");
    expect(refreshManagedSkills(opts()).find((r) => r.path === join(claude, "hub", "SKILL.md"))?.action).toBe("unchanged");
    expect(readFileSync(join(claude, "hub", "SKILL.md"), "utf8")).toBe(crlf);
    install(codex, "hub", "---\r\nname: hub\r\n---\r\nold\r\n");
    refreshManagedSkills(opts());
    const text = readFileSync(join(codex, "hub", "SKILL.md"), "utf8");
    expect(text.startsWith("---\nname: hub\n")).toBe(true);
    expect(text).toContain("\n---\n<!-- generated by hub");
    expect(text).not.toContain("\r");
  });

  test("skills the agent-skills sync controller owns in a folder are left to it", () => {
    install(claude, "corpus-ask", "controller's copy\n");
    install(claude, "hub", "old\n");
    mkdirSync(join(claude, ".hub-skill-sync"));
    writeFileSync(join(claude, ".hub-skill-sync", "ownership.json"), JSON.stringify({ "corpus-ask": { package: "p", digest: "d", receipt: "r" } }));
    const results = refreshManagedSkills(opts());
    expect(results.find((r) => r.path === join(claude, "corpus-ask", "SKILL.md"))).toMatchObject({ state: "sync_owned", action: "skipped" });
    expect(readFileSync(join(claude, "corpus-ask", "SKILL.md"), "utf8")).toBe("controller's copy\n");
    expect(results.find((r) => r.path === join(claude, "hub", "SKILL.md"))?.action).toBe("written");
  });

  test("HUB_MANAGED_SKILLS=off wins, even with explicit roots and from the CLI", async () => {
    install(claude, "hub", "old\n");
    process.env.HUB_MANAGED_SKILLS = "off";
    expect(refreshManagedSkills({ ...opts(), roots: [{ root: claude, optIn: true }] })).toEqual([]);
    expect(refreshManagedSkills(opts())).toEqual([]);
    cliEnv();
    await quiet(() => skillsRun(["refresh"]));
    expect(readFileSync(join(claude, "hub", "SKILL.md"), "utf8")).toBe("old\n");
  });

  test("atomicWrite leaves no temp file behind when the write or the rename fails", () => {
    const dir = join(home, "aw");
    mkdirSync(dir);
    const failing = ((p: string, c: string) => { writeFileSync(p, c.slice(0, 3)); throw new Error("disk full"); }) as unknown as typeof writeFileSync;
    expect(() => atomicWrite(join(dir, "SKILL.md"), "content", failing)).toThrow("disk full");
    expect(readdirSync(dir)).toEqual([]);
    mkdirSync(join(dir, "SKILL.md", "x"), { recursive: true }); // rename onto a non-empty directory fails
    expect(() => atomicWrite(join(dir, "SKILL.md"), "content")).toThrow();
    expect(readdirSync(dir)).toEqual(["SKILL.md"]);
  });

  test("drift detection: current, stale, modified, missing", () => {
    const body = renderSkill("hub");
    expect(classify(undefined, body)).toBe("missing");
    expect(classify(withHeader(body, "1"), body)).toBe("current");
    expect(classify(withHeader("other\n", "1"), body)).toBe("stale");
    expect(classify(withHeader(body, "1") + "extra\n", body)).toBe("modified");
    expect(classify(body, body)).toBe("modified");
    expect(parseCopy(withHeader(body, "2")).hash).toBe(contentHash(body));
  });

  test("hub skills status lists hand-edited copies; refresh overwrites them with a backup", async () => {
    cliEnv();
    install(claude, "hub", "hand edited\n");
    const before = await quiet(() => skillsRun(["status", "--json"]));
    expect(before.value).toBe(1);
    expect(JSON.parse(before.stdout).overwrite_on_next_update).toEqual([join(claude, "hub", "SKILL.md")]);
    expect((await quiet(() => skillsRun(["status"]))).stdout).toContain("1 hand-edited copy will be overwritten");
    const refreshed = await quiet(() => skillsRun(["refresh"]));
    expect(refreshed.value).toBe(0);
    expect(refreshed.stdout).toContain("hand-edited copy saved to");
    expect((await quiet(() => skillsRun(["status"]))).value).toBe(0);
  });
});
