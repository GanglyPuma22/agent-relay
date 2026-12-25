/**
 * The classifier seam for automatic routing: the pipeline hands a
 * classifier the (redacted) task plus one card per option it may pick, and
 * gets back a probability per option. Providers are swappable in hub.yaml
 * (`router.classifier.provider`): Jev through a decisions API, or any
 * OpenAI-compatible chat model answering in JSON.
 */

/** One option the classifier may pick: a target ("node:harness") or the pseudo-option "owner". */
export interface RouteOptionCard {
  id: string;
  /** What it is and what it's good for; this text is what the classifier judges by. */
  description: string;
}

export interface ClassifyInput {
  /** The task, already redacted and trimmed. */
  task: string;
  /** Extra context sent alongside the task (e.g. which node asked, the repo). Plain strings only. */
  context: Record<string, string>;
  options: RouteOptionCard[];
  /** The question, e.g. "Pick where this task should run." */
  instructions: string;
}

export interface ClassifyOutput {
  /** The option id the classifier picked. */
  choice: string;
  /** One entry per option id, summing to 1 (renormalized if the provider's didn't). */
  probabilities: Record<string, number>;
  /** How sure it is of `choice`, 0-1 (Jev reports its own; others: the top probability). */
  confidence: number;
  latency_ms: number;
  /** USD, when the provider reports it. */
  cost: number | null;
}

export interface Classifier {
  /** For logs and decisions, e.g. "jev:typesafe/jev-1.13". */
  readonly name: string;
  /** Throws ClassifyError on any failure; never returns a partial answer. */
  classify(input: ClassifyInput): Promise<ClassifyOutput>;
}

/** A failed classification. The message names the provider and the problem only: never the key or the task text. */
export class ClassifyError extends Error {}
