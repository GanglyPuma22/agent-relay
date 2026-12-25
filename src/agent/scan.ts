/**
 * `hub agent scan`: a read-only, no-network dry run of the real adapters
 * against this node's local session stores, for sizing the index before
 * committing to a 90-day backfill. Prints ONLY structure/counts/sizes —
 * text content is read into memory to measure and redact, but is never
 * itself printed by this module or its CLI wrapper (src/cli/agent.ts).
 */
import { statSync } from "node:fs";
import type { EventRole, Harness, SessionKind } from "../shared/api.ts";
import { DEFAULT_BACKFILL_DAYS } from "../shared/limits.ts";
import { DEFAULT_NEVER_SHIP_PATHS, scrubEvents } from "./redact.ts";
import { openclawInitialCursor } from "./sources/openclaw.ts";
import type { SourceAdapter, SourceUnit } from "./sources/types.ts";

/** Safety cap on read() calls per unit, in case a cursor somehow never reaches a fixed point. */
const MAX_ITERATIONS_PER_UNIT = 5000;

export interface DegradedUnitInfo {
  /** File path (claude/codex) or db path (openclaw) — a filesystem path, never message content. */
  path: string;
  reason: string;
  sampleKeys: string[];
}

export interface HarnessScanStats {
  harness: Harness;
  home: string;
  units: number;
  skippedByBackfill: number;
  sessionsByKind: Partial<Record<SessionKind, number>>;
  eventsByRole: Partial<Record<EventRole, number>>;
  unknownTypeCounts: Record<string, number>;
  degradedUnits: DegradedUnitInfo[];
  rawBytesRead: number;
  normalizedBytes: number;
  normalizedBytesByKind: Partial<Record<SessionKind, number>>;
  estimatedIndexBytes: number;
  wallTimeMs: number;
}

export interface ScanPolicy {
  backfillDays: number;
  extraPatterns: string[];
  neverShipPaths: string[];
}

export const DEFAULT_SCAN_POLICY: ScanPolicy = {
  backfillDays: DEFAULT_BACKFILL_DAYS,
  extraPatterns: [],
  neverShipPaths: DEFAULT_NEVER_SHIP_PATHS,
};

function shouldSkipForBackfill(unit: SourceUnit, backfillDays: number, now: number): boolean {
  if (!unit.path) return false;
  try {
    return statSync(unit.path).mtimeMs < now - backfillDays * 86_400_000;
  } catch {
    return false;
  }
}

/** Rough sizing heuristic: FTS5 index overhead (~30%) plus a fixed per-row estimate for events/sessions tables. */
function estimateIndexBytes(normalizedBytes: number, eventCount: number): number {
  return Math.round(normalizedBytes * 1.3 + eventCount * 200);
}

export async function scanHarness(
  harness: Harness,
  adapter: SourceAdapter,
  home: string,
  policy: ScanPolicy = DEFAULT_SCAN_POLICY,
  now: () => number = Date.now,
  context?: { dataDir: string },
): Promise<HarnessScanStats> {
  const start = performance.now();
  const units = await adapter.discover(home, context);

  const sessionsByKind: Partial<Record<SessionKind, number>> = {};
  const eventsByRole: Partial<Record<EventRole, number>> = {};
  const unknownTypeCounts: Record<string, number> = {};
  const degradedUnits: DegradedUnitInfo[] = [];
  let rawBytesRead = 0;
  let normalizedBytes = 0;
  const normalizedBytesByKind: Partial<Record<SessionKind, number>> = {};
  let skippedByBackfill = 0;
  let totalEvents = 0;

  for (const unit of units) {
    if (harness !== "openclaw" && harness !== "markdown" && shouldSkipForBackfill(unit, policy.backfillDays, now())) {
      skippedByBackfill++;
      continue;
    }

    let cursor: unknown =
      harness === "openclaw" ? openclawInitialCursor(now() - policy.backfillDays * 86_400_000) : undefined;
    const kindByNativeId = new Map<string, SessionKind>();

    for (let iteration = 0; iteration < MAX_ITERATIONS_PER_UNIT; iteration++) {
      let result;
      try {
        result = await adapter.read(unit, cursor, { maxChars: Number.MAX_SAFE_INTEGER });
      } catch (err) {
        degradedUnits.push({
          path: unit.path ?? unit.id,
          reason: `read() threw: ${(err as Error).message}`,
          sampleKeys: [],
        });
        break;
      }

      rawBytesRead += result.rawBytesRead;
      for (const [k, count] of Object.entries(result.unknownTypeCounts)) {
        unknownTypeCounts[k] = (unknownTypeCounts[k] ?? 0) + count;
      }
      for (const s of result.sessions) kindByNativeId.set(s.native_id, s.kind);

      const scrubbed = scrubEvents(result.events, {
        extraPatterns: policy.extraPatterns,
        neverShipPaths: policy.neverShipPaths,
      });
      for (const e of scrubbed) {
        eventsByRole[e.role] = (eventsByRole[e.role] ?? 0) + 1;
        normalizedBytes += e.text.length;
        totalEvents++;
        const kind = kindByNativeId.get(e.session_native_id) ?? "main";
        normalizedBytesByKind[kind] = (normalizedBytesByKind[kind] ?? 0) + e.text.length;
      }

      if (result.degraded) {
        degradedUnits.push({
          path: unit.path ?? unit.id,
          reason: result.degraded.reason,
          sampleKeys: Object.keys(result.degraded.sample),
        });
      }

      const cursorJson = JSON.stringify(result.nextCursor);
      const progressed = cursorJson !== JSON.stringify(cursor);
      cursor = result.nextCursor;
      if (result.degraded || !progressed || (result.events.length === 0 && result.sessions.length === 0)) {
        break;
      }
    }

    for (const kind of kindByNativeId.values()) {
      sessionsByKind[kind] = (sessionsByKind[kind] ?? 0) + 1;
    }
  }

  return {
    harness,
    home,
    units: units.length,
    skippedByBackfill,
    sessionsByKind,
    eventsByRole,
    unknownTypeCounts,
    degradedUnits,
    rawBytesRead,
    normalizedBytes,
    normalizedBytesByKind,
    estimatedIndexBytes: estimateIndexBytes(normalizedBytes, totalEvents),
    wallTimeMs: Math.round(performance.now() - start),
  };
}
