/**
 * Loads the server's API keys from the env files named in hub.yaml
 * (`secrets.env_files`). Values are kept in a map handed to the modules
 * that need them, never logged; a variable already set in the process
 * environment wins, so a key can be overridden without editing files.
 */
import { existsSync, readFileSync } from "node:fs";
import { expandTilde } from "../config/load.ts";

export interface LoadedSecrets {
  get(name: string): string | undefined;
  /** Human-readable problems (missing files), for the startup log. */
  warnings: string[];
}

/** Parses KEY=VALUE lines (optional `export `, quotes, # comments). */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    if (value) out.set(key, value);
  }
  return out;
}

export function loadSecrets(files: string[], env: Record<string, string | undefined> = process.env): LoadedSecrets {
  const values = new Map<string, string>();
  const warnings: string[] = [];
  for (const f of files) {
    const path = expandTilde(f);
    if (!existsSync(path)) {
      warnings.push(`secrets: ${path} not found`);
      continue;
    }
    for (const [k, v] of parseEnvFile(readFileSync(path, "utf8"))) values.set(k, v);
  }
  return {
    get: (name) => env[name] || values.get(name),
    warnings,
  };
}
