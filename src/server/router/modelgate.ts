/**
 * The model gate: a second, separate decision from routing. Whenever a run
 * names no model (with or without `--to`), the classifier picks a tier for
 * the task: "top" (the target's best models) or "worker" (cheaper ones for
 * simple, mechanical work). Quality comes first: it steps down only when the
 * classifier picks "worker" at `step_down_at` confidence or more, and any
 * failure means "top". The target maps the tier to its model (`tiers:` in
 * hub.yaml), so the same tier carries over when a run falls back to another
 * target.
 *
 * Only the redacted task (trimmed) and the profile leave the machine. Every
 * decision is logged in `model_decisions`, linked to its run, so the
 * threshold and the tier cards can be tuned from real outcomes.
 */
import type { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import { redactText } from "../../agent/redact.ts";
import type { HubConfig, ModelTier } from "../../config/schema.ts";
import type { ModelGateDecision, RunProfile } from "../../shared/api.ts";
import { ClassifyError, type Classifier } from "./types.ts";

/** What the classifier sees of a long prompt: the start carries the ask. */
const MAX_TASK_CHARS = 6_000;
const ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

const pct = (p: number): string => `${Math.round(p * 100)}%`;

function newId(db: Database): string {
  for (;;) {
    let id = "m";
    for (let i = 0; i < 6; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
    if (!db.query("SELECT 1 FROM model_decisions WHERE id = ?").get(id)) return id;
  }
}

export interface ModelGateInput {
  prompt: string;
  profile?: RunProfile;
  /** The target the run is headed for, for the log (the decision itself doesn't depend on it). */
  target?: string;
}

/**
 * Picks the tier for `input` and logs the decision. Never throws for a
 * classifier problem: without an answer it's "top". `takeCall` is asked for a
 * slot of the per-minute budget right before a classifier call (and only
 * then); false also means "top" without a call.
 */
export async function chooseTier(
  db: Database,
  config: HubConfig,
  classifier: Classifier | undefined,
  requester: string,
  input: ModelGateInput,
  mode: "dispatch" | "explain",
  now: number,
  takeCall: () => boolean = () => true,
): Promise<ModelGateDecision> {
  const gate = config.router?.model_gate;
  const task = redactText(input.prompt, config.redact?.extra_patterns ?? []);
  const decision: ModelGateDecision = {
    id: newId(db),
    classifier: classifier?.name ?? "none",
    tier: "top",
    confidence: null,
    p_worker: null,
    reason: "",
    latency_ms: null,
    cost: null,
    error: null,
  };

  if (!classifier || !gate) decision.reason = "no classifier is set up (hub.yaml router:); top tier";
  else if (!gate.enabled) decision.reason = "the model gate is off (router.model_gate.enabled); top tier";
  else if (!takeCall()) decision.reason = "over router.max_per_minute, so no model gate call; top tier";
  else {
    try {
      const out = await classifier.classify({
        task: task.slice(0, MAX_TASK_CHARS),
        context: input.profile ? { profile: input.profile === "edit" ? "may edit files" : "read-only" } : {},
        options: [
          { id: "top", description: gate.top_description },
          { id: "worker", description: gate.worker_description },
        ],
        instructions: gate.instructions,
      });
      decision.confidence = out.confidence;
      decision.p_worker = out.probabilities.worker ?? 0;
      decision.latency_ms = out.latency_ms;
      decision.cost = out.cost;
      if (out.choice === "worker" && out.confidence >= gate.step_down_at) {
        decision.tier = "worker";
        decision.reason = `${classifier.name} rated it simple at ${pct(out.confidence)}; worker tier`;
      } else if (out.choice === "worker") {
        decision.reason = `${classifier.name} leaned simple at ${pct(out.confidence)}, under step_down_at ${pct(gate.step_down_at)}; top tier`;
      } else {
        decision.reason = `${classifier.name} picked the top tier at ${pct(out.confidence)}`;
      }
    } catch (err) {
      if (!(err instanceof ClassifyError)) throw err;
      decision.error = err.message;
      decision.reason = `the model gate failed (${err.message}); top tier`;
    }
  }

  db.query(
    `INSERT INTO model_decisions (id, requester, created_at, mode, target, task, classifier, tier, confidence, p_worker,
       decision_json, latency_ms, cost, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    decision.id,
    requester,
    now,
    mode,
    input.target ?? null,
    task.slice(0, 2000),
    decision.classifier,
    decision.tier,
    decision.confidence,
    decision.p_worker,
    JSON.stringify(decision),
    decision.latency_ms,
    decision.cost,
    decision.error,
  );
  return decision;
}

/** Links a dispatch decision to the run it chose the model for. */
export function linkModelDecision(db: Database, decisionId: string, runId: string): void {
  db.query("UPDATE model_decisions SET run_id = ? WHERE id = ?").run(runId, decisionId);
}

/** The model a target runs for `tier` (a missing worker list means the top list), or undefined without tiers. */
export function tierModels(tiers: { top: string[]; worker?: string[] } | undefined, tier: ModelTier): string[] | undefined {
  if (!tiers) return undefined;
  return tier === "worker" ? (tiers.worker ?? tiers.top) : tiers.top;
}
