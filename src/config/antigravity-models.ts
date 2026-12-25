/**
 * Antigravity CLI (`agy`) model ids and the reasoning efforts each one takes. `agy models` is the truth;
 * this table is what hub knows without a round trip (checked against agy 1.5.24). agy rejects a bare
 * family word ("neon") as an unknown model, and then blames `--effort` for it when one was passed.
 */
import { EFFORT_LEVELS, type EffortLevel } from "./schema.ts";

const E3: readonly EffortLevel[] = ["low", "medium", "high"];
const E4: readonly EffortLevel[] = ["low", "medium", "high", "xhigh"];

/** Adjustable models: the id without an effort suffix, and the efforts `--effort` accepts for it. */
export const ANTIGRAVITY_ADJUSTABLE: Record<string, readonly EffortLevel[]> = {
  "gemini-4-neon": E4,
  "gemini-4-hydrogen": E4,
  "gemini-4-carbon": E3,
  "claude-opus-5-5": E3,
  "claude-sonnet-5-5": E3,
};

/** Short names people type (`--model neon`) and the id agy knows them by. */
export const ANTIGRAVITY_ALIASES: Record<string, string> = {
  neon: "gemini-4-neon",
  carbon: "gemini-4-carbon",
  hydrogen: "gemini-4-hydrogen",
};

const SUFFIXED = /^(.+)-(low|medium|high|xhigh)$/;

/** Argon is no longer listed for accounts that aren't Enterprise; a config that still names it gets Neon. */
const RETIRED_ARGON = /^(?:gemini-4-)?argon(-(?:low|medium|high))?$/i;

/** `neon` -> `gemini-4-neon`, `gemini-4-argon-high` -> `gemini-4-neon-high`; every other name unchanged. */
export function antigravityModelId(model: string): string {
  const argon = RETIRED_ARGON.exec(model);
  if (argon) return `gemini-4-neon${argon[1]?.toLowerCase() ?? ""}`;
  return ANTIGRAVITY_ALIASES[model.toLowerCase()] ?? model;
}

export type AntigravityModelKind =
  | { kind: "adjustable"; efforts: readonly EffortLevel[] }
  /** `gemini-4-neon-high`: the effort is part of the id, and `--effort` may only repeat it. */
  | { kind: "fixed"; effort: EffortLevel }
  /** `gemini-pro-orchestrator*`: takes no effort at all. */
  | { kind: "none" }
  | { kind: "unknown" };

export function antigravityModelKind(model: string | undefined): AntigravityModelKind {
  if (!model) return { kind: "unknown" };
  const adjustable = ANTIGRAVITY_ADJUSTABLE[model];
  if (adjustable) return { kind: "adjustable", efforts: adjustable };
  const m = SUFFIXED.exec(model);
  if (m && ANTIGRAVITY_ADJUSTABLE[m[1]!]?.includes(m[2] as EffortLevel)) return { kind: "fixed", effort: m[2] as EffortLevel };
  if (model.startsWith("gemini-pro-orchestrator")) return { kind: "none" };
  return { kind: "unknown" };
}

/**
 * The model id and effort to hand to `agy`. An effort the model lacks is lowered to the nearest one it
 * has (the way hub treats codex's "ultra" on claude), and dropped for models whose id fixes it or that
 * take none, with a note saying so. A model hub doesn't know passes whatever effort was asked for.
 */
export function antigravityPlan(model: string | undefined, effort: EffortLevel | undefined): { model: string | undefined; effort: EffortLevel | undefined; note?: string } {
  const id = model === undefined ? undefined : antigravityModelId(model);
  const aliasNote =
    model !== undefined && id !== model
      ? RETIRED_ARGON.test(model)
        ? `model ${model} is no longer offered by agy; using ${id}`
        : `model ${model} is agy's ${id}`
      : undefined;
  const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("; ") || undefined;
  if (effort === undefined) return { model: id, effort, note: aliasNote };
  const k = antigravityModelKind(id);
  switch (k.kind) {
    case "adjustable": {
      if (k.efforts.includes(effort)) return { model: id, effort, note: aliasNote };
      const lower = EFFORT_LEVELS.slice(0, EFFORT_LEVELS.indexOf(effort)).filter((e) => k.efforts.includes(e));
      const use = lower[lower.length - 1] ?? k.efforts[0]!;
      return { model: id, effort: use, note: join(aliasNote, `effort ${use} (${id} has no "${effort}"; it takes ${k.efforts.join("|")})`) };
    }
    case "fixed":
      return { model: id, effort: undefined, note: join(aliasNote, effort === k.effort ? undefined : `effort ignored (${id} is always ${k.effort}; use the base model to choose)`) };
    case "none":
      return { model: id, effort: undefined, note: join(aliasNote, `effort ignored (${id} takes none)`) };
    default:
      return { model: id, effort, note: aliasNote };
  }
}

/** agy blames `--effort` when the model id is unknown to it; say what is probably wrong. */
export function antigravityErrorHint(error: string): string | undefined {
  if (/--effort is not supported for model|not recognized as a known model/i.test(error)) {
    return "agy may not know this model id: `agy models` lists them (e.g. gemini-4-neon, gemini-4-carbon)";
  }
  return undefined;
}
