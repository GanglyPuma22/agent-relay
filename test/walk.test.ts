import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { listDirs, listFiles, walkFiles } from "../src/agent/sources/walk.ts";

/** A tree with the cases the old globs settled: nesting, dot names, symlinks, other names. */
function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "hub-walk-"));
  for (const d of ["a/b", ".hid", "real", "a/sess/subagents"]) mkdirSync(join(root, d), { recursive: true });
  for (const f of [
    "rollout-top.jsonl",
    "a/rollout-1.jsonl",
    "a/b/rollout-2.jsonl",
    ".hid/rollout-h.jsonl",
    "a/.rollout-dot.jsonl",
    "real/rollout-r.jsonl",
    "a/x.jsonl",
    "a/.y.jsonl",
    "a/notes.txt",
    "a/sess/subagents/agent-1.jsonl",
    "a/sess/subagents/other.jsonl",
  ]) {
    writeFileSync(join(root, f), "");
  }
  symlinkSync(join(root, "real", "rollout-r.jsonl"), join(root, "a", "rollout-link.jsonl"));
  symlinkSync(join(root, "real"), join(root, "linkdir"));
  return root;
}

const rel = (root: string, paths: string[]) => paths.map((p) => relative(root, p).replaceAll("\\", "/")).sort();
const isRollout = (name: string) => name.startsWith("rollout-") && name.endsWith(".jsonl");

describe("walkFiles", () => {
  test("lists matching files at every depth, skipping dot names and symlinks", () => {
    const root = tree();
    expect(rel(root, walkFiles(root, isRollout))).toEqual([
      "a/b/rollout-2.jsonl",
      "a/rollout-1.jsonl",
      "real/rollout-r.jsonl",
      "rollout-top.jsonl",
    ]);
  });

  test("matches what the glob it replaced returns", () => {
    const root = tree();
    const globbed = [...new Bun.Glob("**/rollout-*.jsonl").scanSync({ cwd: root })].map((p) => p.replaceAll("\\", "/")).sort();
    expect(rel(root, walkFiles(root, isRollout))).toEqual(globbed);
  });

  test("stops at maxDepth", () => {
    const root = tree();
    expect(rel(root, walkFiles(root, isRollout, 0))).toEqual(["rollout-top.jsonl"]);
    expect(rel(root, walkFiles(root, isRollout, 1))).toEqual(["a/rollout-1.jsonl", "real/rollout-r.jsonl", "rollout-top.jsonl"]);
  });

  test("a missing root lists nothing", () => {
    expect(walkFiles(join(tmpdir(), "hub-walk-does-not-exist"), isRollout)).toEqual([]);
  });
});

describe("listDirs and listFiles", () => {
  test("one level each, real directories and regular files only", () => {
    const root = tree();
    expect(rel(root, listDirs(root))).toEqual(["a", "real"]);
    expect(rel(root, listFiles(join(root, "a"), (n) => n.endsWith(".jsonl")))).toEqual(["a/rollout-1.jsonl", "a/x.jsonl"]);
  });

  test("together they match the claude globs", () => {
    const root = tree();
    const glob = (pattern: string) => [...new Bun.Glob(pattern).scanSync({ cwd: root })].map((p) => p.replaceAll("\\", "/")).sort();
    const main = listDirs(root).flatMap((d) => listFiles(d, (n) => n.endsWith(".jsonl")));
    expect(rel(root, main)).toEqual(glob("*/*.jsonl"));
    const sub = listDirs(root).flatMap((p) =>
      listDirs(p).flatMap((s) => listFiles(join(s, "subagents"), (n) => n.startsWith("agent-") && n.endsWith(".jsonl"))),
    );
    expect(rel(root, sub)).toEqual(glob("*/*/subagents/agent-*.jsonl"));
    expect(rel(root, sub)).toEqual(["a/sess/subagents/agent-1.jsonl"]);
  });
});
