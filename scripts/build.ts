#!/usr/bin/env bun
/**
 * Builds the 4 distributable binaries into dist/:
 *   hub-linux-x64, hub-linux-arm64, hub-windows-x64.exe, hubw-windows-x64.exe
 * plus dist/SHA256SUMS.
 *
 * hubw-windows-x64.exe is meant to run with no visible console window.
 * Neither `bun build --windows-hide-console` (errors outright) nor the
 * JS API's `compile.windows.hideConsole` (silently no-ops — verified
 * by inspecting the resulting PE's Subsystem field) actually works
 * when cross-compiling for Windows from Linux, so instead we copy the
 * console build and patch its PE Subsystem field directly.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_SUBSYSTEM_WINDOWS_GUI, patchPeSubsystem } from "./pe-patch.ts";

/**
 * The binaries embed the runtime of the bun that builds them. 1.3.11's
 * leaked about 20 GB of commit a day in the agent on Windows, through
 * Bun.Glob.scanSync and at least one other path, and idled at about 3x the
 * memory of 1.4's. 1.4.2 measured flat.
 */
const MIN_BUN = "1.4.2";
if (Bun.semver.order(Bun.version, MIN_BUN) < 0) {
  console.error(`hub must be built with bun ${MIN_BUN} or newer (this is ${Bun.version}). Any copy will do: \`/path/to/bun scripts/build.ts\`.`);
  process.exit(1);
}

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");

function readVersion(): string {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
  return pkg.version;
}

function gitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT })
      .toString()
      .trim();
  } catch {
    return "dev";
  }
}

interface Target {
  target: "bun-linux-x64" | "bun-linux-arm64" | "bun-windows-x64";
  outfile: string;
}

const TARGETS: Target[] = [
  { target: "bun-linux-x64", outfile: join(DIST, "hub-linux-x64") },
  { target: "bun-linux-arm64", outfile: join(DIST, "hub-linux-arm64") },
  { target: "bun-windows-x64", outfile: join(DIST, "hub-windows-x64.exe") },
];

async function buildTarget(t: Target, define: Record<string, string>): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(ROOT, "src/bin.ts"), join(ROOT, "src/server/query-log-worker.ts")],
    minify: true,
    define,
    compile: { target: t.target, outfile: t.outfile },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error(`build failed for ${t.target}`);
  }
}

/** Copies the console windows exe and flips its PE Subsystem to WINDOWS_GUI. */
function makeHiddenConsoleVariant(consoleExePath: string, outPath: string): void {
  copyFileSync(consoleExePath, outPath);
  const buf = readFileSync(outPath);
  patchPeSubsystem(buf, IMAGE_SUBSYSTEM_WINDOWS_GUI);
  writeFileSync(outPath, buf);

  // Assert the patch actually took, against the real built exe (not just the synthetic test buffer).
  const eLfanew = buf.readUInt32LE(0x3c);
  const subsystemOffset = eLfanew + 4 + 20 + 68;
  const subsystem = buf.readUInt16LE(subsystemOffset);
  if (subsystem !== IMAGE_SUBSYSTEM_WINDOWS_GUI) {
    throw new Error(`PE patch verification failed: subsystem is ${subsystem}, expected ${IMAGE_SUBSYSTEM_WINDOWS_GUI}`);
  }
}

function writeShaSums(): void {
  const files = readdirSync(DIST).filter((f) => f !== "SHA256SUMS").sort();
  const lines = files.map((f) => {
    const bytes = readFileSync(join(DIST, f));
    const hash = createHash("sha256").update(bytes).digest("hex");
    return `${hash}  ${f}`;
  });
  writeFileSync(join(DIST, "SHA256SUMS"), lines.join("\n") + "\n");
}

function printSizes(): void {
  for (const name of readdirSync(DIST).sort()) {
    const { size } = statSync(join(DIST, name));
    console.log(`  ${name}\t${(size / (1024 * 1024)).toFixed(1)} MB`);
  }
}

async function main(): Promise<void> {
  const version = readVersion();
  const sha = gitSha();
  const define = {
    "process.env.HUB_COMPILED": JSON.stringify("1"),
    "process.env.HUB_VERSION": JSON.stringify(version),
    "process.env.HUB_GIT_SHA": JSON.stringify(sha),
  };

  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  console.log(`building hub ${version} (${sha})`);
  for (const t of TARGETS) {
    console.log(`  -> ${t.target}`);
    await buildTarget(t, define);
  }

  console.log("  -> hubw-windows-x64.exe (PE subsystem patch, see comment above)");
  makeHiddenConsoleVariant(
    join(DIST, "hub-windows-x64.exe"),
    join(DIST, "hubw-windows-x64.exe"),
  );

  writeShaSums();

  console.log("artifacts:");
  printSizes();
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
