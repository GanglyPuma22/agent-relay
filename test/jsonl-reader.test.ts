import { describe, expect, test } from "bun:test";
import { mkdtempSync, renameSync, writeFileSync, appendFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNewLines, computeFileId, type JsonlCursor } from "../src/agent/sources/jsonl-reader.ts";

function tmpFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-jsonl-"));
  const path = join(dir, "session.jsonl");
  writeFileSync(path, contents);
  return path;
}

describe("readNewLines", () => {
  test("reads all complete lines from offset 0", () => {
    const path = tmpFile('{"a":1}\n{"a":2}\n');
    const result = readNewLines(path, undefined);
    expect(result.lines.map((l) => l.text)).toEqual(['{"a":1}', '{"a":2}']);
    expect(result.restarted).toBe(false);
    expect(result.lines[0]!.byteOffset).toBe(0);
    expect(result.lines[1]!.byteOffset).toBe(8);
  });

  test("leaves a partial trailing line for next time", () => {
    const path = tmpFile('{"a":1}\n{"partial":true');
    const result = readNewLines(path, undefined);
    expect(result.lines.map((l) => l.text)).toEqual(['{"a":1}']);
    expect(result.rawBytesRead).toBe(8);
  });

  test("resumes from a persisted cursor and only returns new lines", () => {
    const path = tmpFile('{"a":1}\n{"a":2}\n');
    const first = readNewLines(path, undefined);
    const cursor: JsonlCursor = {
      path,
      fileId: first.fileId,
      offset: first.readOffset + first.rawBytesRead,
    };
    appendFileSync(path, '{"a":3}\n');
    const second = readNewLines(path, cursor);
    expect(second.lines.map((l) => l.text)).toEqual(['{"a":3}']);
    expect(second.restarted).toBe(false);
  });

  test("tolerates CRLF line endings", () => {
    const path = tmpFile('{"a":1}\r\n{"a":2}\r\n');
    const result = readNewLines(path, undefined);
    expect(result.lines.map((l) => l.text)).toEqual(['{"a":1}', '{"a":2}']);
  });

  test("a shrunk file restarts at offset 0", () => {
    const path = tmpFile('{"a":1}\n{"a":2}\n{"a":3}\n');
    const first = readNewLines(path, undefined);
    const cursor: JsonlCursor = {
      path,
      fileId: first.fileId,
      offset: first.readOffset + first.rawBytesRead,
    };
    truncateSync(path, 8); // shrink below the cursor offset
    writeFileSync(path, '{"a":9}\n');
    const second = readNewLines(path, cursor);
    expect(second.restarted).toBe(true);
    expect(second.lines.map((l) => l.text)).toEqual(['{"a":9}']);
  });

  test("a rotated file (different identity) restarts at offset 0", () => {
    const path = tmpFile('{"a":1}\n');
    const first = readNewLines(path, undefined);
    const cursor: JsonlCursor = {
      path,
      fileId: first.fileId,
      offset: first.readOffset + first.rawBytesRead,
    };
    // Replace the file with a fresh inode (rename a new file over it).
    const dir = mkdtempSync(join(tmpdir(), "hub-jsonl-rotate-"));
    const replacement = join(dir, "replacement.jsonl");
    writeFileSync(replacement, '{"a":100}\n{"a":101}\n');
    renameSync(replacement, path);
    const second = readNewLines(path, cursor);
    expect(second.restarted).toBe(true);
    expect(second.lines.map((l) => l.text)).toEqual(['{"a":100}', '{"a":101}']);
  });

  test("computeFileId is stable across repeated calls on the same file", () => {
    const path = tmpFile('{"a":1}\n');
    expect(computeFileId(path)).toBe(computeFileId(path));
  });

  test("skips one complete line longer than the read window instead of stalling", () => {
    const long = "x".repeat(100);
    const path = tmpFile(`short\n${long}\ntail\n`);
    const first = readNewLines(path, undefined, 32);
    expect(first.lines.map((l) => l.text)).toEqual(["short"]);

    const c1: JsonlCursor = { path, fileId: first.fileId, offset: first.readOffset + first.rawBytesRead };
    const second = readNewLines(path, c1, 32);
    expect(second.lines).toEqual([]);
    expect(second.skippedLongLineBytes).toBe(101);
    expect(second.rawBytesRead).toBe(101);

    const c2: JsonlCursor = { path, fileId: second.fileId, offset: second.readOffset + second.rawBytesRead };
    expect(readNewLines(path, c2, 32).lines.map((l) => l.text)).toEqual(["tail"]);
  });

  test("waits on an over-window line that has no newline yet", () => {
    const path = tmpFile("y".repeat(100));
    const result = readNewLines(path, undefined, 32);
    expect(result.rawBytesRead).toBe(0);
    expect(result.skippedLongLineBytes).toBeUndefined();
  });
});
