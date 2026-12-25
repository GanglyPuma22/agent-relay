import { describe, expect, test } from "bun:test";
import { chunkText, isEmbeddable } from "../src/server/embed/chunk.ts";

/** Reassembles the full-coverage claim: union of [start, end) ranges is contiguous and spans the text. */
function assertsFullCoverage(ranges: { start: number; end: number }[], textLength: number): void {
  expect(ranges.length).toBeGreaterThan(0);
  expect(ranges[0]!.start).toBe(0);
  expect(ranges[ranges.length - 1]!.end).toBe(textLength);
  for (let i = 1; i < ranges.length; i++) {
    // no gap: next chunk starts at or before the previous chunk's end
    expect(ranges[i]!.start).toBeLessThanOrEqual(ranges[i - 1]!.end);
    // forward progress: never repeats or goes backward
    expect(ranges[i]!.start).toBeGreaterThan(ranges[i - 1]!.start);
  }
}

describe("chunkText", () => {
  test("short text below minChars yields no chunks", () => {
    expect(chunkText("hi")).toEqual([]);
    expect(chunkText("   \n\t  ")).toEqual([]); // whitespace-only trims to empty
  });

  test("text right at the minChars boundary is kept", () => {
    const text = "x".repeat(20); // EMBED_MIN_CHARS default
    expect(chunkText(text)).toEqual([{ start: 0, end: 20 }]);
  });

  test("text no longer than size yields exactly one chunk covering it all", () => {
    const text = "word ".repeat(100).trim(); // well under 800 chars
    const chunks = chunkText(text);
    expect(chunks).toEqual([{ start: 0, end: text.length }]);
  });

  test("long text with words produces overlapping chunks, each within size, full coverage, ending at whitespace", () => {
    const text = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" "); // ~3800 chars
    const chunks = chunkText(text, 800, 200, 20);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.end - c.start).toBeLessThanOrEqual(800);
    }
    assertsFullCoverage(chunks, text.length);
    // Every chunk boundary that isn't the very end of the text should land
    // right after a whitespace char (the nudge worked, no mid-word cuts).
    for (const c of chunks) {
      if (c.end < text.length) {
        expect(/\s/.test(text[c.end - 1]!)).toBe(true);
      }
    }
  });

  test("a long string with NO whitespace at all still terminates, makes forward progress, and covers the text", () => {
    const text = "a".repeat(5000);
    const chunks = chunkText(text, 800, 200, 20);
    assertsFullCoverage(chunks, text.length);
    for (const c of chunks) {
      expect(c.end - c.start).toBeLessThanOrEqual(800);
      expect(c.end).toBeGreaterThan(c.start);
    }
  });

  test("pathological params (overlap >= size) still terminate and make forward progress", () => {
    const text = "b".repeat(3000);
    const chunks = chunkText(text, 100, 150, 20); // overlap > size
    assertsFullCoverage(chunks, text.length);
    expect(chunks.length).toBeGreaterThan(1);
  });

  test("custom size/overlap/minChars are respected", () => {
    const text = "0123456789".repeat(50); // 500 chars, no whitespace
    const chunks = chunkText(text, 100, 20, 5);
    assertsFullCoverage(chunks, text.length);
    for (const c of chunks) expect(c.end - c.start).toBeLessThanOrEqual(100);
  });
});

describe("isEmbeddable", () => {
  test("user and assistant roles with enough text are embeddable", () => {
    expect(isEmbeddable("user", "please fix the widget loader retry bug")).toBe(true);
    expect(isEmbeddable("assistant", "investigating the flaky widget test now")).toBe(true);
  });

  test("tool_call and tool_result are never embeddable", () => {
    expect(isEmbeddable("tool_call", "a".repeat(100))).toBe(false);
    expect(isEmbeddable("tool_result", "a".repeat(100))).toBe(false);
  });

  test("user text starting with '<' (injected context) is not embeddable", () => {
    expect(isEmbeddable("user", "<system-reminder>injected context here</system-reminder>")).toBe(false);
    expect(isEmbeddable("user", "  <command-name>foo</command-name>  ")).toBe(false); // leading whitespace trimmed first
  });

  test("assistant text starting with '<' IS embeddable (the '<' rule is user-only)", () => {
    expect(isEmbeddable("assistant", "<thinking>a long enough assistant reply here</thinking>")).toBe(true);
  });

  test("text shorter than EMBED_MIN_CHARS (trimmed) is not embeddable", () => {
    expect(isEmbeddable("user", "hi")).toBe(false);
    expect(isEmbeddable("user", "   hi   ")).toBe(false);
  });
});
