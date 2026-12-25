import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsBundled } from "../src/agent/exec/harness";

function exe(path: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
}

describe("windowsBundled claude discovery", () => {
  test("finds the Claude-Data layout and prefers the newest version", () => {
    const local = mkdtempSync(join(tmpdir(), "hub-cd-"));
    const roaming = mkdtempSync(join(tmpdir(), "hub-cr-"));
    const base = join(local, "Claude-Data", "claude_pzs8sxrjxfjjc", "claude-code");
    exe(join(base, "2.1.341", "e781a361fa48", "claude.exe"));
    exe(join(base, "2.1.345", "a93061786b48", "claude.exe"));
    exe(join(base, "2.1.99", "0000", "claude.exe"));
    const found = windowsBundled("claude", { LOCALAPPDATA: local, APPDATA: roaming });
    expect(found[0]).toBe(join(base, "2.1.345", "a93061786b48", "claude.exe"));
    expect(found).toHaveLength(3);
  });

  test("still finds the older Roaming layout and ignores non-claude Claude-Data dirs", () => {
    const local = mkdtempSync(join(tmpdir(), "hub-cd-"));
    const roaming = mkdtempSync(join(tmpdir(), "hub-cr-"));
    exe(join(roaming, "Claude", "claude-code", "2.1.200", "claude.exe"));
    exe(join(local, "Claude-Data", "other_x", "claude-code", "9.9.9", "h", "claude.exe"));
    const found = windowsBundled("claude", { LOCALAPPDATA: local, APPDATA: roaming });
    expect(found).toEqual([join(roaming, "Claude", "claude-code", "2.1.200", "claude.exe")]);
  });

  test("empty when nothing is installed", () => {
    const local = mkdtempSync(join(tmpdir(), "hub-cd-"));
    expect(windowsBundled("claude", { LOCALAPPDATA: local, APPDATA: local })).toEqual([]);
  });
});
