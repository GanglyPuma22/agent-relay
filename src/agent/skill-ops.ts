/** Local deterministic operations: never dispatches a harness or remote command. */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { CLAUDE_TOKEN_ENV } from "../shared/claude-token.ts";
import { api } from "../shared/client.ts";
import { launchEnv } from "./exec/procs.ts";
import type { SkillOperationResult, SkillOperationSpec } from "../shared/skill-ops.ts";

const PROTOCOL = "hub-skills-worker/v1";
const MAX_BYTES = 32 * 1024 * 1024;
// The finish envelope may add indeterminate/error metadata after parsing stdout.
const MAX_OUTPUT_BYTES = MAX_BYTES - 1024;
const TIMEOUT_MS = 90_000;
const ACTION_FIELDS: Record<string, string[]> = {
  inventory: [], inspect: ["names", "content"], history: [], apply: ["plan"], rollback: ["receipt"],
};
export interface SkillWorkerConfig { worker: string; roots: Record<string, string>; python: string }
export interface SkillOperationDeps {
  dataDir: string;
  config: SkillWorkerConfig;
  /** A local test seam, never populated by an operation payload. */
  runWorker?: (config: SkillWorkerConfig, input: string) => Promise<SkillOperationResult>;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Walk lexically: resolving first would conceal the alias to reject. */
function checkPath(path: string, missing = false): void {
  if (!isAbsolute(path) || path.split(/[\\/]/).some(p => p === "..") || path.includes("\0")) throw new Error("absolute non-traversing local path required");
  const root = parse(path).root;
  let current = root;
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error("symlink path refused");
    } catch (error) {
      if (missing && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}
function validateConfig(config: SkillWorkerConfig): void {
  checkPath(config.worker);
  if (!lstatSync(config.worker).isFile()) throw new Error("local skill worker must be a file");
  if (!record(config.roots) || Object.keys(config.roots).length === 0) throw new Error("explicit skill roots required");
  for (const [target, root] of Object.entries(config.roots)) {
    if (!/^[a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+$/.test(target) || typeof root !== "string") throw new Error("invalid local skill target mapping");
    checkPath(root);
    if (!lstatSync(root).isDirectory()) throw new Error("skill root must be an existing directory");
  }
  if (!config.python || config.python.startsWith("-") || config.python.includes("\0")) throw new Error("invalid local Python executable");
}
/** Missing local configuration disables claims; malformed configuration is not advertised. */
export function loadSkillWorkerConfig(env: Record<string, string | undefined> = process.env): SkillWorkerConfig | undefined {
  if (env.HUB_SKILLS_WORKER === undefined && env.HUB_SKILLS_ROOTS === undefined) return undefined;
  if (!env.HUB_SKILLS_WORKER || !env.HUB_SKILLS_ROOTS) throw new Error("HUB_SKILLS_WORKER and HUB_SKILLS_ROOTS are both required");
  const config: SkillWorkerConfig = { worker: env.HUB_SKILLS_WORKER, roots: JSON.parse(env.HUB_SKILLS_ROOTS), python: env.HUB_SKILLS_PYTHON ?? (process.platform === "win32" ? "python" : "python3") };
  validateConfig(config);
  return config;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (record(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function workerInput(config: SkillWorkerConfig, spec: SkillOperationSpec): string {
  validateConfig(config); // Recheck immediately before execution, not just at startup.
  if (!Object.hasOwn(ACTION_FIELDS, spec.action)) throw new Error("unsupported skill action");
  if (!record(spec.request)) throw new Error("invalid skill request");
  if (spec.target.split(":")[0] !== spec.node || !Object.hasOwn(config.roots, spec.target)) throw new Error("unconfigured skill target");
  const root = config.roots[spec.target]!;
  const allowed = new Set(["root", "protocol", "action", "expected_host", ...ACTION_FIELDS[spec.action]!]);
  if (Object.keys(spec.request).some(key => !allowed.has(key))) throw new Error("unknown skill request field");
  if (spec.request.root !== undefined && spec.request.root !== root) throw new Error("request root differs from configured root");
  if (spec.request.action !== undefined && spec.request.action !== spec.action) throw new Error("request action mismatch");
  if (spec.request.protocol !== undefined && spec.request.protocol !== PROTOCOL) throw new Error("request protocol mismatch");
  if (spec.request.expected_host != null && typeof spec.request.expected_host !== "string") throw new Error("invalid expected host");
  if (!/^[a-f0-9]{64}$/.test(spec.worker_digest) || createHash("sha256").update(readFileSync(config.worker)).digest("hex") !== spec.worker_digest) throw new Error("skill worker digest mismatch");
  if (spec.action === "inspect") {
    if (!Array.isArray(spec.request.names) || spec.request.names.length > 4096 || spec.request.names.some(name => typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name))) throw new Error("unsafe skill names");
    if (spec.request.content !== undefined && typeof spec.request.content !== "boolean") throw new Error("invalid content flag");
  }
  if (spec.action === "apply") {
    if (!record(spec.request.plan) || spec.request.plan.target !== spec.target) throw new Error("plan target mismatch");
    if (spec.request.plan.worker_digest !== spec.worker_digest) throw new Error("plan worker digest mismatch");
  }
  if (spec.action === "rollback" && (!record(spec.request.receipt) || spec.request.receipt.target !== spec.target)) throw new Error("receipt target mismatch");
  const input = JSON.stringify({ ...spec.request, root, action: spec.action, protocol: PROTOCOL });
  if (Buffer.byteLength(input) > MAX_BYTES) throw new Error("skill request exceeds 32 MiB");
  return input;
}
function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function durableWrite(path: string, content: string, exclusive = false): void {
  checkPath(path, true);
  const temp = exclusive ? path : `${path}.tmp-${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  if (!exclusive) renameSync(temp, path);
  syncDirectory(dirname(path));
}
async function runWorker(config: SkillWorkerConfig, input: string): Promise<SkillOperationResult> {
  return new Promise(resolveResult => {
    const child = spawn(config.python, [config.worker], { shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: launchEnv({ [CLAUDE_TOKEN_ENV]: undefined }) });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: string | undefined;
    const timer = setTimeout(() => { failure = "skill worker timed out"; child.kill("SIGKILL"); }, TIMEOUT_MS);
    const consume = (data: Buffer, stdout: boolean) => {
      bytes += data.length;
      if (bytes > MAX_OUTPUT_BYTES) { failure = "skill worker output exceeds 32 MiB envelope limit"; child.kill("SIGKILL"); }
      else if (stdout) chunks.push(data);
    };
    child.stdout.on("data", (data: Buffer) => consume(data, true));
    child.stderr.on("data", (data: Buffer) => consume(data, false));
    child.stdin.on("error", () => {});
    child.once("error", () => { failure = "could not start configured skill worker"; });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (failure) return resolveResult({ ok: false, error: failure, indeterminate: true });
      try {
        const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!record(result) || typeof result.ok !== "boolean" || (result.error !== undefined && typeof result.error !== "string")) throw new Error("invalid reply");
        if (code !== 0 && result.ok) throw new Error("invalid exit status");
        resolveResult(result as unknown as SkillOperationResult);
      } catch { resolveResult({ ok: false, error: "invalid skill worker response", indeterminate: true }); }
    });
    child.stdin.end(input);
  });
}
/** At most one execution per id, including across processes and lost finish responses. */
export async function executeSkillOperation(deps: SkillOperationDeps, spec: SkillOperationSpec): Promise<SkillOperationResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{7,99}$/.test(spec.id) || spec.id.replace(/\.+$/, "").toLowerCase() === "worker.lock") return { ok: false, error: "invalid skill operation id" };
  try {
    const serialized = canonical(spec);
    if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error("skill request exceeds 32 MiB");
    const fingerprint = createHash("sha256").update(serialized).digest("hex");
    const dir = join(resolve(deps.dataDir), "skill-ops", spec.id);
    checkPath(dir, true);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    syncDirectory(dirname(dir));
    syncDirectory(dirname(dirname(dir)));
    const started = join(dir, "started.json");
    const terminal = join(dir, "result.json");
    try { durableWrite(started, JSON.stringify({ fingerprint, request: spec }), true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      checkPath(started);
      const previous = JSON.parse(readFileSync(started, "utf8"));
      if (previous.fingerprint !== fingerprint) return { ok: false, error: "skill operation id reused with changed request" };
      if (existsSync(terminal)) { checkPath(terminal); return JSON.parse(readFileSync(terminal, "utf8")); }
      return { ok: false, error: "skill operation already started without a terminal result; reconcile receipts/history manually", indeterminate: true };
    }
    let result: SkillOperationResult;
    let input: string;
    try { input = workerInput(deps.config, spec); }
    catch (error) {
      result = { ok: false, error: (error as Error).message };
      durableWrite(terminal, JSON.stringify(result));
      return result;
    }
    // Fence cross-process mutations, but allow read-only reconciliation of a stale lock.
    const lock = join(dirname(dir), "worker.lock");
    let locked = false;
    try {
      if (spec.action === "apply" || spec.action === "rollback") {
        durableWrite(lock, JSON.stringify({ id: spec.id, pid: process.pid }), true);
        locked = true;
      }
      result = await (deps.runWorker ?? runWorker)(deps.config, input);
      if (!result.ok && (spec.action === "apply" || spec.action === "rollback")) result = { ...result, indeterminate: true };
    } catch (error) {
      result = { ok: false, error: (error as NodeJS.ErrnoException).code === "EEXIST" ? "another skill worker holds the local execution lock; reconcile manually if stale" : "skill worker execution failed", indeterminate: true };
    }
    finally { if (locked) { unlinkSync(lock); syncDirectory(dirname(lock)); } }
    durableWrite(terminal, JSON.stringify(result));
    return result;
  } catch (error) { return { ok: false, error: (error as Error).message, indeterminate: true }; }
}
export interface ServeSkillOperationDeps extends SkillOperationDeps {
  serverUrl: string;
  token: string;
  log: (level: "info" | "error", message: string) => void;
}
/** Failed POSTs retain the immutable local response for the server's lease re-offer. */
export async function serveSkillOperation(deps: ServeSkillOperationDeps, spec: SkillOperationSpec): Promise<void> {
  const result = await executeSkillOperation(deps, spec);
  try {
    await api("POST", `/v1/skill-ops/${encodeURIComponent(spec.id)}/finish`, result, { serverUrl: deps.serverUrl, token: deps.token, timeoutMs: 120_000 });
    deps.log(result.ok ? "info" : "error", `skill operation ${spec.id}: ${result.ok ? "completed" : result.indeterminate ? "indeterminate" : "rejected"}`);
  } catch { deps.log("error", `skill operation ${spec.id}: finish not acknowledged; saved result retained`); }
}
