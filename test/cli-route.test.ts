import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { EXIT_NEEDS_CHOICE, run as delegateRun } from "../src/cli/delegate.ts";
import { run as routeRun } from "../src/cli/route.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { Classifier } from "../src/server/router/types.ts";
import type { RouteDecision, RunDetail } from "../src/shared/api.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

function testConfig(): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} } } },
    targets: {
      "atticpc:claude": { description: "Claude Code; reviews" },
      "atticpc:codex": { description: "Codex; coding" },
      "atticpc:openclaw": { description: "Cheap assistant; drafting" },
    },
    rules: { dispatch_matrix: { atticpc: ["*"] } },
    router: {},
  });
}

/** Answers by keyword, so each test can steer the decision through its prompt. */
const classifier: Classifier = {
  name: "fake:kw",
  async classify(input) {
    const ids = input.options.map((o) => o.id);
    const probs: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 0]));
    if (input.task.includes("sure")) probs["atticpc:codex"] = 1;
    else if (input.task.includes("maybe")) Object.assign(probs, { "atticpc:claude": 0.5, "atticpc:openclaw": 0.4, "atticpc:codex": 0.1 });
    else probs.owner = 1;
    const choice = Object.entries(probs).sort((a, b) => b[1] - a[1])[0]![0];
    return { choice, probabilities: probs, confidence: probs[choice]!, latency_ms: 5, cost: 0.00001 };
  },
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "hub-cli-route-"));
  mkdirSync(join(dir, "dist"));
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({ db, config: testConfig(), configVersion: "v1", distDir: join(dir, "dist"), port: 0, classifier });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const { code } = createEnrollCode(db, "atticpc", ["search", "dispatch", "claim"], 10);
  const res = await fetch(`${baseUrl}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) });
  const { token } = (await res.json()) as { token: string };
  await fetch(`${baseUrl}/v1/heartbeat`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ agent_version: "t", os: "linux", hostname: "h" }),
  });
  const saved = process.env.HUB_CONFIG_DIR;
  process.env.HUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), "hub-cli-route-config-"));
  writeNodeFile({ server_url: baseUrl, node: "atticpc", token });
  return {
    db,
    restore: () => {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    },
  };
}

const ACCESS_LOG = /^(GET|POST)\s+\S+\s+\d+\s+\S+\s+\d+ms$/;

async function capture(fn: () => Promise<number>) {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWrite = process.stdout.write;
  console.log = (...a: unknown[]) => {
    const line = a.map(String).join(" ");
    if (!ACCESS_LOG.test(line)) out.push(line);
  };
  console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
  try {
    const code = await fn();
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origWrite;
  }
}

describe("hub d without --to", () => {
  test("confident: routes and queues the run, linked to the decision", async () => {
    const { db, restore } = await setup();
    try {
      const r = await capture(() => delegateRun(["be sure to fix the test", "--json"], { isStdinTTY: true }));
      expect(r.code).toBe(0);
      const run = JSON.parse(r.stdout) as RunDetail;
      expect(`${run.target_node}:${run.harness}`).toBe("atticpc:codex");
      expect(run.route_note).toMatch(/^routed by fake:kw at 100% \(decision d[a-z0-9]{6}\)$/);
      expect(db.query("SELECT outcome FROM route_decisions").get()).toEqual({ outcome: "auto" });

      const human = await capture(() => delegateRun(["sure thing"], { isStdinTTY: true }));
      expect(human.stderr).toContain("routed: fake:kw picked atticpc:codex at 100%");
      expect(human.stdout).toContain("→ atticpc:codex");
    } finally {
      restore();
    }
  });

  test("unsure, not at a terminal: exit 4 with the options and nothing queued", async () => {
    const { db, restore } = await setup();
    try {
      let r = await capture(() => delegateRun(["maybe draft it", "--json"], { isStdinTTY: true }));
      expect(r.code).toBe(EXIT_NEEDS_CHOICE);
      const { decision } = JSON.parse(r.stdout) as { decision: RouteDecision };
      expect(decision.action).toBe("ask");
      expect(decision.ranked.map((o) => o.target)).toEqual(["atticpc:claude", "atticpc:openclaw", "atticpc:codex"]);

      // Prompt piped in: no terminal to ask at.
      r = await capture(() => delegateRun(["-"], { isStdinTTY: false, readStdin: async () => "maybe draft it" }));
      expect(r.code).toBe(EXIT_NEEDS_CHOICE);
      expect(r.stdout).toContain("router: not sure enough (50%, runs on its own at 60%); choose one");
      expect(r.stdout).toContain("  1) atticpc:claude       50%\n  2) atticpc:openclaw     40%\nchoose:");
      expect(r.stdout).not.toContain("atticpc:codex ");
      expect(r.stdout).toMatch(/choose: hub d --to <target> --decision d[a-z0-9]{6}/);
      expect((db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(0);

      // An agent then chooses, linking the decision.
      const id = /--decision (d[a-z0-9]{6})/.exec(r.stdout)![1]!;
      r = await capture(() => delegateRun(["--to", "atticpc:openclaw", "--decision", id, "--json", "maybe draft it"], { isStdinTTY: true }));
      expect(r.code).toBe(0);
      expect((JSON.parse(r.stdout) as RunDetail).route_note).toContain("chosen by hand; fake:kw picked atticpc:claude at 50%");
    } finally {
      restore();
    }
  });

  test("--tag: checked before routing, and kept with the decision even when no run comes of it", async () => {
    const { db, restore } = await setup();
    try {
      const bad = await capture(() => delegateRun(["--tag", "Not Ok", "maybe draft it"], { isStdinTTY: true }));
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain("--tag takes up to 5 lowercase words");
      expect((db.query("SELECT COUNT(*) AS n FROM route_decisions").get() as { n: number }).n).toBe(0);

      const r = await capture(() => delegateRun(["--tag", "test,smoke", "maybe draft it", "--json"], { isStdinTTY: true }));
      expect(r.code).toBe(EXIT_NEEDS_CHOICE);
      expect(db.query("SELECT tags, run_id FROM route_decisions").get()).toEqual({ tags: "test,smoke", run_id: null });
    } finally {
      restore();
    }
  });

  test("unsure at a terminal: pick by number, type a target, or decline", async () => {
    const { restore } = await setup();
    try {
      const answers = (...xs: string[]) => {
        const asked: string[] = [];
        return { asked, readLine: async (q: string) => (asked.push(q), xs.shift() ?? null) };
      };
      let a = answers("2");
      let r = await capture(() => delegateRun(["maybe draft it"], { isStdinTTY: true, readLine: a.readLine }));
      expect(r.code).toBe(0);
      expect(a.asked[0]).toBe("run on [1/2], another target (node:harness), or n to cancel: ");
      expect(r.stdout).toContain("→ atticpc:openclaw");

      a = answers("7", "atticpc:codex");
      r = await capture(() => delegateRun(["maybe draft it"], { isStdinTTY: true, readLine: a.readLine }));
      expect(r.stdout).toContain(`"7" isn't one of the choices`);
      expect(r.stdout).toContain("→ atticpc:codex");

      a = answers("n");
      r = await capture(() => delegateRun(["this is a live deploy"], { isStdinTTY: true, readLine: a.readLine }));
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("router: this looks like something for the owner (100%");
      expect(r.stderr).toContain("not started");
    } finally {
      restore();
    }
  });

  test("--model and --decision need --to", async () => {
    expect((await capture(() => delegateRun(["--model", "haiku", "x"], { isStdinTTY: true }))).code).toBe(2);
    expect((await capture(() => delegateRun(["--decision", "dabcdef", "x"], { isStdinTTY: true }))).code).toBe(2);
    // Before anything is routed: a base of nothing.
    expect((await capture(() => delegateRun(["--base", "pr:12", "x"], { isStdinTTY: true }))).stderr).toContain("--base needs --repo");
  });
});

test("hub route: a dry run that explains and queues nothing", async () => {
  const { db, restore } = await setup();
  try {
    const r = await capture(() => routeRun(["maybe", "draft", "it"]));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("would ask");
    expect(r.stdout).toContain("router: not sure enough");
    expect(r.stdout).toContain("  3) atticpc:codex        10%\n");
    expect(r.stdout).toContain("needs the owner   0%");
    expect(r.stdout).toMatch(/fake:kw · confidence 50% \(runs on its own at 60%\) · 5 ms · \$0\.000010 · decision d[a-z0-9]{6}/);
    expect(db.query("SELECT mode FROM route_decisions").get()).toEqual({ mode: "explain" });
    expect((db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(0);
    const j = await capture(() => routeRun(["be sure", "--json"]));
    expect((JSON.parse(j.stdout) as RouteDecision).action).toBe("run");
    expect((await capture(() => routeRun([]))).code).toBe(2);
  } finally {
    restore();
  }
});
