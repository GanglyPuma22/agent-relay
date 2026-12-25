/**
 * Which provider answers Hub's model calls. Each job (hub ask, the router) has its providers in order: a
 * subscription first, a paid API as the backup. The backup hides a broken first choice, so this counts who
 * answered each job, for `hub status`, and tells the owner when a provider keeps refusing Hub's key. In memory only: it starts over with the server.
 */
import type { ModelCalls } from "../shared/api.ts";

/** Refusals in a row before the owner hears about it; one alone can be the provider's own trouble. */
const REFUSALS = 3;
const TELL_AGAIN_MS = 24 * 3_600_000;
const REFUSED = /\bHTTP (401|402|403)\b/;

export class ModelProviders {
  /** The owner's channel, once there is one. */
  tell?: (text: string) => Promise<void>;
  private jobs: ModelCalls = [];

  constructor(
    private now: () => number = Date.now,
    private log: (msg: string) => void = () => {},
  ) {}

  /**
   * `job` asks these providers, in this order. What it returns takes each call: null when it was answered,
   * else the error, which must hold no key and no text.
   */
  job(job: string, names: string[]): (name: string, error: string | null) => void {
    const providers = [...new Set(names)].map((name) => ({ name, answered: 0, failed: 0, failing_since: null, last_error: null, last_error_at: null }) as ModelCalls[number]["providers"][number]);
    this.jobs.push({ job, providers });
    const refused = new Map<string, number>();
    const told = new Map<string, number>();
    return (name, error) => {
      const at = providers.findIndex((p) => p.name === name);
      const p = providers[at];
      if (!p) return;
      if (error === null) {
        p.answered++;
        p.failing_since = null;
        refused.delete(name);
        return;
      }
      const now = this.now();
      p.failed++;
      p.failing_since ??= now;
      p.last_error = error;
      p.last_error_at = now;
      const status = REFUSED.exec(error)?.[0];
      refused.set(name, status ? (refused.get(name) ?? 0) + 1 : 0);
      if (refused.get(name)! < REFUSALS || now - (told.get(name) ?? -Infinity) < TELL_AGAIN_MS) return;
      told.set(name, now);
      const backups = providers.slice(at + 1).map((b) => b.name);
      const text =
        `Hub: ${name} refused the last ${REFUSALS} calls for ${job} (${status}). ` +
        (backups.length ? `${backups.join(" or ")} answers instead, which may cost money per call. ` : "") +
        "Check its key and plan; hub status shows when it answers again.";
      this.log(text);
      this.tell?.(text).catch(() => this.log("the note about refused model calls wasn't sent"));
    };
  }

  view(): ModelCalls {
    return this.jobs;
  }
}
