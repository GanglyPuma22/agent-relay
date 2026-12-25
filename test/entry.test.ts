import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// `import.meta.main` is false inside Windows binaries cross-compiled from Linux,
// so a guarded entry point makes hub.exe exit 0 without doing anything.
test("no source file relies on import.meta.main", () => {
  const root = join(import.meta.dir, "..", "src");
  const offenders = (readdirSync(root, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts"))
    .filter((f) =>
      readFileSync(join(root, f), "utf8")
        .split("\n")
        .some((line) => !/^\s*(\*|\/\/|\/\*)/.test(line) && line.includes("import.meta" + ".main")),
    );
  expect(offenders).toEqual([]);
});

test("the build compiles src/bin.ts", () => {
  const build = readFileSync(join(import.meta.dir, "..", "scripts", "build.ts"), "utf8");
  expect(build).toContain('"src/bin.ts"');
});
