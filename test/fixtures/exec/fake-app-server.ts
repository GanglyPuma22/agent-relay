/**
 * A stand-in for `codex app-server`: speaks the protocol hub uses over stdio, from a scenario file.
 * Env FAKE_APP_SCENARIO = path to {dir, steps, ignoreInterrupt?}. Everything the client sends is appended
 * to <dir>/received.jsonl, and what it answers to the server's requests to <dir>/answers.jsonl.
 *
 * Steps (run after turn/start): {notify: {method, params}} | {ask: {method, params}} | {sleep: ms} |
 * {exit: code} | {hang: true} (wait for turn/interrupt) | {garbage: "text"}.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = JSON.parse(readFileSync(process.env.FAKE_APP_SCENARIO!, "utf8")) as {
  dir: string;
  steps: Record<string, any>[];
  ignoreInterrupt?: boolean;
  argv?: boolean;
};
const out = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const log = (file: string, m: unknown) => appendFileSync(`${scenario.dir}/${file}`, `${JSON.stringify(m)}\n`);
if (scenario.argv) log("argv.jsonl", process.argv.slice(2));

const thread = "01aaaaaa-0000-7000-8000-000000000001";
const turn = "01aaaaaa-0000-7000-8000-0000000000t1";
const waiting = new Map<number, (r: any) => void>();
let nextId = 100;
let started = false;
let interrupted: (() => void) | undefined;

async function play() {
  for (const step of scenario.steps) {
    if (step.notify) out(step.notify);
    else if (step.garbage) process.stdout.write(`${step.garbage}\n`);
    else if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep));
    else if (step.exit !== undefined) process.exit(step.exit);
    else if (step.hang) await new Promise<void>((r) => (interrupted = r));
    else if (step.ask) {
      const id = nextId++;
      out({ id, method: step.ask.method, params: step.ask.params });
      const reply = await new Promise<any>((r) => waiting.set(id, r));
      log("answers.jsonl", reply);
    }
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log("received.jsonl", m);
  if (m.method && m.id !== undefined) {
    if (m.method === "initialize") out({ id: m.id, result: { userAgent: "fake", codexHome: "/x", platformOs: "linux" } });
    else if (m.method === "thread/start" || m.method === "thread/resume") out({ id: m.id, result: { thread: { id: m.params.threadId ?? thread }, approvalPolicy: m.params.approvalPolicy, approvalsReviewer: m.params.approvalsReviewer } });
    else if (m.method === "turn/start") {
      out({ id: m.id, result: { turn: { id: turn, items: [], status: "inProgress" } } });
      if (!started) {
        started = true;
        out({ method: "turn/started", params: { threadId: m.params.threadId, turn: { id: turn, status: "inProgress" } } });
        void play();
      }
    } else if (m.method === "turn/interrupt") {
      out({ id: m.id, result: {} });
      if (!scenario.ignoreInterrupt) {
        out({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id: turn, items: [], status: "interrupted", error: null } } });
        interrupted?.();
      }
    } else out({ id: m.id, error: { code: -32601, message: "no such method" } });
  } else if (m.id !== undefined) waiting.get(m.id)?.(m), waiting.delete(m.id);
}).on("close", () => process.exit(0));
