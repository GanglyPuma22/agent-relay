import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as agentCliRun } from "../src/cli/agent.ts";

const CLAUDE_FIXTURE_HOME = join(import.meta.dir, "fixtures", "claude-2.1.x");

function writeHubYaml(dir: string, opts: { twoNodes?: boolean } = {}): string {
  const path = join(dir, "hub.yaml");
  const nodesYaml = opts.twoNodes
    ? `nodes:\n  atticpc:\n    os: linux\n    harnesses:\n      claude: { home: "${CLAUDE_FIXTURE_HOME}" }\n  laptop:\n    os: windows\n    harnesses: {}\n`
    : `nodes:\n  atticpc:\n    os: linux\n    harnesses:\n      claude: { home: "${CLAUDE_FIXTURE_HOME}" }\n`;
  writeFileSync(
    path,
    `version: 1
services:
  hub:
    url: http://127.0.0.1:7440
    listen: 127.0.0.1:7440
auth:
  enroll_code_ttl_minutes: 10
  online_after_seconds: 60
${nodesYaml}`,
  );
  return path;
}

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; output: string }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const code = await fn();
    return { code, output: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

describe("hub agent scan", () => {
  test("prints structural stats and never prints fixture content", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "hub-scan-cli-"));
    writeHubYaml(configDir);
    const saved = process.env.HUB_CONFIG_DIR;
    process.env.HUB_CONFIG_DIR = configDir;
    try {
      const { code, output } = await captureStdout(() =>
        agentCliRun(["scan", "--node", "atticpc", "--json"]),
      );
      expect(code).toBe(0);

      // Sentinel strings that only exist inside the fixture's message text
      // (a tool_result body and a delegation prompt) must never appear.
      expect(output).not.toContain("STARTMARK");
      expect(output).not.toContain("Investigate flaky test");
      expect(output).not.toContain("widget loader");

      const parsed = JSON.parse(output);
      expect(Array.isArray(parsed)).toBe(true);
      const claudeStats = parsed.find((s: { harness: string }) => s.harness === "claude");
      expect(claudeStats).toBeDefined();
      expect(claudeStats.units).toBeGreaterThan(0);
      expect(claudeStats.eventsByRole.user).toBeGreaterThan(0);
      expect(claudeStats.eventsByRole.assistant).toBeGreaterThan(0);
      expect(claudeStats.eventsByRole.tool_call).toBeGreaterThan(0);
      expect(claudeStats.eventsByRole.tool_result).toBeGreaterThan(0);
      expect(claudeStats.degradedUnits.length).toBe(1); // the fixture's degraded session
      expect(claudeStats.normalizedBytes).toBeGreaterThan(0);
    } finally {
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });

  test("ambiguous node without --node exits 2 with a helpful message", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "hub-scan-cli-"));
    writeHubYaml(configDir, { twoNodes: true });
    const saved = process.env.HUB_CONFIG_DIR;
    process.env.HUB_CONFIG_DIR = configDir;
    try {
      const originalError = console.error;
      const errors: string[] = [];
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
      try {
        const code = await agentCliRun(["scan", "--json"]);
        expect(code).toBe(2);
        expect(errors.join(" ")).toContain("--node");
      } finally {
        console.error = originalError;
      }
    } finally {
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });

  test("with no hub.yaml (an enrolled laptop), falls back to the agent's config-cache.json", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "hub-scan-cli-cfg-"));
    const dataDir = mkdtempSync(join(tmpdir(), "hub-scan-cli-data-"));
    writeFileSync(
      join(dataDir, "config-cache.json"),
      JSON.stringify({
        config_version: "x",
        services: null,
        node: { os: "windows", harnesses: { claude: { home: CLAUDE_FIXTURE_HOME } } },
        ingest: null,
        redact: null,
      }),
    );
    const saved = { c: process.env.HUB_CONFIG_DIR, d: process.env.HUB_DATA_DIR };
    process.env.HUB_CONFIG_DIR = configDir;
    process.env.HUB_DATA_DIR = dataDir;
    try {
      const { code, output } = await captureStdout(() => agentCliRun(["scan", "--json"]));
      expect(code).toBe(0);
      const claudeStats = JSON.parse(output).find((s: { harness: string }) => s.harness === "claude");
      expect(claudeStats.units).toBeGreaterThan(0);
    } finally {
      for (const [k, v] of [["HUB_CONFIG_DIR", saved.c], ["HUB_DATA_DIR", saved.d]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
