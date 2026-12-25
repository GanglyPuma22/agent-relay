import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parse } from "yaml";
import { formatZodError, hubConfigSchema, type HubConfig, type NodeConfig } from "./schema.ts";

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(issues.join("\n"));
    this.name = "ConfigError";
  }
}

/** Replace a leading "~" (or "~/") with the current user's home directory. */
export function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return homedir() + value.slice(1);
  return value;
}

/** `nodes.<n>.{harnesses,path_roots,protected_paths,run_path}`, `repos.<r>.paths` and `redact.never_ship_paths`. */
const NODE_LOCAL_KEYS: ReadonlySet<string> = new Set(["harnesses", "never_ship_paths", "path_roots", "protected_paths", "run_path", "paths"]);
/** Part of the version, so agents fetch their settings again after an update that changes what they are sent. */
const CONFIG_FORMAT = "2";

/**
 * Recursively expand "~" at the start of every string found in a value.
 * Keys in `nodeLocal` are left as written: they're paths on the node, whose
 * home isn't the server's, and the node expands them itself.
 */
function expandTildesDeep<T>(value: T, nodeLocal: ReadonlySet<string> = NODE_LOCAL_KEYS): T {
  if (typeof value === "string") {
    return expandTilde(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => expandTildesDeep(v, nodeLocal)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = nodeLocal.has(k) ? v : expandTildesDeep(v, nodeLocal);
    }
    return out as T;
  }
  return value;
}

/**
 * Load and validate hub.yaml from disk. `version` is the first 12 hex
 * characters of sha256 over CONFIG_FORMAT and the raw file bytes, used as a cheap
 * change-detection token (`config_version`) that agents compare against.
 * Throws ConfigError with human-readable "path: message" lines on failure.
 */
export function loadConfig(path: string): { config: HubConfig; version: string } {
  const bytes = readFileSync(path);
  const version = createHash("sha256").update(CONFIG_FORMAT).update(bytes).digest("hex").slice(0, 12);
  let raw: unknown;
  try {
    raw = parse(bytes.toString("utf8"));
  } catch (err) {
    throw new ConfigError([`yaml parse error: ${(err as Error).message}`]);
  }
  const result = hubConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(formatZodError(result.error));
  }
  const config = expandTildesDeep(result.data);
  return { config, version };
}

/** Pull out one node's YAML entry, e.g. for GET /v1/config. */
export function nodeSlice(config: HubConfig, nodeName: string): NodeConfig | undefined {
  return config.nodes[nodeName];
}
