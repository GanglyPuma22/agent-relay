import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config/load.ts";
import { hubConfigSchema } from "../src/config/schema.ts";
import { VECTOR_MIN_SCORE } from "../src/server/hybrid.ts";

const EXAMPLE_PATH = join(import.meta.dir, "..", "hub.example.yaml");

function writeTemp(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-config-test-"));
  const path = join(dir, "hub.yaml");
  writeFileSync(path, contents);
  return path;
}

describe("config", () => {
  test("hub.example.yaml validates", () => {
    const { config, version } = loadConfig(EXAMPLE_PATH);
    expect(config.version).toBe(1);
    expect(config.nodes.atticpc?.os).toBe("linux");
    expect(config.nodes.laptop?.os).toBe("windows");
    expect(version).toMatch(/^[0-9a-f]{12}$/);
  });

  test("leaves ~ in a machine's own paths, which that machine expands with its own home folder", () => {
    const { config } = loadConfig(EXAMPLE_PATH);
    expect((config.nodes.atticpc?.harnesses.claude as { home: string }).home).toBe("~/.claude");
    expect(config.secrets!.env_files.every((f) => !f.startsWith("~"))).toBe(true);
  });

  test("unknown top-level key rejected with path", () => {
    const path = writeTemp(`
version: 1
services:
  hub:
    url: https://example.com
    listen: 127.0.0.1:7440
auth:
  enroll_code_ttl_minutes: 10
  online_after_seconds: 60
nodes: {}
bogus_key: true
`);
    expect(() => loadConfig(path)).toThrow(ConfigError);
    try {
      loadConfig(path);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const issues = (err as ConfigError).issues;
      expect(issues.some((i) => i.includes("bogus_key"))).toBe(true);
    }
  });

  test("bad node name rejected", () => {
    const path = writeTemp(`
version: 1
services:
  hub:
    url: https://example.com
    listen: 127.0.0.1:7440
auth:
  enroll_code_ttl_minutes: 10
  online_after_seconds: 60
nodes:
  Bad_Name:
    os: linux
    harnesses: {}
`);
    try {
      loadConfig(path);
      expect.unreachable();
    } catch (err) {
      const issues = (err as ConfigError).issues;
      expect(issues.some((i) => i.startsWith("nodes."))).toBe(true);
    }
  });

  test("bad os rejected with path", () => {
    const path = writeTemp(`
version: 1
services:
  hub:
    url: https://example.com
    listen: 127.0.0.1:7440
auth:
  enroll_code_ttl_minutes: 10
  online_after_seconds: 60
nodes:
  laptop:
    os: freebsd
    harnesses: {}
`);
    try {
      loadConfig(path);
      expect.unreachable();
    } catch (err) {
      const issues = (err as ConfigError).issues;
      expect(issues).toContain("nodes.laptop.os: expected linux|windows|darwin");
    }
  });

  test("embed.min_score is a number from 0 to 1; left out, only gemini has one", () => {
    const { config } = loadConfig(EXAMPLE_PATH);
    expect(config.embed?.min_score).toBe(0.62);
    const gemini = { provider: "gemini" };
    const other = { provider: "openai-compatible", base_url: "https://gateway.example/v1", model: "m", dims: 3, key_env: "K" };
    const parse = (embed: object) => hubConfigSchema.safeParse({ ...config, embed });
    expect(parse(gemini).data?.embed?.min_score).toBe(VECTOR_MIN_SCORE);
    expect(parse(other).data?.embed).not.toHaveProperty("min_score");
    for (const embed of [gemini, other]) {
      for (const min_score of [0, 0.4, 1]) expect(parse({ ...embed, min_score }).data?.embed?.min_score).toBe(min_score);
      for (const min_score of [-0.1, 1.1, "0.5", "", null, true, NaN]) expect([min_score, parse({ ...embed, min_score }).success]).toEqual([min_score, false]);
    }
  });

  test("version is stable for identical bytes", () => {
    const a = loadConfig(EXAMPLE_PATH).version;
    const b = loadConfig(EXAMPLE_PATH).version;
    expect(a).toBe(b);
  });
});
