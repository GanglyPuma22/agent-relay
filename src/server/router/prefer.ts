/** Two providers of the same decision model as one classifier: `first` is asked, and the backup, in the time that is left, when it fails. */
import type { Classifier } from "./types.ts";

export function preferring(first: Classifier, backup: (timeoutMs: number) => Classifier, timeoutMs: number): Classifier {
  return {
    name: backup(timeoutMs).name,
    async classify(input) {
      const start = performance.now();
      try {
        return await first.classify(input);
      } catch {
        const out = await backup(timeoutMs - (performance.now() - start)).classify(input);
        return { ...out, latency_ms: Math.round(performance.now() - start) };
      }
    },
  };
}
