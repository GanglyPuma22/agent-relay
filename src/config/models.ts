/**
 * The model registry: every model role hub uses, by provider + family + optional exact pin,
 * and the one place their defaults live. Code that needs a role's model id asks
 * `resolveRole`; nothing else in src should carry a default model id.
 *
 * Where a role's id comes from, first match wins:
 *   1. `models.<role>.pin` in hub.yaml
 *   2. the older per-feature key, so configs written before the registry keep working
 *      (`ask.models[0|1].model`, `embed.model`, `router.classifier.model`)
 *   3. `models.<role>.family` for providers that resolve a family word themselves
 *      (Claude CLI aliases, Codex families on the node, agy short names)
 *   4. the default below
 * An unpinned API role never floats on its own: the server checks weekly (src/cli/models.ts), tells
 * the owner when a newer id in its family is out, and a person changes the pin.
 */
import type { HubConfig } from "./schema.ts";

/** Who serves a role, which also says how its live catalog can be read. */
export const MODEL_PROVIDERS = [
  /** An OpenAI-compatible API (opencode-go, OpenRouter, a gateway): `GET <base_url>/models`. */
  "openai-compatible",
  /** Gemini API: `GET /v1beta/models` (ListModels). */
  "gemini",
  /** A decisions API (OpenRouter's jev router): no per-version catalog. */
  "jev",
  /** The Claude CLI on a node, which resolves its own aliases ("opus"). */
  "claude-cli",
  /** Codex on a node: `codex debug models`. */
  "codex-cli",
  /** Antigravity's `agy`: `agy models`. */
  "agy",
] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export const MODEL_ROLES = [
  "ask_primary",
  "ask_fallback",
  "embed",
  "router",
  "review",
  "codex_top",
  "codex_worker",
  "claude_top",
  "claude_worker",
  "antigravity_top",
  "antigravity_worker",
] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export interface RoleDefaults {
  provider: ModelProvider;
  /** A template with `{v}` for the version ("deepseek-v{v}-flash"), or a family word the provider resolves ("opus"). */
  family: string;
  /** The default exact id; none for roles whose id must come from config (ask) or that float by family word. */
  pin?: string;
  /** `review` only: the "node:harness" that writes the weekly review. */
  target?: string;
  /** For the check: the template the provider's ids follow when `family` is a bare word. */
  catalogFamily?: string;
  /** What the owner knows it by, for messages. */
  job: string;
  description: string;
}

/** The defaults: the only copy of each role's model id in src. */
export const MODEL_DEFAULTS: Record<ModelRole, RoleDefaults> = {
  ask_primary: { provider: "openai-compatible", family: "deepseek-v{v}-flash", job: "hub ask", description: "hub ask: plan + answer, first try (ask.models[0])" },
  ask_fallback: { provider: "openai-compatible", family: "deepseek/deepseek-v{v}-flash", job: "hub ask's backup", description: "hub ask: used when the primary fails (ask.models[1])" },
  embed: { provider: "gemini", family: "gemini-embedding-{v}", pin: "gemini-embedding-2", job: "search", description: "search embeddings (changing it is a migration: docs/embedding-migration.md)" },
  router: { provider: "jev", family: "typesafe/jev-{v}", pin: "typesafe/jev-1.13", job: "the router and model gate", description: "hub d without --to (router) and the model gate" },
  review: { provider: "claude-cli", family: "opus", target: "server:claude", job: "the weekly review", description: "writes the weekly hub review" },
  codex_top: { provider: "codex-cli", family: "sol", catalogFamily: "gpt-{v}-sol", job: "Codex, top tier", description: "Codex dispatch, top tier" },
  codex_worker: { provider: "codex-cli", family: "luna", catalogFamily: "gpt-{v}-luna", job: "Codex, worker tier", description: "Codex dispatch, worker tier" },
  claude_top: { provider: "claude-cli", family: "opus", job: "Claude, top tier", description: "Claude dispatch, top tier" },
  claude_worker: { provider: "claude-cli", family: "opus", job: "Claude, worker tier", description: "Claude dispatch, worker tier" },
  antigravity_top: { provider: "agy", family: "gemini-{v}-neon", pin: "gemini-4-neon", job: "Antigravity, top tier", description: "Antigravity dispatch, top tier" },
  antigravity_worker: { provider: "agy", family: "gemini-{v}-hydrogen", pin: "gemini-4-hydrogen", job: "Antigravity, worker tier", description: "Antigravity dispatch, worker tier" },
};

/** `router.classifier.url` when hub.yaml names none. */
export const JEV_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";

/** Google's API for the embed role. */
export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta";

export const DEFAULT_EMBED_MODEL = MODEL_DEFAULTS.embed.pin!;
export const DEFAULT_ROUTER_MODEL = MODEL_DEFAULTS.router.pin!;

/**
 * Embedding ids whose vectors can be searched together, because their provider says they share one
 * embedding space. A stored vector keeps the id it was made under, and search loads the whole group,
 * so moving between these ids rewrites and re-embeds nothing. Add a group only on the provider's word
 * and after `hub embed compare` agrees.
 *
 * gemini-embedding-2-preview is retired: since 2026-11-06 Google answers it with gemini-embedding-2, "same
 * embedding space", no re-indexing needed (https://aistudio.google.com/docs/models/gemini-embedding-2-preview,
 * read 2026-12-22).
 */
const SHARED_EMBEDDING_SPACES: readonly (readonly string[])[] = [["gemini-embedding-2-preview", "gemini-embedding-2"]];

/** Every id whose stored vectors `model`'s queries can search, `model` included. */
export function sameEmbeddingSpace(model: string): readonly string[] {
  return SHARED_EMBEDDING_SPACES.find((ids) => ids.includes(model)) ?? [model];
}

export interface ResolvedRole {
  role: ModelRole;
  provider: ModelProvider;
  family: string;
  /** The id hub uses; undefined when the role isn't set up (e.g. no second ask model). */
  id: string | undefined;
  /** Where `id` came from. */
  source: "models.pin" | "legacy" | "models.family" | "default" | "unset";
  /** The hub.yaml key that set it, for messages. */
  from?: string;
  /** Set when `models.<role>.pin` and the older key both name an id and they differ. */
  conflict?: string;
  target?: string;
  /** For catalog checks of API roles. */
  base_url?: string;
  key_env?: string;
  description: string;
}

type RoleConfig = { provider?: ModelProvider; family?: string; pin?: string; target?: string };

function legacy(
  config: HubConfig | undefined,
  role: ModelRole,
): { id?: string; from?: string; base_url?: string; key_env?: string; provider?: ModelProvider } {
  if (!config) return {};
  switch (role) {
    case "ask_primary":
    case "ask_fallback": {
      const i = role === "ask_primary" ? 0 : 1;
      const m = config.ask?.models[i];
      return m ? { id: m.model, from: `ask.models[${i}].model`, base_url: m.base_url, key_env: m.key_env } : {};
    }
    case "embed":
      return {
        id: config.embed?.model,
        from: "embed.model",
        key_env: config.embed?.key_env,
        provider: config.embed?.provider,
        base_url: config.embed?.provider === "openai-compatible" ? config.embed.base_url : undefined,
      };
    case "router": {
      const c = config.router?.classifier;
      const llm = c?.provider === "llm-json";
      // The url's default is OpenRouter's decisions API, which has no /models list to read.
      const url = c?.url && !(llm && c.url === JEV_DECISIONS_URL) ? c.url : undefined;
      return { id: c?.model, from: "router.classifier.model", base_url: url, key_env: c?.key_env, provider: llm ? "openai-compatible" : undefined };
    }
    default:
      return {};
  }
}

/** The providers that take a bare family word as the model and resolve it themselves. */
const FAMILY_WORD_PROVIDERS: readonly ModelProvider[] = ["claude-cli", "codex-cli", "agy"];

export function resolveRole(config: HubConfig | undefined, role: ModelRole): ResolvedRole {
  const d = MODEL_DEFAULTS[role];
  const own = ((config?.models as Record<string, RoleConfig> | undefined)?.[role] ?? {}) as RoleConfig;
  const old = legacy(config, role);
  // Embeddings go where the embed section says, whatever the registry entry calls it.
  const provider = (role === "embed" ? old.provider : undefined) ?? own.provider ?? old.provider ?? d.provider;
  const family = own.family ?? d.family;
  const base = { role, provider, family, target: own.target ?? d.target, base_url: old.base_url, key_env: old.key_env, description: d.description };
  if (own.pin) {
    const conflict = old.id && old.id !== own.pin ? `${old.from} says ${old.id}; models.${role}.pin (${own.pin}) wins` : undefined;
    return { ...base, id: own.pin, source: "models.pin", from: `models.${role}.pin`, ...(conflict ? { conflict } : {}) };
  }
  if (old.id) return { ...base, id: old.id, source: "legacy", from: old.from };
  if (own.family && FAMILY_WORD_PROVIDERS.includes(provider)) return { ...base, id: own.family, source: "models.family", from: `models.${role}.family` };
  // The ask roles have no default id: their endpoint, key and model come from ask.models.
  if (role === "ask_primary" || role === "ask_fallback") return { ...base, id: undefined, source: "unset" };
  const id = d.pin ?? (FAMILY_WORD_PROVIDERS.includes(provider) ? d.family : undefined);
  return { ...base, id, source: id ? "default" : "unset" };
}

export function resolveModels(config: HubConfig | undefined): ResolvedRole[] {
  return MODEL_ROLES.map((r) => resolveRole(config, r));
}

/** The embedding model id in use (registry, then embed.model, then the default). */
export function embedModel(config: HubConfig | undefined): string {
  return resolveRole(config, "embed").id ?? DEFAULT_EMBED_MODEL;
}

/** The name the embedding vectors in use are stored under. */
export function embedStoredAs(config: HubConfig | undefined): string {
  const e = config?.embed;
  return (e?.provider === "openai-compatible" ? e.stored_as : undefined) ?? embedModel(config);
}

/** Every address hub ask, the embeddings and the router send to, with where hub.yaml says it. */
export function modelUrls(config: HubConfig): { path: (string | number)[]; url: string }[] {
  const { embed, ask, router } = config;
  const asked = (["models", "plan", "pick", "answer"] as const).flatMap((step) => {
    const models = step === "models" ? ask?.models : ask?.[step]?.models;
    return (models ?? []).map((m, i) => ({ path: ["ask", ...(step === "models" ? [] : [step]), "models", i, "base_url"], url: m.base_url }));
  });
  const c = router?.classifier;
  return [
    ...(embed ? [embed.provider === "gemini" ? { path: ["embed", "provider"], url: GEMINI_URL } : { path: ["embed", "base_url"], url: embed.base_url }] : []),
    ...asked,
    ...(c ? [{ path: ["router", "classifier", "url"], url: c.url }] : []),
    ...(c?.prefer ? [{ path: ["router", "classifier", "prefer", "url"], url: c.prefer.url }] : []),
  ];
}

/** The router classifier's model id. */
export function routerModel(config: HubConfig | undefined): string {
  return resolveRole(config, "router").id ?? DEFAULT_ROUTER_MODEL;
}

/** The model for `ask.models[i]`: the registry pin for the first two, else the entry's own. */
export function askModel(config: HubConfig, i: number): string {
  const entry = config.ask?.models[i];
  if (i === 0 || i === 1) return resolveRole(config, i === 0 ? "ask_primary" : "ask_fallback").id ?? entry?.model ?? "";
  return entry?.model ?? "";
}

/** `hub review`'s default --to ("server:claude:opus"). */
export function reviewTarget(config: HubConfig | undefined): string {
  const r = resolveRole(config, "review");
  return `${r.target ?? MODEL_DEFAULTS.review.target}:${r.id ?? MODEL_DEFAULTS.review.family}`;
}

/** Which registry roles describe a target's tiers: `codex` -> codex_top / codex_worker. */
export function tierRoles(harness: string): { top: ModelRole; worker: ModelRole } | undefined {
  if (harness === "codex") return { top: "codex_top", worker: "codex_worker" };
  if (harness === "claude") return { top: "claude_top", worker: "claude_worker" };
  if (harness === "antigravity") return { top: "antigravity_top", worker: "antigravity_worker" };
  return undefined;
}
