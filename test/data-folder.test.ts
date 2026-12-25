import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateDataDir } from "../src/shared/paths.ts";

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

describe.skipIf(process.platform === "win32")("hub's data folder is closed to the machine's other users", () => {
  test("a new one, and one an older build made", () => {
    const base = mkdtempSync(join(tmpdir(), "hub-data-folder-"));
    privateDataDir(join(base, "new", "hub"));
    expect(mode(join(base, "new", "hub"))).toBe("700");
    const old = join(base, "old");
    mkdirSync(old);
    chmodSync(old, 0o775);
    writeFileSync(join(old, "hub.sqlite"), "kept");
    privateDataDir(old);
    expect(mode(old)).toBe("700");
    expect(statSync(join(old, "hub.sqlite")).size).toBe(4);
  });

  test("the server and the agent close theirs as they start", async () => {
    const base = mkdtempSync(join(tmpdir(), "hub-data-folder-"));
    const config = join(base, "config");
    mkdirSync(config);
    writeFileSync(join(config, "hub.yaml"), "version: 1\nservices: { hub: { url: 'http://127.0.0.1:1', listen: '127.0.0.1:0' } }\nauth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 }\nnodes: { box: { os: linux, harnesses: {} } }\n");
    writeFileSync(join(config, "node.json"), JSON.stringify({ node: "box", token: "t", server_url: "http://127.0.0.1:1" }));
    for (const role of ["server", "agent"]) {
      const data = join(base, role);
      mkdirSync(data);
      chmodSync(data, 0o755);
      const started = role === "server" ? "hub.sqlite" : "agent.lock";
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/bin.ts"), role], {
        env: { ...process.env, HOME: base, HUB_CONFIG_DIR: config, HUB_DATA_DIR: data, HUB_MANAGED_SKILLS: "off" },
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        for (let i = 0; i < 100 && !existsSync(join(data, started)); i++) await Bun.sleep(30);
        expect(existsSync(join(data, started))).toBe(true);
        expect(mode(data)).toBe("700");
      } finally {
        p.kill();
        await p.exited;
      }
    }
  });
});
