import { parseArgs } from "node:util";
import type { Note } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { formatNote } from "./report.ts";

const USAGE = `usage: hub note "<what got in the way>" [--run <id>]
       hub note list [--since 7d] [--json]
  Records something about the hub worth fixing, as it happens: a confusing message, a run that
  went to the wrong place, a search that missed. hub report and the weekly review read them.`;

/** `hub note "<text>" [--run <id>]` · `hub note list [--since 7d] [--json]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const list = args[0] === "list";
  let values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: list ? args.slice(1) : args,
      options: {
        run: { type: "string" },
        since: { type: "string", default: "7d" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: !list,
      strict: true,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  try {
    if (list) {
      const res = await api<{ notes: Note[] }>("GET", `/v1/notes?${new URLSearchParams({ since: values.since! })}`);
      if (values.json) console.log(JSON.stringify(res, null, 2));
      else if (!res.notes.length) console.log("(no notes)");
      else for (const n of res.notes) console.log(formatNote(n));
      return 0;
    }
    const text = positionals.join(" ").trim();
    if (!text) {
      console.error(USAGE);
      return 2;
    }
    const note = await api<Note>("POST", "/v1/notes", { text, ...(values.run ? { run_id: values.run } : {}) });
    if (values.json) console.log(JSON.stringify(note, null, 2));
    else console.log(`noted (${note.id})`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
