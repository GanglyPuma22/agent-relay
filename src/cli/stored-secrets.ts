/** `hub admin secrets scan|clean`: secrets stored before the redactor knew their form. Counts only, never a value. */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/load.ts";
import { CleanRefused, CleanUnfinished, cleanStoredSecrets, cleanWasCutOff, scanStoredSecrets, type SecretScan } from "../server/stored-secrets.ts";
import { configDir, dataDir } from "../shared/paths.ts";

const USAGE = `usage: hub admin secrets scan [--by month|day] [--json] [--config <path>] [--data <dir>]
       hub admin secrets clean [--apply --backup <new file>] [--by month|day] [--json] [--config <path>] [--data <dir>]

scan   counts keys and passwords stored unhidden, by kind, machine and date. It only reads, can run
       beside the server, and never prints a value.
clean  without --apply, says what it would replace. With it, copies the database to the backup file,
       then replaces each one with [REDACTED:<kind>]. Stop the server first.`;

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

function print(scan: SecretScan): void {
  if (scan.matches === 0) {
    console.log(`Nothing found in ${scan.scanned} records.`);
    return;
  }
  const total = (key: "kind" | "machine") => {
    const sums = new Map<string, number>();
    for (const c of scan.counts) sums.set(c[key], (sums.get(c[key]) ?? 0) + c.matches);
    return [...sums].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`).join(", ");
  };
  console.log(`${scan.matches} found in ${scan.records} of ${scan.scanned} records.`);
  console.log(`by kind: ${total("kind")}`);
  console.log(`by machine: ${total("machine")}\n`);
  console.log(table([["KIND", "MACHINE", "DATE", "WHERE", "FOUND"], ...scan.counts.map((c) => [c.kind, c.machine, c.date, c.where, String(c.matches)])]));
  console.log("");
  if (scan.embedded) console.log(`${scan.embedded} of these messages have a vector, so their text went to the embedding provider.`);
  if (scan.notCleanable) console.log(`${scan.notCleanable} can't be cleaned: unfinished or unanswered jobs, job permissions, open service requests, skill changes, or shared files.`);
  console.log("Some may be examples or test values. A real key stays usable until you replace it at its service.");
}

export function run(args: string[]): number {
  const [sub, ...rest] = args;
  if (sub !== "scan" && sub !== "clean") {
    console.log(USAGE);
    return sub === "--help" || sub === "-h" ? 0 : 2;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      by: { type: "string", default: "month" },
      json: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      backup: { type: "string" },
      config: { type: "string" },
      data: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if ((values.by !== "month" && values.by !== "day") || (sub === "scan" && (values.apply || values.backup)) || values.apply !== (values.backup !== undefined)) {
    console.error(USAGE);
    return 2;
  }
  const dbPath = join(values.data ?? dataDir(), "hub.sqlite");
  if (!existsSync(dbPath)) {
    console.error(`no hub database at ${dbPath}: run this on the server's machine`);
    return 1;
  }
  let extraPatterns: string[] = [];
  const configPath = values.config ?? join(configDir(), "hub.yaml");
  try {
    extraPatterns = loadConfig(configPath).config.redact?.extra_patterns ?? [];
  } catch {
    console.error(`warning: could not read ${configPath}; using the built-in patterns only`);
  }

  if (cleanWasCutOff(dbPath)) {
    console.error("An earlier clean was cut off, so the file may still hold old text that a scan no longer sees. Run it again: stop the server, then clean --apply --backup <another new file>.");
  }
  let last = Date.now();
  const onProgress = (scanned: number, where: string) => {
    if (Date.now() - last < 5000) return;
    last = Date.now();
    console.error(`… ${scanned} records read (${where})`);
  };
  const options = { extraPatterns, by: values.by as "month" | "day", onProgress };
  try {
    if (!values.apply) {
      const scan = scanStoredSecrets(dbPath, options);
      if (values.json) console.log(JSON.stringify(scan, null, 2));
      else {
        print(scan);
        if (sub === "clean" && scan.matches > 0) {
          console.log(`\nDry run: nothing was changed. To replace ${scan.matches - scan.notCleanable} of them, stop the server and add --apply --backup <new file>.`);
        }
      }
      return 0;
    }
    const backup = resolve(values.backup!);
    const result = cleanStoredSecrets(dbPath, backup, options);
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      print(result);
      console.log(`\nReplaced ${result.matches - result.notCleanable - result.left}, ${result.left} left.`);
      console.log(`The copy at ${backup} still holds the old text: delete it once Hub looks right.`);
      console.log("Not reached: transcripts on each machine, older backups, and text already sent to the embedding provider.");
    }
    return result.left === 0 ? 0 : 1;
  } catch (err) {
    if (err instanceof CleanUnfinished) {
      console.error(`The clean was cut off (${err.message}). Nothing is lost, but old text may still be in the file. Run it again with another new backup file.`);
      return 1;
    }
    // SQLite's messages name tables and files, never a row's content.
    console.error(err instanceof CleanRefused ? err.message : `failed: ${(err as Error).message}`);
    return 1;
  }
}
