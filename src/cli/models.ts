/**
 * `hub models` and `hub models check`: what each registry role resolves to, whether the provider
 * still lists it, and whether a newer one is out. The hub server runs the check once a week and tells
 * the owner. Report-only: nothing here changes hub.yaml or calls a model.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { codexCatalogSlugs } from "../agent/exec/harness.ts";
import { antigravityModelId } from "../config/antigravity-models.ts";
import { ConfigError, loadConfig } from "../config/load.ts";
import { MODEL_DEFAULTS, resolveModels, sameEmbeddingSpace, tierRoles, type ResolvedRole } from "../config/models.ts";
import type { HubConfig } from "../config/schema.ts";
import { loadSecrets, type LoadedSecrets } from "../server/secrets.ts";
import { compareVersions, familyPattern, familyVersion, isFamilyWord, ofFamily, templateOf } from "../shared/model-family.ts";
import { configDir, dataDir } from "../shared/paths.ts";

const USAGE = `usage: hub models [--json] [--config <path>]
       hub models check [--json] [--config <path>]
  hub models         each model role (ask, embed, router, review, dispatch tiers) and the id it resolves to,
                     with where that came from (models.<role>.pin, an older hub.yaml key, or the default)
  hub models check   per role, reads the provider's live model list where there is one, and reports
                     ok / missing / newer (a newer id in the same family, and the hub.yaml line to change) /
                     unchecked (with the reason). It never changes hub.yaml and makes no model calls.
  The hub server runs the same check every Monday from 08:30, keeps the result for hub report and the
  weekly review, and sends the owner a Telegram note (rules.approvals.owner.telegram) once for each newer
  model, and weekly while one is missing.
  Exit status of check: 0, or 1 when a configured id is missing.`;

/** advisory: a machine-local catalog (codex, agy) lacks the id; other nodes may have it, so it never counts as missing. */
export type CheckStatus = "ok" | "missing" | "advisory" | "newer" | "unchecked" | "error" | "unset";

export interface RoleCheck {
  role: string;
  provider: string;
  id: string | null;
  status: CheckStatus;
  /** The newest id in the role's family, when it differs from `id`. */
  newer?: string;
  /** A family word the provider resolves (Codex "sol"): what it resolves to now. */
  resolved?: string;
  /** With `newer`: how to take it. */
  change?: string;
  note?: string;
}

export interface CheckReport {
  checked_at: number;
  roles: RoleCheck[];
  missing: number;
  newer: number;
  /** The weekly check only: what the owner was last told about each role, and when. */
  told?: Record<string, { news: string; at: number }>;
  /** The weekly check only: a list couldn't be read, or the note not sent, so it isn't done for this week. */
  again?: true;
}

/** A provider's model ids (`created`: since when it lists each, where it says), or why there are none. */
export type Catalog = { ids: string[]; created?: Record<string, number>; note?: string } | { unchecked: string } | { error: string };

interface CliResult {
  status: number | null;
  stdout: string;
  error?: string;
}

export interface CheckDeps {
  fetch?: typeof fetch;
  /** Runs a local CLI (codex, agy); tests replace it. */
  run?: (bin: string, args: string[]) => CliResult | Promise<CliResult>;
  now?: () => number;
}

const TIMEOUT_MS = 20_000;

/** Never blocks: the server runs this on the thread that answers everything else. */
function defaultRun(bin: string, args: string[]): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(bin, args, { encoding: "utf8", timeout: 30_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? { status: typeof err.code === "number" ? err.code : null, stdout, error: err.message.split("\n")[0] } : { status: 0, stdout });
    });
  });
}

async function getJson(f: typeof fetch, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await f(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

/** Models from an OpenAI-compatible `/models` body (`{data: [{id, created}]}`). */
export function openaiModels(body: unknown): { ids: string[]; created: Record<string, number> } | undefined {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return undefined;
  const models = (data as ({ id?: unknown; created?: unknown } | null)[]).filter((m): m is { id: string; created?: unknown } => typeof m?.id === "string");
  return { ids: models.map((m) => m.id), created: Object.fromEntries(models.filter((m) => typeof m.created === "number").map((m) => [m.id, m.created as number])) };
}

/**
 * Ids from `agy models` output ("gemini-4-neon-high<TAB>Gemini Neon (High)"): the first word of
 * each line that looks like a model id. agy lists adjustable models once per effort, so the id
 * without the effort suffix ("gemini-4-neon", what hub passes with --effort) counts as listed too.
 */
export function agyModelIds(stdout: string): string[] {
  const ids = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const word = line.trim().split(/\s+/)[0] ?? "";
    if (!/^[a-z][a-z0-9.-]*[a-z0-9]$/.test(word) || !word.includes("-")) continue;
    ids.add(word);
    const base = /^(.+)-(?:low|medium|high|xhigh)$/.exec(word)?.[1];
    if (base) ids.add(base);
  }
  return [...ids];
}

/** Reads the live catalog for one role's provider. */
export async function fetchCatalog(r: ResolvedRole, secrets: LoadedSecrets, deps: CheckDeps = {}): Promise<Catalog> {
  const f = deps.fetch ?? fetch;
  const run = deps.run ?? defaultRun;
  try {
    switch (r.provider) {
      case "openai-compatible": {
        if (!r.base_url) return { unchecked: "no base_url for this role in hub.yaml" };
        const key = r.key_env ? secrets.get(r.key_env) : undefined;
        const models = openaiModels(await getJson(f, `${r.base_url.replace(/\/+$/, "")}/models`, key ? { authorization: `Bearer ${key}` } : {}));
        return models?.ids.length ? models : { error: "the /models answer lists no models" };
      }
      case "gemini": {
        const key = secrets.get(r.key_env ?? "GEMINI_API_KEY");
        if (!key) return { unchecked: `${r.key_env ?? "GEMINI_API_KEY"} is not set here` };
        const ids: string[] = [];
        let page: string | undefined;
        for (let i = 0; i < 10; i++) {
          const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`;
          const body = (await getJson(f, url, { "x-goog-api-key": key })) as { models?: { name?: unknown }[]; nextPageToken?: string };
          for (const m of body.models ?? []) if (typeof m.name === "string") ids.push(m.name.replace(/^models\//, ""));
          page = body.nextPageToken;
          if (!page) break;
        }
        return ids.length ? { ids } : { error: "ListModels answered with no models" };
      }
      case "jev":
        return { unchecked: "no list of its versions" };
      case "claude-cli":
        return { unchecked: "an exact id, and the Claude CLI has no list to check it against; a word like opus is always its newest" };
      case "codex-cli": {
        const res = await run("codex", ["debug", "models"]);
        if (res.status !== 0) return { unchecked: `no usable codex on this machine (${res.error ?? `exit ${res.status}`}); each node resolves its own` };
        const slugs = codexCatalogSlugs(res.stdout);
        return slugs ? { ids: slugs, note: "this machine's Codex catalog; other nodes may differ" } : { error: "codex debug models printed no models array" };
      }
      case "agy": {
        const res = await run("agy", ["models"]);
        if (res.status !== 0) return { unchecked: `no usable agy on this machine (${res.error ?? `exit ${res.status}`})` };
        const ids = agyModelIds(res.stdout);
        return ids.length ? { ids, note: "this machine's agy" } : { error: "couldn't read any model ids from agy models" };
      }
    }
  } catch (err) {
    return { error: `couldn't list ${r.provider} models: ${(err as Error).message}` };
  }
}

const OPENROUTER = "https://openrouter.ai/api/";

/**
 * Jev's versions on OpenRouter. Its /models leaves them out, but it answers for each one by name; the names of
 * newer ones come from the other lists hub reads (OpenCode's has them).
 */
async function jevCatalog(r: ResolvedRole, others: Catalog[], deps: CheckDeps): Promise<Catalog> {
  const [author, family] = r.family.split("/");
  const mine = leadingVersion(r.family, r.id!);
  if (!family || !mine || !r.base_url?.startsWith(OPENROUTER)) return { unchecked: "only jev on OpenRouter can be checked" };
  const newer = others
    .flatMap((c) => ("ids" in c ? c.ids : []))
    .map((id) => id.slice(id.lastIndexOf("/") + 1))
    .filter((id) => compareVersions(familyVersion(family, id) ?? [0], mine) > 0);
  if (!newer.length && others.some((c) => "error" in c)) return { error: "couldn't read the list that names newer versions" };
  const ids: string[] = [];
  try {
    for (const id of new Set([r.id!, ...newer.map((n) => `${author}/${n}`)])) {
      const res = await (deps.fetch ?? fetch)(`${OPENROUTER}v1/models/${id}/endpoints`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.ok) ids.push(id);
      else if (res.status !== 404) throw new Error(`HTTP ${res.status}`);
    }
  } catch (err) {
    return { error: `couldn't ask OpenRouter about jev: ${(err as Error).message}` };
  }
  return { ids, note: "OpenRouter has no list of jev's versions; newer ones are looked for by the names on the other lists hub reads" };
}

/** The template a role's catalog ids follow (a Codex family word "sol" -> "gpt-{v}-sol"). */
function catalogTemplate(r: ResolvedRole): string | undefined {
  if (familyPattern(r.family)) return r.family;
  const d = MODEL_DEFAULTS[r.role];
  if (r.provider === "codex-cli" && /^[a-z]+$/.test(r.family)) return `gpt-{v}-${r.family}`;
  return d.catalogFamily;
}

/** The version an off-pattern id starts with ("gemini-embedding-2-preview" -> [2]), or undefined. */
export function leadingVersion(template: string, id: string): number[] | undefined {
  const pre = template.split("{v}")[0];
  if (pre === undefined || !id.startsWith(pre)) return undefined;
  const m = /^(\d+(?:\.\d+)*)/.exec(id.slice(pre.length));
  return m ? m[1]!.split(".").map(Number) : undefined;
}

interface Release {
  version: number[];
  /** Since when the provider lists it. */
  at: number;
}

/**
 * Where an id stands in its family: by version, then by when it was listed. A dated build
 * ("deepseek-v4.1-flash-1214") counts where the list says since when: on OpenRouter the id without a date stays
 * the first build of that version.
 */
function releaseOf(template: string, id: string, created: Record<string, number> = {}): Release | undefined {
  const dated = /^(.+)-(?:\d{4}|\d{8})$/.exec(id);
  const version = familyVersion(template, id) ?? (dated && created[id] !== undefined ? familyVersion(template, dated[1]!) : undefined);
  return version && { version, at: created[id] ?? 0 };
}

const compareReleases = (a: Release, b: Release) => compareVersions(a.version, b.version) || a.at - b.at;

function newestRelease(catalog: { ids: string[]; created?: Record<string, number> }, template: string): { id: string; release: Release } | undefined {
  let best: { id: string; release: Release } | undefined;
  for (const id of catalog.ids) {
    const release = releaseOf(template, id, catalog.created);
    if (release && (!best || compareReleases(release, best.release) > 0)) best = { id, release };
  }
  return best;
}

/** How the owner takes a newer id. */
function howToChange(r: ResolvedRole, newer: string): string {
  const sameSpace = r.role === "embed" && sameEmbeddingSpace(newer).includes(r.id!);
  if (r.role === "embed" && !sameSpace) return "see docs/embedding-migration.md; a new name in hub.yaml alone empties the search index";
  // How sure it is decides what runs by itself, and that differs from version to version.
  const first = r.role === "router" ? "try it on your own past jobs, then " : sameSpace ? `run \`hub embed compare --model ${newer}\` on the server, then ` : "";
  const after = sameSpace ? "; nothing is embedded again and every stored vector stays in use" : "";
  return `${first}set ${r.source === "default" ? `models.${r.role}.pin` : r.from} to ${newer} in hub.yaml and restart hub-server${after}`;
}

/** Compares one role against its provider's catalog. Pure, so tests feed it mocked catalogs. */
export function checkRole(r: ResolvedRole, catalog: Catalog): RoleCheck {
  const c = compareRole(r, catalog);
  return c.newer ? { ...c, change: howToChange(r, c.newer) } : c;
}

function compareRole(r: ResolvedRole, catalog: Catalog): RoleCheck {
  const base = { role: r.role, provider: r.provider, id: r.id ?? null };
  if (!r.id) return { ...base, status: "unset", note: "not set up in hub.yaml" };
  // A family word needs no change in hub.yaml, but it is only as new as the CLI that picks it.
  if (isFamilyWord(r.id) && (r.provider === "claude-cli" || (r.provider === "codex-cli" && "unchecked" in catalog))) {
    return { ...base, status: "unchecked", note: `the newest ${r.id} that ${r.provider === "claude-cli" ? "Claude Code" : "Codex"} on each machine knows; an old one there stays on an older model` };
  }
  if ("unchecked" in catalog) return { ...base, status: "unchecked", note: catalog.unchecked };
  if ("error" in catalog) return { ...base, status: "error", note: catalog.error };
  const ids = new Set(catalog.ids);
  const template = catalogTemplate(r);
  const best = template ? newestRelease(catalog, template) : undefined;
  const newest = best?.id;
  const extra = catalog.note ? { note: catalog.note } : {};

  // codex and agy catalogs are this machine's only: a gap there is advice, never "missing".
  const local = r.provider === "codex-cli" || r.provider === "agy";
  const absent = (why?: string): RoleCheck =>
    local
      ? { ...base, status: "advisory", note: ["advisory (this machine's catalog)", why].filter(Boolean).join("; ") }
      : { ...base, status: "missing", ...(why ? { note: why } : {}) };
  // A family word (Codex "sol") is resolved by the provider: fine while the family has a member.
  if (r.provider === "codex-cli" && /^[a-z]+$/.test(r.id)) {
    return newest ? { ...base, status: "ok", resolved: newest, ...extra } : absent(`no ${template} model is listed`);
  }
  const id = r.provider === "agy" ? antigravityModelId(r.id) : r.id;
  // First: a provider can drop a preview from its list and still answer to it once its release is out.
  if (newest && id.startsWith(newest) && /^-(?:preview|exp|beta)\b/.test(id.slice(newest.length))) return { ...base, status: "newer", newer: newest, note: "the release of the preview in use" };
  if (!ids.has(id)) return { ...absent(), ...(newest ? { newer: newest } : {}), ...(id !== r.id ? { resolved: id } : {}) };
  if (best && newest && newest !== id && template) {
    const theirs = best.release.version;
    const mine = releaseOf(template, id, catalog.created);
    if (mine) {
      if (compareReleases(best.release, mine) > 0) return { ...base, status: "newer", newer: newest, ...extra };
    } else {
      // Off-pattern (a preview, a dated snapshot): compare the version it starts with; an older release is never "newer".
      const own = leadingVersion(template, id);
      if (own && compareVersions(theirs, own) > 0) return { ...base, status: "newer", newer: newest, note: `${id} is off-pattern (${template})` };
      return { ...base, status: "ok", note: `${id} is off-pattern (${template}); newest release in the family: ${newest}` };
    }
  }
  return { ...base, status: "ok", ...(id !== r.id ? { resolved: id } : {}), ...extra };
}

const DISPATCH_ROLE = /^(codex|claude|antigravity)_(top|worker)$/;

/** The models the enabled targets of a dispatch role's harness name for its tier, with the hub.yaml key of each. */
function dispatchModels(config: HubConfig | undefined, role: ResolvedRole["role"]): { from: string; id: string }[] {
  const [, harness, tier] = DISPATCH_ROLE.exec(role) ?? [];
  return Object.entries(config?.targets ?? {})
    .filter(([key, t]) => key.endsWith(`:${harness}`) && t.enabled !== false)
    .flatMap(([key, t]) => {
      const list = t.tiers?.[tier as "top" | "worker"];
      if (list) return list.map((id, i) => ({ from: `targets.${key}.tiers.${tier}[${i}]`, id }));
      return tier === "top" && !t.tiers && t.default_model ? [{ from: `targets.${key}.default_model`, id: t.default_model }] : [];
    });
}

/**
 * The roles as hub really runs them. For dispatch that is what the targets name: an exact id there counts over
 * the registry's family word, and only it can be behind. (agy has no family words: "neon" is one exact id.) An id
 * outside its role's default family (another model for hub ask) is followed in its own.
 */
function rolesInUse(config: HubConfig | undefined): ResolvedRole[] {
  return resolveModels(config).map((role) => {
    const named = DISPATCH_ROLE.test(role.role) ? dispatchModels(config, role.role).find((m) => role.provider === "agy" || !isFamilyWord(m.id)) : undefined;
    const r: ResolvedRole = named ? { ...role, id: named.id, source: "legacy", from: named.from } : role;
    if (!r.id || (isFamilyWord(r.id) && r.provider !== "agy") || r.family !== MODEL_DEFAULTS[r.role].family) return r;
    // agy's ids can end in an effort ("gemini-4-neon-high").
    const id = r.provider === "agy" ? antigravityModelId(r.id).replace(/-(?:low|medium|high|xhigh)$/, "") : r.id;
    const template = catalogTemplate(r);
    return template && ofFamily(template, id) ? r : { ...r, family: templateOf(id) ?? id };
  });
}

/** Why hub.yaml has no use for this role, or null: a newer model for a job hub doesn't do is no news. */
function unused(config: HubConfig | undefined, role: ResolvedRole["role"]): string | null {
  if (role === "embed") return config?.embed ? null : "no embed: section in hub.yaml";
  if (role === "router") return config?.router?.classifier ? null : "no router: section in hub.yaml";
  const [, harness, tier] = DISPATCH_ROLE.exec(role) ?? [];
  if (!harness) return null;
  return dispatchModels(config, role).length ? null : `no ${harness} target in hub.yaml names a model for the ${tier} tier`;
}

/** Without agy on this machine: Google's own list, whose ids agy shares, can still say that a newer one is out. */
function checkByGemini(r: ResolvedRole, gemini: Catalog, why: string): RoleCheck {
  const base = { role: r.role, provider: r.provider, id: r.id ?? null };
  const newest = "ids" in gemini ? newestRelease(gemini, r.family) : undefined;
  const mine = leadingVersion(r.family, antigravityModelId(r.id!));
  if (!newest || !mine) return { ...base, status: "unchecked", note: why };
  if (compareVersions(newest.release.version, mine) <= 0) return { ...base, status: "ok", note: "the Gemini API lists nothing newer; agy itself isn't on this machine" };
  return { ...base, status: "newer", newer: newest.id, note: "by the Gemini API's list", change: `once \`agy models\` lists it where Antigravity runs, ${howToChange(r, newest.id)}` };
}

export async function checkModels(config: HubConfig | undefined, secrets: LoadedSecrets, deps: CheckDeps = {}): Promise<CheckReport> {
  const roles = rolesInUse(config);
  // One catalog read per provider endpoint, shared by the roles on it.
  const cache = new Map<string, Promise<Catalog>>();
  const catalogOf = (r: ResolvedRole) => {
    const key = `${r.provider} ${r.base_url ?? ""} ${r.key_env ?? ""}`;
    if (!cache.has(key)) cache.set(key, fetchCatalog(r, secrets, deps));
    return cache.get(key)!;
  };
  const embed = roles.find((r) => r.role === "embed")!;
  const results = await Promise.all(
    roles.map(async (r) => {
      if (!r.id) return checkRole(r, { ids: [] });
      const why = unused(config, r.role);
      if (why) return { role: r.role, provider: r.provider, id: r.id, status: "unset" as const, note: why };
      const others = roles.filter((o) => o.provider === "openai-compatible" && o.id);
      const catalog = r.provider === "jev" ? await jevCatalog(r, await Promise.all(others.map(catalogOf)), deps) : await catalogOf(r);
      const c = r.provider === "agy" && "unchecked" in catalog && embed.provider === "gemini" ? checkByGemini(r, await catalogOf(embed), catalog.unchecked) : checkRole(r, catalog);
      return r.conflict ? { ...c, note: [c.note, r.conflict].filter(Boolean).join("; ") } : c;
    }),
  );
  return {
    checked_at: (deps.now ?? Date.now)(),
    roles: results,
    missing: results.filter((x) => x.status === "missing").length,
    newer: results.filter((x) => x.status === "newer").length,
  };
}

export function formatCheck(rep: CheckReport): string[] {
  const lines = [`model check ${new Date(rep.checked_at).toISOString()}: ${rep.missing} missing, ${rep.newer} with a newer id`];
  for (const c of rep.roles) {
    const extra = [c.resolved ? `-> ${c.resolved}` : null, c.newer ? `newer: ${c.newer}` : null, c.note, c.change ? `to switch: ${c.change}` : null].filter(Boolean).join(" · ");
    lines.push(`  ${c.role.padEnd(19)} ${c.status.padEnd(9)} ${(c.id ?? "-").padEnd(30)} ${extra}`);
  }
  return lines;
}

function formatList(config: HubConfig | undefined): string[] {
  const lines: string[] = [];
  for (const r of resolveModels(config)) {
    const where = r.source === "default" ? "default" : r.source === "unset" ? "not set" : r.from;
    lines.push(`  ${r.role.padEnd(19)} ${(r.id ?? "-").padEnd(30)} ${r.provider.padEnd(17)} family ${r.family.padEnd(28)} (${where})${r.target ? ` on ${r.target}` : ""}`);
    if (r.conflict) lines.push(`  ${"".padEnd(19)} note: ${r.conflict}`);
  }
  // What targets actually dispatch with, next to the role that describes it.
  const byRole = new Map(resolveModels(config).map((r) => [r.role, r]));
  for (const [key, t] of Object.entries(config?.targets ?? {})) {
    if (!t.tiers) continue;
    const roles = tierRoles(key.split(":")[1] ?? "");
    const tiers = (["top", "worker"] as const).map((tier) => {
      const list = t.tiers?.[tier];
      if (!list) return null;
      const expect = roles ? byRole.get(roles[tier])?.id : undefined;
      const differs = expect && list[0] !== expect ? ` (registry ${roles![tier]}: ${expect})` : "";
      return `${tier} ${list.join("/")}${differs}`;
    });
    lines.push(`  target ${key}: ${tiers.filter(Boolean).join(" · ")}`);
  }
  return lines;
}

/** Where the server keeps its weekly check, read by hub report and hub review. */
export function latestCheckPath(data = dataDir()): string {
  return join(data, "models", "check-latest.json");
}

/** The saved check if there is one younger than `maxAgeMs`, else null. */
export function readLatestCheck(path = latestCheckPath(), maxAgeMs = 8 * 86_400_000, now = Date.now()): CheckReport | null {
  try {
    const rep = JSON.parse(readFileSync(path, "utf8")) as CheckReport;
    return Array.isArray(rep?.roles) && now - rep.checked_at <= maxAgeMs ? rep : null;
  } catch {
    return null;
  }
}

function saveCheck(rep: CheckReport, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rep, null, 2)}\n`);
  renameSync(tmp, path);
}

// --- the weekly check, run by the hub server ------------------------------------------------------

const HOUR_MS = 60 * 60_000;
/** After a check that couldn't finish, the next try waits this long. */
export const RETRY_MS = 6 * HOUR_MS;
/** A missing model is told again in the next weekly check: whatever used it is failing. */
const REPEAT_MISSING_MS = 6 * 24 * HOUR_MS;

/** The last Monday 08:30, this machine's time: before the weekly review (09:00) reads the result. */
export function lastSlot(now: number): number {
  const d = new Date(now);
  d.setHours(8, 30, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (d.getTime() > now) d.setDate(d.getDate() - 7);
  return d.getTime();
}

/** What there is to tell the owner about a role, or null. */
function newsOf(c: RoleCheck): string | null {
  return c.status === "missing" ? `missing: ${c.id}` : c.status === "newer" ? `newer: ${c.newer}` : null;
}

/** The roles with news the owner hasn't heard. */
export function untold(rep: CheckReport, told: CheckReport["told"] = {}): RoleCheck[] {
  return rep.roles.filter((c) => {
    const news = newsOf(c);
    const before = told[c.role];
    return news !== null && (before?.news !== news || (c.status === "missing" && rep.checked_at - before.at >= REPEAT_MISSING_MS));
  });
}

/** The owner's note about `roles`, or null when there is nothing to say. */
export function ownerNote(roles: RoleCheck[]): string | null {
  if (!roles.length) return null;
  const job = (c: RoleCheck) => MODEL_DEFAULTS[c.role as ResolvedRole["role"]]?.job ?? c.role;
  const lines = roles.map((c) => {
    const what = c.status === "missing" ? `${job(c)}: ${c.id} is no longer offered${c.newer ? `; the newest like it is ${c.newer}` : ""}` : `${job(c)}: ${c.newer} is out (now ${c.id})`;
    return `- ${what}.${c.change ? ` To switch: ${c.change}.` : ""}`;
  });
  return `hub models: ${roles.length} to look at. Hub changed nothing; switching is up to you.\n${lines.join("\n")}`;
}

/**
 * The server's weekly check; call it every few minutes. It checks once per Monday slot (at the first call after
 * one it missed), and again when a model in hub.yaml changed since. The result is kept for hub report and the
 * review, and the owner is told once per newer model. `send` is null without an owner's channel.
 */
export function weeklyModelCheck(o: {
  config: HubConfig;
  secrets: LoadedSecrets;
  path: string;
  send: ((text: string) => Promise<void>) | null;
  log: (message: string) => void;
  deps?: CheckDeps;
}): (now?: number) => Promise<void> {
  let tried = -Infinity;
  return async (now = Date.now()) => {
    if (now - tried < RETRY_MS) return;
    const prev = readLatestCheck(o.path, Infinity);
    const same = rolesInUse(o.config).every((r) => prev?.roles.find((c) => c.role === r.role)?.id === (r.id ?? null));
    if (prev && same && !prev.again && prev.checked_at >= lastSlot(now)) return;
    tried = now;
    try {
      const rep = await checkModels(o.config, o.secrets, { ...o.deps, now: () => now });
      const news = untold(rep, prev?.told);
      const note = ownerNote(news);
      let sent = false;
      if (note && o.send) {
        await o.send(note).then(
          () => (sent = true),
          (err) => o.log(`model check: the owner's note wasn't sent: ${(err as Error).message}`),
        );
      }
      const told: NonNullable<CheckReport["told"]> = {};
      for (const c of rep.roles) {
        const before = prev?.told?.[c.role];
        if (sent && news.includes(c)) told[c.role] = { news: newsOf(c)!, at: now };
        // Kept while it's still so, or can't be told: news isn't new again after a list that couldn't be read.
        else if (before && (before.news === newsOf(c) || c.status === "error" || c.status === "unchecked")) told[c.role] = before;
      }
      const again = rep.roles.some((c) => c.status === "error") || (note !== null && o.send !== null && !sent);
      saveCheck({ ...rep, told, ...(again ? { again: true as const } : {}) }, o.path);
    } catch (err) {
      o.log(`model check failed: ${(err as Error).message}`);
    }
  };
}

export interface ModelsCliDeps extends CheckDeps {
  secrets?: LoadedSecrets;
}

/** `hub models [check] ...` */
export async function run(args: string[], deps: ModelsCliDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const check = args[0] === "check";
  let values;
  try {
    ({ values } = parseArgs({
      args: check ? args.slice(1) : args,
      options: {
        json: { type: "boolean", default: false },
        config: { type: "string" },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  let config: HubConfig;
  try {
    config = loadConfig(values.config ?? join(configDir(), "hub.yaml")).config;
  } catch (err) {
    if (err instanceof ConfigError) for (const issue of err.issues) console.error(issue);
    else console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  if (!check) {
    if (values.json) console.log(JSON.stringify({ roles: resolveModels(config) }, null, 2));
    else for (const l of formatList(config)) console.log(l);
    return 0;
  }
  const rep = await checkModels(config, deps.secrets ?? loadSecrets(config.secrets?.env_files ?? []), deps);
  if (values.json) console.log(JSON.stringify(rep, null, 2));
  else {
    for (const l of formatCheck(rep)) console.log(l);
    const weekly = readLatestCheck(undefined, Infinity);
    console.log(weekly ? `the server's weekly check last ran ${new Date(weekly.checked_at).toISOString()}` : "no weekly check is saved on this machine (the hub server keeps it on its own)");
  }
  return rep.missing > 0 ? 1 : 0;
}
