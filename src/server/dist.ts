import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * sha256 of dist/SHA256SUMS: names the build agents can install. Null when
 * there is none. The manifest is only a few lines. Read it on each update
 * heartbeat because in-place builds can have identical inode, size and times.
 */
export function distDigest(distDir: string): string | null {
  const path = join(distDir, "SHA256SUMS");
  try {
    return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}
