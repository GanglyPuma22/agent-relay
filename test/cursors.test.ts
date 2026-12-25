import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorsStamp, loadCursors, removeStaleCursorTemps, saveCursors } from "../src/agent/cursors.ts";

describe("saveCursors", () => {
  test("writes the file and leaves no temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-cursors-"));
    const path = join(dir, "cursors.json");
    saveCursors(path, { a: { cursor: { offset: 1 } } });
    expect(loadCursors(path)).toEqual({ a: { cursor: { offset: 1 } } });
    expect(readdirSync(dir)).toEqual(["cursors.json"]);
  });

  test("a save that fails removes its temp file and still throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-cursors-"));
    const path = join(dir, "cursors.json");
    mkdirSync(path); // a directory in the way: the rename over it fails
    writeFileSync(join(path, "keep"), "");
    expect(() => saveCursors(path, { a: { cursor: 1 } })).toThrow();
    expect(readdirSync(dir)).toEqual(["cursors.json"]);
  });
});

describe("removeStaleCursorTemps", () => {
  test("removes only this file's temp files", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-cursors-"));
    const path = join(dir, "cursors.json");
    writeFileSync(path, "{}");
    writeFileSync(`${path}.tmp-1234-1800000000000`, "");
    writeFileSync(`${path}.tmp-1-2`, "half");
    writeFileSync(join(dir, "agent.log"), "x");
    removeStaleCursorTemps(path);
    expect(readdirSync(dir).sort()).toEqual(["agent.log", "cursors.json"]);
    expect(readFileSync(path, "utf8")).toBe("{}");
  });

  test("a missing directory is fine", () => {
    removeStaleCursorTemps(join(tmpdir(), "hub-cursors-nope", "cursors.json"));
  });
});

describe("cursorsStamp", () => {
  test("empty for a missing file, and changes when the file is replaced", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-cursors-"));
    const path = join(dir, "cursors.json");
    expect(cursorsStamp(path)).toBe("");
    saveCursors(path, {});
    const first = cursorsStamp(path);
    expect(first).not.toBe("");
    saveCursors(path, { a: { cursor: 1 } });
    expect(cursorsStamp(path)).not.toBe(first);
    expect(existsSync(path)).toBe(true);
  });
});
