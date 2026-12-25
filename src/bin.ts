/**
 * Entry point for the compiled binaries (and `bun src/bin.ts`). Separate from
 * main.ts because `import.meta.main` is false inside Windows binaries
 * cross-compiled from Linux, which made hub.exe exit 0 without running.
 */
import { main } from "./main.ts";

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
