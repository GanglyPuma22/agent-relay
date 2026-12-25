import { parentPort, workerData } from "node:worker_threads";
import type { HubConfig } from "../../src/config/schema.ts";
import { openDb } from "../../src/server/db.ts";
import { createRun, RunError } from "../../src/server/runs.ts";

const { path, config, body, now, gate } = workerData as {
  path: string;
  config: HubConfig;
  body: Record<string, unknown>;
  now: number;
  gate: SharedArrayBuffer;
};
const db = openDb(path);
const barrier = new Int32Array(gate);
parentPort!.postMessage("ready");
try {
  if (Atomics.wait(barrier, 0, 0, 10_000) === "timed-out") throw new Error("submission barrier timed out");
  const run = createRun(db, config, "win", body, now);
  parentPort!.postMessage({ status: 201, id: run.id });
} catch (err) {
  if (!(err instanceof RunError)) throw err;
  parentPort!.postMessage({ status: err.status, code: err.code });
} finally {
  db.close();
}
