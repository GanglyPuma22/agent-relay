import { describe, expect, test } from "bun:test";
import { main, researchRefusal } from "../src/main.ts";

describe("main() dispatch", () => {
  test("no verb prints help and exits 2", async () => {
    expect(await main([])).toBe(2);
  });

  test("help/--help/-h exit 0", async () => {
    expect(await main(["help"])).toBe(0);
    expect(await main(["--help"])).toBe(0);
    expect(await main(["-h"])).toBe(0);
  });

  test("unknown verb exits 2", async () => {
    expect(await main(["bogus"])).toBe(2);
  });

  test("version exits 0", async () => {
    expect(await main(["version"])).toBe(0);
  });

  test("config check with no 'check' subcommand is a usage error", async () => {
    expect(await main(["config"])).toBe(2);
  });

  test("admin with no subcommand is a usage error", async () => {
    expect(await main(["admin"])).toBe(2);
  });

  test("search --help exits 0 without a network call", async () => {
    expect(await main(["search", "--help"])).toBe(0);
  });

  test("show --help exits 0 without a network call", async () => {
    expect(await main(["show", "--help"])).toBe(0);
  });
});

test("in a research run the hub CLI does only search, show (no --raw/--out) and ask", () => {
  const env = { HUB_RUN_PROFILE: "research" };
  for (const [verb, ...rest] of [["search", "x", "--json"], ["show", "s@3", "--context", "2"], ["ask", "q"], ["--version"], ["show", "s", "--", "--raw"]]) {
    expect(researchRefusal(verb!, rest, env)).toBeUndefined();
  }
  for (const [verb, ...rest] of [["d", "--to", "a:claude", "x"], ["runs", "list"], ["admin", "nodes"], ["note", "x"], ["quota", "set", "p"], ["enroll"], ["update"], ["_supervise"],
    ["show", "s", "--raw"], ["show", "s", "--out=/tmp/x"], ["show", "s@1", "--json", "--out", "/tmp/x"]]) {
    expect(researchRefusal(verb!, rest, env)).toBeString();
  }
  expect(researchRefusal("d", [], {})).toBeUndefined(); // every other run, and outside runs: unchanged
});
