/**
 * Automatic routing: `hub d` without `--to`. The server narrows
 * the targets to the ones this node could actually use for this task (the
 * dispatch matrix, a routing `description`, the repo, the profile, a quota
 * pool that isn't limited), asks the classifier to pick among them plus the
 * pseudo-option "owner" (needs the owner), and decides:
 *
 *   - ask  when the task matches a `confirm_always` rule, when "owner" is
 *          picked or gets `ask_owner_at` or more, or when confidence is below
 *          `auto_run_at`; the requester chooses (or asks the owner);
 *   - run  otherwise, on the pick.
 *
 * Only the redacted task (trimmed), the requester's node name and the repo/
 * profile leave the machine. Every decision is logged in `route_decisions`,
 * and the run that follows records whether it went with the pick.
 */
import type { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import { redactText } from "../../agent/redact.ts";
import { MODEL_TIERS, type HubConfig, type ModelTier } from "../../config/schema.ts";
import { isRunProfile, type RouteDecision, type RouteOption, type RunProfile } from "../../shared/api.ts";
import type { MachineStatus } from "../machine-status.ts";
import { describePool, poolFor, poolStatus } from "../quota.ts";
import { targetDown } from "../health.ts";
import { checkResearchScope, defaultModelOf, matchesTarget, nodeOnline, parseTags, RunError, scrub } from "../runs.ts";
import { loadHoldReason, pressure } from "./load-guard.ts";
import { tierModels } from "./modelgate.ts";
import { ClassifyError, type Classifier, type ClassifyOutput, type RouteOptionCard } from "./types.ts";

/** The pseudo-option for work that needs the owner. */
export const OWNER = "owner";
const MAX_PROMPT_CHARS = 100_000;
/** What the classifier sees of a long prompt: the start carries the ask. */
const MAX_TASK_CHARS = 6_000;
/** A decision can be acted on for this long. */
const DECISION_TTL_MS = 3_600_000;
const ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export const DECISION_ID_PATTERN = /^d[2-9a-hjkmnp-z]{6}$/;

/**
 * Used when hub.yaml has no `router.confirm_always`: work no agent should
 * start unattended, whatever the classifier thinks. Worded narrowly (a match
 * only means "ask first").
 */
export const DEFAULT_CONFIRM_RULES: { pattern: string; reason: string }[] = [
  { pattern: String.raw`\b(firmware|esp32|arduino|motors?|servos?|power[- ]?cycle|solder(ing)?)\b`, reason: "physical hardware" },
  { pattern: String.raw`\b(pay|payment|invoice|purchase|buy|refund)\b`, reason: "spending money" },
  {
    pattern: String.raw`\b(tweet|publish)\b|\bpost\b.{0,40}\b(twitter|linkedin|reddit|instagram|facebook|bluesky|mastodon)\b|\bsend (an |the |a |this )?(e-?mail|dm|text message)\b`,
    reason: "posting or sending to other people",
  },
  {
    pattern: String.raw`\b(deploy|release|ship)\b.{0,40}\b(prod|production|live)\b|\bmerge\b.{0,60}\b(main|master)\b`,
    reason: "a production deploy or a merge to main",
  },
];

const PROFILE_RANK: Record<RunProfile, number> = { read: 0, research: 0, edit: 1 };

function newDecisionId(db: Database): string {
  for (;;) {
    let id = "d";
    for (let i = 0; i < 6; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
    if (!db.query("SELECT 1 FROM route_decisions WHERE id = ?").get(id)) return id;
  }
}

const pct = (p: number): string => `${Math.round(p * 100)}%`;

interface Candidates {
  cards: RouteOptionCard[];
  info: Map<string, { node_online: boolean; pool_state: RouteOption["pool_state"] }>;
  excluded: { target: string; reason: string }[];
}

function candidatePool(config: HubConfig, target: string, tier?: ModelTier): string {
  const settings = config.targets?.[target];
  const model = settings && ((tier ? tierModels(settings.tiers, tier)?.[0] : undefined) ?? defaultModelOf(settings));
  return poolFor(config, target, model);
}

/** The targets `requester` could use for this task, each with its routing card. */
function candidates(
  db: Database,
  config: HubConfig,
  requester: string,
  repo: string | undefined,
  profile: RunProfile | undefined,
  now: number,
  tier?: ModelTier,
): Candidates {
  const rc = repo ? config.repos?.[repo] : undefined;
  if (repo && !rc) throw new RunError(404, "unknown_repo", `no repo "${repo}" in hub.yaml repos`);
  if (rc?.policy === "forbidden") throw new RunError(403, "repo_forbidden", `repo "${repo}" is forbidden for dispatch`);
  if (rc?.policy === "readonly" && profile === "edit") throw new RunError(403, "repo_readonly", `repo "${repo}" is read-only for dispatch`);
  const allowed = config.rules?.dispatch_matrix?.[requester] ?? [];
  const out: Candidates = { cards: [], info: new Map(), excluded: [] };
  for (const [to, t] of Object.entries(config.targets ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const node = to.split(":")[0]!;
    const skip = (reason: string) => out.excluded.push({ target: to, reason });
    if (!t.enabled) skip("disabled");
    else if (!t.description) skip("no description in hub.yaml, so routing never picks it");
    else if (!allowed.some((p) => matchesTarget(p, to))) skip(`${requester} may not dispatch here`);
    else if (profile && PROFILE_RANK[profile] > PROFILE_RANK[t.max_profile]) skip(`allows at most the "${t.max_profile}" profile`);
    else if (profile === "research" && to.split(":")[1] !== "claude") skip('the "research" profile is for claude targets');
    else if (rc && !rc.paths[node]) skip(`repo "${repo}" isn't on ${node}`);
    else {
      // The pool of the model the run would start on: the asked tier's first, else the target's default.
      const status = poolStatus(db, config, candidatePool(config, to, tier), now);
      const down = targetDown(db, config, to, now);
      if (status.state === "limited") skip(describePool(status, now));
      else if (down) skip(`down in hub health: ${scrub(config, down.reason)}`);
      else {
        out.cards.push({ id: to, description: t.description });
        out.info.set(to, { node_online: nodeOnline(db, config, node, now), pool_state: status.state });
      }
    }
  }
  return out;
}

/**
 * Decides where `body.prompt` should run for `requester`. Throws RunError for
 * a bad request or when routing isn't configured; a classifier failure is an
 * "ask" decision carrying the error, so the caller can still choose by hand.
 */
export async function route(
  db: Database,
  config: HubConfig,
  classifier: Classifier | undefined,
  requester: string,
  body: unknown,
  now: number,
  machineStatus?: MachineStatus,
): Promise<RouteDecision> {
  const router = config.router;
  if (!router || !classifier) {
    throw new RunError(503, "router_not_configured", "automatic routing isn't set up (hub.yaml router: and its key); pass --to");
  }
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const prompt = typeof b.prompt === "string" ? b.prompt : "";
  if (!prompt.trim()) throw new RunError(400, "invalid_request", "prompt is empty");
  if (prompt.length > MAX_PROMPT_CHARS) throw new RunError(400, "invalid_request", `prompt is over ${MAX_PROMPT_CHARS} characters`);
  if (b.profile !== undefined && !isRunProfile(b.profile)) {
    throw new RunError(400, "invalid_request", 'profile must be "read", "research" or "edit"');
  }
  if (b.repo !== undefined && typeof b.repo !== "string") throw new RunError(400, "invalid_request", "invalid repo");
  if (b.tier !== undefined && !(MODEL_TIERS as readonly unknown[]).includes(b.tier)) {
    throw new RunError(400, "invalid_request", `tier must be ${MODEL_TIERS.join(" or ")}`);
  }
  // The run's tags, kept with the decision: a "test" decision that never becomes a run stays a test.
  const tags = parseTags(b.tags);
  const tier = b.tier as ModelTier | undefined;
  const profile = b.profile as RunProfile | undefined;
  checkResearchScope(db, requester, profile);
  const repo = (b.repo as string | undefined) || undefined;

  const found = candidates(db, config, requester, repo, profile, now, tier);
  const rules = router.confirm_always ?? DEFAULT_CONFIRM_RULES;
  const hit = rules.find((r) => new RegExp(r.pattern, "i").test(prompt));
  const decision: RouteDecision = {
    id: newDecisionId(db),
    classifier: classifier.name,
    action: "ask",
    target: null,
    confidence: null,
    p_owner: null,
    ranked: [],
    excluded: found.excluded,
    reason: "",
    confirm_rule: hit?.reason ?? null,
    auto_run_at: router.auto_run_at,
    latency_ms: null,
    cost: null,
    error: null,
  };

  let out: ClassifyOutput | undefined;
  if (found.cards.length === 0) {
    decision.reason = "no target can take this task (see excluded)";
  } else {
    const context: Record<string, string> = { from: requester };
    if (repo) context.repo = repo;
    if (profile) context.profile = profile === "edit" ? "may edit files" : "read-only";
    try {
      out = await classifier.classify({
        task: redactText(prompt, config.redact?.extra_patterns ?? []).slice(0, MAX_TASK_CHARS),
        context,
        options: [...found.cards, { id: OWNER, description: router.owner_description }],
        instructions: router.classifier.instructions,
      });
    } catch (err) {
      if (!(err instanceof ClassifyError)) throw err;
      decision.error = err.message;
      decision.reason = `the router's classifier failed (${err.message}); choose a target`;
    }
  }

  if (out) {
    decision.target = out.choice;
    decision.confidence = out.confidence;
    decision.p_owner = out.probabilities[OWNER] ?? 0;
    decision.latency_ms = out.latency_ms;
    decision.cost = out.cost;
    decision.ranked = found.cards
      .map((c) => ({ target: c.id, p: out.probabilities[c.id] ?? 0, ...found.info.get(c.id)! }))
      .sort((a, b) => b.p - a.p || a.target.localeCompare(b.target));
    if (hit) {
      decision.reason = `it matches an always-ask rule (${hit.reason})`;
    } else if (out.choice === OWNER || decision.p_owner >= router.ask_owner_at) {
      decision.reason = `this looks like something for the owner (${pct(decision.p_owner)} "needs the owner")`;
    } else if (out.confidence >= router.auto_run_at) {
      let hold: string | undefined;
      let moved = false;
      const group = router.portable_nodes ?? [];
      const [origin, harness] = out.choice.split(":");
      if (router.load_guard && tags?.split(",").includes("fleet-portable") &&
          b.check !== true && profile === "read" && !repo && origin && group.includes(origin) &&
          (harness === "claude" || harness === "codex")) {
        const initial = config.targets![out.choice]!;
        const scores = found.cards.flatMap(({ id }) => {
          const [node, kind] = id.split(":");
          const spec = config.targets![id]!;
          if (!node || !group.includes(node) || kind !== harness ||
              defaultModelOf(spec) !== defaultModelOf(initial) ||
              JSON.stringify(spec.tiers) !== JSON.stringify(initial.tiers) ||
              poolStatus(db, config, candidatePool(config, id, tier), now).state !== "ok") return [];
          const score = pressure(db, config, machineStatus, id);
          return score === undefined ? [] : [{ id, score }];
        }).sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
        const best = scores[0];
        const original = scores.find(s => s.id === out!.choice);
        // Preserve the classifier's affinity across small fluctuations.
        if (best && best.id !== out.choice && (!original || original.score - best.score >= 0.15)) {
          decision.target = best.id;
          moved = true;
        }
      }
      const selected = decision.target;
      if (router.load_guard && b.check !== true) {
        const quota = poolStatus(db, config, candidatePool(config, selected, tier), now);
        hold = quota.state === "ok" ? loadHoldReason(db, config, machineStatus, selected) : describePool(quota, now);
      }
      // Choosing took a while: what was picked may have gone down since.
      const down = b.check === true ? null : targetDown(db, config, selected, now);
      if (down) hold = `it just went down (${scrub(config, down.reason)})`;
      if (hold) {
        decision.reason = `automatic routing paused for ${selected}: ${hold}. Choose a target explicitly or retry with fresh capacity`;
      } else {
        decision.action = "run";
        const offline = found.info.get(selected)?.node_online === false;
        decision.reason = moved
          ? `${classifier.name} picked ${out.choice} at ${pct(out.confidence)}. Balanced portable read to ${selected} using fresh capacity`
          : `${classifier.name} picked ${out.choice} at ${pct(out.confidence)}${offline ? `; ${out.choice.split(":")[0]} is offline, so the run waits until it's back` : ""}`;
      }
    } else {
      decision.reason = `not sure enough (${pct(out.confidence)}, runs on its own at ${pct(router.auto_run_at)}); choose one`;
    }
  }

  db.query(
    `INSERT INTO route_decisions (id, requester, created_at, mode, task, classifier, action, target, confidence, p_owner,
       decision_json, latency_ms, cost, error, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    decision.id,
    requester,
    now,
    b.explain === true ? "explain" : "dispatch",
    redactText(prompt, config.redact?.extra_patterns ?? []).slice(0, 2000),
    decision.classifier,
    decision.action,
    decision.target,
    decision.confidence,
    decision.p_owner,
    JSON.stringify({ ...decision, balanced: decision.action === "run" && decision.target !== out?.choice }),
    decision.latency_ms,
    decision.cost,
    decision.error,
    tags,
  );
  return decision;
}

interface DecisionRow {
  decision_json: string;
  id: string;
  requester: string;
  created_at: number;
  mode: string;
  classifier: string;
  action: string;
  target: string | null;
  confidence: number | null;
  run_id: string | null;
}

/** The decision a new run follows; throws unless it's this node's, unused, recent, and not a dry run. */
export function takeDecision(db: Database, requester: string, id: unknown, now: number): DecisionRow {
  if (typeof id !== "string" || !DECISION_ID_PATTERN.test(id)) throw new RunError(400, "invalid_request", "invalid decision_id");
  const d = db.query("SELECT * FROM route_decisions WHERE id = ?").get(id) as DecisionRow | null;
  if (!d || d.requester !== requester) throw new RunError(404, "decision_not_found", `no routing decision ${id} for ${requester}`);
  if (d.mode !== "dispatch") throw new RunError(409, "decision_unusable", `decision ${id} was a dry run (hub route)`);
  if (d.run_id) throw new RunError(409, "decision_unusable", `decision ${id} already started run ${d.run_id}`);
  if (now - d.created_at > DECISION_TTL_MS) throw new RunError(409, "decision_unusable", `decision ${id} is over an hour old; route again`);
  return d;
}

/** Records what came of a decision, and returns the run's note on how it was routed. */
export function recordDecisionOutcome(db: Database, d: DecisionRow, chosen: string, runId: string, manual = false): string {
  const followed = !manual && d.action === "run" && d.target === chosen;
  db.query("UPDATE route_decisions SET outcome = ?, chosen_target = ?, run_id = ? WHERE id = ?").run(
    followed ? "auto" : "chosen",
    chosen,
    runId,
    d.id,
  );
  const conf = d.confidence === null ? "" : ` at ${pct(d.confidence)}`;
  return followed
    ? JSON.parse(d.decision_json).balanced === true
      ? `portable load balance after ${d.classifier} (decision ${d.id})`
      : `routed by ${d.classifier}${conf} (decision ${d.id})`
    : `chosen by hand; ${d.classifier} ${d.target ? `picked ${d.target}${conf}` : "gave no pick"} (decision ${d.id})`;
}
