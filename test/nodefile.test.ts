import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeFilePath, readNodeFile, writeNodeFile } from "../src/shared/nodefile.ts";

function withTempConfigDir<T>(fn: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), "hub-nodefile-test-"));
  const prev = process.env.HUB_CONFIG_DIR;
  process.env.HUB_CONFIG_DIR = dir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.HUB_CONFIG_DIR;
    else process.env.HUB_CONFIG_DIR = prev;
  }
}

describe("nodefile", () => {
  test("writes and reads back node.json", () => {
    withTempConfigDir(() => {
      writeNodeFile({ server_url: "http://127.0.0.1:7440", node: "atticpc", token: "hub_abc" });
      const data = readNodeFile();
      expect(data).toEqual({
        server_url: "http://127.0.0.1:7440",
        node: "atticpc",
        token: "hub_abc",
      });
    });
  });

  test("readNodeFile returns undefined when missing", () => {
    withTempConfigDir(() => {
      expect(readNodeFile()).toBeUndefined();
    });
  });

  test("file is mode 0600 on linux", () => {
    withTempConfigDir(() => {
      writeNodeFile({ server_url: "http://x", node: "n", token: "t" });
      const mode = statSync(nodeFilePath()).mode & 0o777;
      expect(mode).toBe(0o600);
    });
  });

  test("refuses to overwrite without force", () => {
    withTempConfigDir(() => {
      writeNodeFile({ server_url: "http://x", node: "n", token: "t" });
      expect(() => writeNodeFile({ server_url: "http://y", node: "n2", token: "t2" })).toThrow();
      // still the original contents
      expect(readNodeFile()?.node).toBe("n");
    });
  });

  test("force overwrites", () => {
    withTempConfigDir(() => {
      writeNodeFile({ server_url: "http://x", node: "n", token: "t" });
      writeNodeFile(
        { server_url: "http://y", node: "n2", token: "t2" },
        { force: true },
      );
      expect(readNodeFile()?.node).toBe("n2");
    });
  });
});
