/**
 * markdown adapter: a folder (usually a git checkout) of `*.md` digests that
 * something else writes and rewrites in place, e.g. a cloud Claude summarizing
 * a Claude Project's threads. One hub session per file; one event per `## `
 * section, plus a first event with the front-matter facts as plain text.
 *
 * Unlike the JSONL adapters a file is not append-only: a refresh replaces
 * the whole content. So a changed file is re-sent as a whole, and its session
 * carries `replace_events` so the server drops that session's old events
 * (and their FTS rows and embedding chunks) instead of keeping stale ones.
 * The cursor is {mtimeMs, size, sha256}: an unchanged file (same stat, or same
 * hash after a `git checkout` touched the mtime) sends nothing.
 *
 * Front-matter is the simple form only: `key: value` and `key: [a, b]`
 * between two `---` lines. Not a dispatch target (see DISPATCH_HARNESSES).
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, relative, sep } from "node:path";
import { TEXT_MAX_CHARS } from "../../shared/limits.ts";
import { redactText } from "../redact.ts";
import { walkFiles } from "./walk.ts";
import type { DiscoverReport, NormalizedEvent, NormalizedSession, ReadLimits, ReadResult, SourceAdapter, SourceUnit } from "./types.ts";

/**
 * Every note under home is indexed, however many there are. (A cap of 2,000 files, taken in path order,
 * once left the last folders out of search without a word, and dropped notes already indexed when new
 * ones sorted before them.) Symlinks are never followed, so there is no loop to guard against.
 */
const MAX_DEPTH = Infinity;
/** Files above this are skipped, and reported (a digest is a few KB; a file must fit one ingest batch whole). */
const MAX_FILE_BYTES = 1024 * 1024;
/** A section longer than one event goes on in the next, starting this much earlier so no phrase is cut in two. */
const PART_OVERLAP_CHARS = 200;
/** What earlier versions kept of one file; see nameNotes(). */
const OLD_MAX_FILE_CHARS = 250 * 1024;
const SKIP_DIRS = new Set(["node_modules"]);

export interface MarkdownCursor {
  mtimeMs: number;
  size: number;
  sha256: string;
  /** The native_id the file was sent as. Cursors written before Dec 2026 lack it until nameNotes() fills it in. */
  id?: string;
}

export function parseFrontMatter(src: string): { meta: Record<string, string | string[]>; body: string } {
  const text = src.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string | string[]> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    let value = kv[2]!.replace(/[ \t]+#.*$/, "").trim(); // trailing "# comment"
    if (value.startsWith("[") && value.endsWith("]")) {
      meta[kv[1]!] = value
        .slice(1, -1)
        .split(",")
        .map((v) => unquote(v.trim()))
        .filter((v) => v.length > 0);
    } else {
      meta[kv[1]!] = unquote(value);
    }
  }
  // Two horizontal rules, not front matter: what's between them is text.
  if (Object.keys(meta).length === 0 && m[1]!.trim()) return { meta, body: text };
  return { meta, body: text.slice(m[0].length) };
}

function unquote(v: string): string {
  return v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0] ? v.slice(1, -1) : v;
}

function asText(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  const s = Array.isArray(v) ? v.join(", ") : v;
  return s.length > 0 ? s : undefined;
}

function asTime(v: string | string[] | undefined): number | undefined {
  const s = asText(v);
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

/** Splits the body on `## ` headings (outside code fences); text before the first one is "preamble". */
function splitSections(body: string): { heading: string; text: string }[] {
  const out: { heading: string; lines: string[] }[] = [{ heading: "", lines: [] }];
  let fence = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence ? /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line) : null;
    if (h) out.push({ heading: h[1]!, lines: [] });
    else out[out.length - 1]!.lines.push(line);
  }
  return out
    .map((s) => ({ heading: s.heading, text: s.lines.join("\n").trim() }))
    .filter((s) => s.heading !== "" || s.text !== "");
}

async function discover(home: string, context?: { report?: DiscoverReport }): Promise<SourceUnit[]> {
  const report = context?.report;
  const files = walkFiles(
    home,
    (n) => n.toLowerCase().endsWith(".md"),
    MAX_DEPTH,
    (n) => SKIP_DIRS.has(n),
    (dir, err) => {
      if (err.code !== "ENOENT") report?.unreadable.push(dir); // a folder deleted meanwhile is just gone
    },
  );
  files.sort();
  if (report) for (const path of files) if (sizeOf(path) > MAX_FILE_BYTES) report.tooBig.push(path);
  return files.map((path) => ({ id: path, kind: "main" as const, path, root: home }));
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0; // gone or unreadable: read() meets the same error, for this file alone
  }
}

function relativeId(unit: SourceUnit): string {
  const path = unit.path ?? unit.id;
  return unit.root ? relative(unit.root, path).split(sep).join("/") : basename(path);
}

/**
 * Makes sure no two notes are sent under one id. A copied note keeps its original's `thread_id`, and as
 * one session the two would overwrite each other. The first keeps the id and the others go by their path.
 * A file keeps the id it was first sent as (in its cursor), so nothing already indexed changes name.
 * Cursors from before the id was kept are given it here, which reads each of those files once; where two
 * of them claim the same id, or a note was cut short by the old length limits, the cursor is dropped so
 * the file is sent again. Returns whether `cursors` changed.
 */
export function nameNotes(units: SourceUnit[], cursors: Record<string, { cursor: unknown }>): boolean {
  let changed = false;
  const cursorOf = (u: SourceUnit) => cursors[u.id]?.cursor as MarkdownCursor | undefined;
  const drop = (u: SourceUnit) => {
    if (!cursors[u.id]) return;
    delete cursors[u.id];
    changed = true;
  };
  const taken = new Map<string, SourceUnit>();
  const unnamed: SourceUnit[] = [];
  for (const u of units) {
    const id = cursorOf(u)?.id;
    if (id === undefined || taken.has(id)) {
      unnamed.push(u);
      if (id !== undefined) drop(taken.get(id)!); // the later one was sent over it
    } else {
      u.nativeId = id;
      taken.set(id, u);
    }
  }
  const legacy = new Map<SourceUnit, string>();
  for (const u of unnamed) {
    const path = u.path ?? u.id;
    let src: string;
    try {
      if (sizeOf(path) > MAX_FILE_BYTES) continue; // read() skips it too
      src = readFileSync(path, "utf8");
    } catch {
      continue; // gone or unreadable: read() deals with it
    }
    const { meta, body } = parseFrontMatter(src);
    const want = asText(meta.thread_id) ?? relativeId(u);
    const holder = taken.get(want);
    if (holder) {
      u.nativeId = relativeId(u);
      drop(u);
      if (legacy.delete(holder)) drop(holder); // which of the two the server holds is unknown
      continue;
    }
    u.nativeId = want;
    taken.set(want, u);
    if (!cursorOf(u)) continue;
    if (splitSections(body).some((s) => sectionText(s).length > TEXT_MAX_CHARS) || body.length > OLD_MAX_FILE_CHARS) drop(u);
    else legacy.set(u, want);
  }
  for (const [u, id] of legacy) {
    cursorOf(u)!.id = id;
    changed = true;
  }
  return changed;
}

function sectionText(s: { heading: string; text: string }): string {
  return s.heading ? `${s.heading}\n${s.text}` : s.text;
}

/** `text` as events of at most TEXT_MAX_CHARS. The first is a plain head, as when the rest was dropped. */
function parts(text: string, extraPatterns?: string[]): string[] {
  if (text.length <= TEXT_MAX_CHARS) return [text];
  text = redactText(text, extraPatterns); // events are redacted one by one, which can't see that a part starts inside a key
  const out = [text.slice(0, TEXT_MAX_CHARS)];
  for (let end = TEXT_MAX_CHARS; end < text.length; ) {
    const start = end - PART_OVERLAP_CHARS;
    end = start + TEXT_MAX_CHARS;
    out.push(text.slice(start, end));
  }
  return out;
}

function emptyResult(cursor: unknown, warnings: string[] = [], rawBytesRead = 0): ReadResult {
  return { sessions: [], events: [], nextCursor: cursor, warnings, unknownTypeCounts: {}, rawBytesRead, isLight: false };
}

async function read(unit: SourceUnit, cursor: unknown, limits: ReadLimits): Promise<ReadResult> {
  const path = unit.path ?? unit.id;
  const st = statSync(path);
  const prev = cursor as MarkdownCursor | undefined;
  if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return emptyResult(prev);
  if (st.size > MAX_FILE_BYTES) {
    return emptyResult(prev, [`skipped ${path}: ${st.size} bytes is over the ${MAX_FILE_BYTES} limit`]);
  }
  const raw = readFileSync(path);
  const sha256 = createHash("sha256").update(raw).digest("hex");
  const next: MarkdownCursor = { mtimeMs: st.mtimeMs, size: st.size, sha256 };
  if (prev && prev.sha256 === sha256) return emptyResult({ ...prev, ...next }, [], raw.length); // touched, not changed

  const home = unit.root;
  const { meta, body } = parseFrontMatter(raw.toString("utf8"));
  const rel = relativeId(unit);
  const nativeId = unit.nativeId ?? asText(meta.thread_id) ?? rel;
  next.id = nativeId;
  const title = asText(meta.title) ?? /^#[ \t]+(.+?)[ \t]*$/m.exec(body)?.[1] ?? basename(path, ".md");
  const lastEventAt =
    asTime(meta.last_activity) ?? asTime(meta.digest_updated) ?? Math.round(st.mtimeMs);
  const session: NormalizedSession = {
    native_id: nativeId,
    kind: "main",
    title,
    cwd: home,
    started_at: asTime(meta.created),
    last_event_at: lastEventAt,
    raw_ref: path,
    replace_events: true,
  };

  const texts: string[] = [];
  const facts = [
    `title: ${title}`,
    ...["description", "state", "created", "last_activity", "digest_updated", "prs", "links", "files"]
      .map((k) => (asText(meta[k]) ? `${k}: ${asText(meta[k])}` : undefined))
      .filter((l): l is string => l !== undefined),
    `file: ${rel}`,
  ];
  texts.push(...parts(facts.join("\n"), limits.extraPatterns));
  for (const s of splitSections(body)) texts.push(...parts(sectionText(s), limits.extraPatterns));

  const events = texts.map((text, i): NormalizedEvent => ({
    session_native_id: nativeId,
    seq: i,
    ts: lastEventAt,
    role: "assistant",
    text,
    orig_len: text.length,
    raw_pos: i,
  }));
  const used = texts.reduce((n, t) => n + t.length, 0);
  // A file is sent whole or not at all (a partial resend would replace good events with a prefix).
  // The budget is fresh at the start of each batch, so a deferred file goes next batch.
  if (used > limits.maxChars) return emptyResult(prev);

  return {
    sessions: [session],
    events,
    nextCursor: next,
    warnings: [],
    unknownTypeCounts: {},
    rawBytesRead: raw.length,
    isLight: false,
  };
}

export const markdownAdapter: SourceAdapter = {
  harness: "markdown",
  isKnownVersion: () => true,
  discover,
  read,
};
