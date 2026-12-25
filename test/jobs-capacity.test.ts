import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concurrentRunLimit, runJobLoop } from "../src/agent/jobs.ts";
import { Spool } from "../src/agent/exec/spool.ts";
import type { RunReporter } from "../src/agent/exec/supervisor.ts";

describe("runner capacity", () => {
  test("defaults to three and rejects malformed capacities", () => {
    const previous = process.env.HUB_MAX_CONCURRENT_RUNS;
    delete process.env.HUB_MAX_CONCURRENT_RUNS;
    try {
      expect(concurrentRunLimit()).toBe(3);
      expect(concurrentRunLimit("1")).toBe(1);
      expect(concurrentRunLimit("200")).toBe(200);
      for (const value of ["", "0", "-1", "1.5", "2oops", "NaN", "201"]) {
        expect(() => concurrentRunLimit(value)).toThrow("HUB_MAX_CONCURRENT_RUNS");
      }
    } finally {
      if (previous === undefined) delete process.env.HUB_MAX_CONCURRENT_RUNS;
      else process.env.HUB_MAX_CONCURRENT_RUNS = previous;
    }
  });

  test("full single-run lane serves fetches and resumes claiming after exit", async () => {
    const previous = process.env.HUB_MAX_CONCURRENT_RUNS;
    process.env.HUB_MAX_CONCURRENT_RUNS = "1";
    const dataDir = mkdtempSync(join(tmpdir(), "hub-capacity-"));
    writeFileSync(join(dataDir, "config-cache.json"), "{}");
    const spool = new Spool(dataDir, "rcap001");
    spool.writeAtomic("spec.json", "{}");
    const controller = new AbortController();
    const paths: string[] = [];
    const server = Bun.serve({ port: 0, fetch(req) {
      paths.push(new URL(req.url).search);
      if (paths.length === 1) {
        spool.writeAtomic("exit.json", JSON.stringify({ state: "succeeded", finished_at: 1 }));
      } else controller.abort();
      return Response.json({});
    }});
    try {
      await runJobLoop({
        dataDir, signal: controller.signal,
        serverUrl: `http://127.0.0.1:${server.port}`, token: "test",
        reporter: {} as RunReporter, log: () => {}, now: () => 0,
        launch: () => { throw new Error("full lane must not launch"); },
      });
      expect(paths).toHaveLength(2);
      expect(paths[0]).toContain("only=fetch");
      expect(paths[1]).not.toContain("only=fetch");
      // What this agent knows, so the hub hands it such runs (claimProblem).
      for (const p of paths) for (const knows of ["research=1", "base=1"]) expect(p).toContain(knows);
    } finally {
      controller.abort();
      server.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
      if (previous === undefined) delete process.env.HUB_MAX_CONCURRENT_RUNS;
      else process.env.HUB_MAX_CONCURRENT_RUNS = previous;
    }
  });
});
