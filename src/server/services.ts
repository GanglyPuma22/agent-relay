/**
 * Builds the optional server services from hub.yaml + keys:
 * semantic indexing + hybrid retrieval, and `hub ask`. Anything
 * misconfigured is reported as a warning and left off, so the server
 * still starts and keyword search keeps working.
 */
import type { Database } from "bun:sqlite";
import { askModel, embedModel, embedStoredAs, JEV_DECISIONS_URL, routerModel, sameEmbeddingSpace } from "../config/models.ts";
import { redactText } from "../agent/redact.ts";
import type { EmbedConfig, HubConfig } from "../config/schema.ts";
import type { AskResponse, EmbedStatus, SearchResponse } from "../shared/api.ts";
import { ask, type AskStep, type ScopedAsk } from "./ask.ts";
import { makeEmbedder } from "./embed/make.ts";
import { EmbedQueue, embedStats } from "./embed/queue.ts";
import { VectorIndex } from "./embed/vector.ts";
import { cachedEmbedder, createHybridRetrieve } from "./hybrid.ts";
import type { LlmTarget } from "./llm.ts";
import { ModelProviders } from "./providers.ts";
import { makeJevClassifier } from "./router/jev.ts";
import { makeLlmJsonClassifier } from "./router/llmjson.ts";
import { preferring } from "./router/prefer.ts";
import type { Classifier } from "./router/types.ts";
import { search, type RetrieveRequest } from "./search.ts";
import type { LoadedSecrets } from "./secrets.ts";

/** A search waits this long for its query embedding before going keyword-only. */
const QUERY_EMBED_TIMEOUT_MS = 8_000;

export interface Services {
  retrieve: (req: RetrieveRequest) => Promise<SearchResponse>;
  ask?: (req: ScopedAsk) => Promise<AskResponse>;
  askMaxPerMinute?: number;
  /** Embeds new events in the background; the server runs it until shutdown. */
  embedQueue?: { run(signal: AbortSignal): Promise<void> };
  embedStatus?: () => EmbedStatus;
  /** Automatic routing (`hub d` without --to). */
  classifier?: Classifier;
  /** Who answers the model calls above. */
  providers: ModelProviders;
  warnings: string[];
}

/** The classifier hub.yaml `router.classifier` names, or a warning saying why there isn't one. */
export function buildClassifier(
  config: HubConfig,
  secrets: LoadedSecrets,
  fetchImpl?: typeof fetch,
  providers = new ModelProviders(),
): { classifier?: Classifier; warning?: string } {
  const c = config.router?.classifier;
  if (!c) return {};
  const apiKey = c.key_env ? secrets.get(c.key_env) : undefined;
  const timeoutMs = c.timeout_seconds * 1000;
  if (c.provider === "jev") {
    const model = routerModel(config);
    const host = new URL(c.url).hostname;
    const at = [
      ...(c.prefer ? [{ ...c.prefer, model: c.prefer.model ?? model.slice(model.lastIndexOf("/") + 1) }] : []),
      { name: host === "openrouter.ai" ? "openrouter" : host, url: c.url, key_env: c.key_env, model },
    ];
    const ready = at.filter((p) => !p.key_env || secrets.get(p.key_env));
    const unset = at.filter((p) => !ready.includes(p)).map((p) => p.key_env);
    if (!ready.length) return { warning: `router: disabled, ${unset.join(" and ")} is not set; hub d needs --to` };
    const record = providers.job("the router", ready.map((p) => p.name));
    const ask = (p: (typeof ready)[number], ms: number) =>
      makeJevClassifier({ url: p.url, model: p.model, apiKey: p.key_env && secrets.get(p.key_env), timeoutMs: ms, fetch: fetchImpl, onCall: (error) => record(p.name, error) });
    const [first, backup] = ready;
    return {
      // Both together stay within the one timeout.
      classifier: backup ? preferring(ask(first!, timeoutMs / 2), (ms) => ask(backup, ms), timeoutMs) : ask(first!, timeoutMs),
      ...(unset.length ? { warning: `router: only ${first!.name} is asked, ${unset[0]} is not set` } : {}),
    };
  }
  if (c.key_env && !apiKey) return { warning: `router: disabled, ${c.key_env} is not set; hub d needs --to` };
  if (!apiKey) return { warning: "router: disabled, the llm-json provider needs key_env" };
  // The defaults are jev's, which a chat API doesn't have.
  if (c.url === JEV_DECISIONS_URL || (!c.model && !config.models?.router?.pin)) return { warning: "router: disabled, the llm-json provider needs its own url and model" };
  return { ...(c.prefer ? { warning: "router: prefer is for provider jev only, so it does nothing here" } : {}), classifier: makeLlmJsonClassifier({ baseUrl: c.url, model: routerModel(config), apiKey, timeoutMs, fetch: fetchImpl }) };
}

export function llmTargets(config: HubConfig, secrets: LoadedSecrets): { targets: LlmTarget[]; warnings: string[] } {
  return withKeys((config.ask?.models ?? []).map((m, i) => ({ ...m, id: askModel(config, i) })), secrets, "ask");
}

/** The models whose key is set, ready to call, and a warning for each of the others. */
function withKeys(
  models: { name: string; id: string; base_url: string; key_env: string; session_header?: string }[],
  secrets: LoadedSecrets,
  where: string,
): { targets: LlmTarget[]; warnings: string[] } {
  const targets: LlmTarget[] = [];
  const warnings: string[] = [];
  for (const m of models) {
    const apiKey = secrets.get(m.key_env);
    if (!apiKey) warnings.push(`${where}: model "${m.name}" skipped, ${m.key_env} is not set`);
    else targets.push({ name: m.name, baseUrl: m.base_url, model: m.id, apiKey, sessionHeader: m.session_header });
  }
  return { targets, warnings };
}

/** Models whose stored vectors `model` can't search, with how many each has. */
function otherModels(db: Database, model: string): { model: string; n: number }[] {
  return db
    .query("SELECT model, COUNT(*) AS n FROM chunks WHERE status = 'done' AND model NOT IN (SELECT value FROM json_each(?)) GROUP BY model ORDER BY n DESC, model")
    .all(JSON.stringify(sameEmbeddingSpace(model))) as { model: string; n: number }[];
}

/**
 * What besides the model decides a gateway's vectors, kept beside them from the first ones on. The model's id
 * can't tell: a new prefix or size under the same id would quietly mix two kinds. While there are no vectors yet,
 * any setting may still change. Answers the settings that differ from those the stored vectors were made with.
 */
function recipeOf(db: Database, model: string, e: EmbedConfig): { changed: string[]; remember: () => void } {
  const key = `recipe:${model}`;
  const recipe = { dims: e.dims, document_prefix: (e.provider === "gemini" ? undefined : e.document_prefix) ?? "" };
  const stored = db.query("SELECT value FROM embed_state WHERE key = ?").get(key) as { value: string } | null;
  // Gemini's own vectors need no note, and nothing about them is new. One is there only if a gateway used the name.
  if (e.provider === "gemini" && !stored) return { changed: [], remember: () => {} };
  const remember = () => void db.query("INSERT OR REPLACE INTO embed_state (key, value) VALUES (?, ?)").run(key, JSON.stringify(recipe));
  const made = db.query("SELECT length(vec) AS dims FROM chunks WHERE status = 'done' AND model IN (SELECT value FROM json_each(?)) LIMIT 1").get(JSON.stringify(sameEmbeddingSpace(model))) as { dims: number } | null;
  if (!made) return { changed: [], remember };
  // Made without a note, by Gemini or an older build: no prefix, and their size can be seen.
  const was: typeof recipe = stored ? JSON.parse(stored.value) : { dims: made.dims, document_prefix: "" };
  return { changed: (["dims", "document_prefix"] as const).filter((k) => was[k] !== recipe[k]), remember };
}

export function buildServices(
  db: Database,
  config: HubConfig,
  secrets: LoadedSecrets,
  opts: {
    now?: () => number;
    fetch?: typeof fetch;
    retrieve?: Services["retrieve"];
    log?: (level: "info" | "error", msg: string) => void;
  } = {},
): Services {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((level, msg) => (level === "error" ? console.error(msg) : console.log(msg)));
  let retrieve = opts.retrieve ?? (async (req: RetrieveRequest) => search(db, req, now()));
  const redactPatterns = config.redact?.extra_patterns ?? [];
  // With a list of allowed hosts, an allowed one can't pass a request on to another.
  const send = opts.fetch ?? fetch;
  const modelFetch = config.model_hosts ? (((url: string, init?: RequestInit) => send(url, { redirect: "error", ...init })) as typeof fetch) : opts.fetch;
  const providers = new ModelProviders(now, (msg) => log("error", msg));
  const services: Services = { retrieve, providers, warnings: [...secrets.warnings] };

  if (config.embed && !opts.retrieve) {
    const e = config.embed;
    const apiKey = secrets.get(e.key_env);
    if (!apiKey) {
      services.warnings.push(`embed: disabled, ${e.key_env} is not set; search is keyword-only`);
    } else {
      const model = embedStoredAs(config);
      const common = { apiKey, model: embedModel(config), fetch: modelFetch };
      const index = VectorIndex.load(db, model, e.dims);
      const recipe = recipeOf(db, model, e);
      if (index.skippedOnLoad > 0 && !recipe.changed.includes("dims")) services.warnings.push(`embed: ${index.skippedOnLoad} stored vectors had the wrong size and were skipped`);
      const others = otherModels(db, model);
      if (others.length > 0) {
        const n = others.reduce((sum, o) => sum + o.n, 0);
        services.warnings.push(
          `embed: ${n} stored vectors were made by ${others.map((o) => o.model).join(", ")}, not ${model}. They are kept, but search by meaning can't use them, so those messages are found by their words only. ` +
            "To use them again, put the old embed settings back (docs/embedding-migration.md)",
        );
      }
      if (e.provider !== "gemini" && e.min_score === undefined) {
        services.warnings.push(`embed: min_score is not set, so a search by meaning also returns weak matches; set one that fits ${model} (docs/embedding-migration.md)`);
      }
      const queries = makeEmbedder(e, { ...common, timeoutMs: QUERY_EMBED_TIMEOUT_MS });
      const batchSize = e.provider === "gemini" ? undefined : e.batch_size;
      const queue = new EmbedQueue(db, makeEmbedder(e, common), index, { model, dims: e.dims, batchSize, redactPatterns, now, log });
      if (recipe.changed.length) {
        services.warnings.push(
          `embed: ${recipe.changed.map((k) => `embed.${k}`).join(" and ")} changed since the vectors stored as ${model} were made, and two kinds of vectors can't be compared. The stored ones are kept${recipe.changed.includes("dims") ? ", but search goes by words only until the size is back" : " and still searched"}; new messages wait. ` +
            "Put it back, or give the new way its own embed.stored_as (docs/embedding-migration.md)",
        );
      } else services.embedQueue = { run: (signal) => (recipe.remember(), queue.run(signal)) };
      services.embedStatus = () => ({ model, ...embedStats(db), indexed: index.size });
      retrieve = createHybridRetrieve({
        db,
        index,
        model,
        // Another model's scores have nothing to do with Gemini's cutoff, so without one of its own it has none.
        minScore: e.provider === "gemini" ? e.min_score : (e.min_score ?? 0),
        embedQuery: cachedEmbedder(async (q) => (await queries.embed([redactText(q, redactPatterns)], "RETRIEVAL_QUERY"))[0]!),
        now,
        log: (msg) => log("error", `search: ${msg}`),
      });
      services.retrieve = retrieve;
    }
  }

  if (config.ask) {
    const { targets, warnings } = llmTargets(config, secrets);
    services.warnings.push(...warnings);
    if (targets.length === 0) {
      services.warnings.push("ask: disabled, no model has a key");
    } else {
      const step = (name: "plan" | "pick" | "answer" | "check"): AskStep => {
        const s = config.ask?.[name];
        const own = s?.models && withKeys(s.models.map((m) => ({ ...m, id: m.model })), secrets, `ask.${name}`);
        services.warnings.push(...(own?.warnings ?? []));
        return { targets: own?.targets.length ? own.targets : undefined, thinking: s?.thinking, maxTokens: s?.max_tokens };
      };
      const [plan, pick, answer] = [step("plan"), step("pick"), step("answer")];
      const order = (s: AskStep) => (s.targets ?? targets).map((t) => t.name);
      const same = order(plan).join() === order(answer).join();
      const onPlan = providers.job(same ? "hub ask" : "hub ask's plan", order(plan));
      const onAnswer = same ? onPlan : providers.job("hub ask's answer", order(answer));
      const deps = {
        db,
        targets,
        retrieve,
        maxRounds: config.ask.max_rounds,
        timeoutMs: config.ask.timeout_seconds * 1000,
        redactPatterns,
        plan,
        pick,
        answer,
        check: config.ask.check && step("check"),
        now,
        fetch: modelFetch,
        onProvider: (step: string, name: string, error: string | null) => (/^(answer|check)/.test(step) ? onAnswer : onPlan)(name, error),
        log: (msg: string) => log("info", `hub ask: ${msg}`),
      };
      services.ask = (req) => ask(deps, req);
      services.askMaxPerMinute = config.ask.max_per_minute;
    }
  }

  const router = buildClassifier(config, secrets, modelFetch, providers);
  if (router.warning) services.warnings.push(router.warning);
  services.classifier = router.classifier;
  return services;
}
