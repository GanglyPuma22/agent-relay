import { readSync } from "node:fs";

/**
 * All of stdin, as text, read synchronously: in a Windows build a pending `Bun.stdin.text()`
 * doesn't keep the process alive, so hub exited 0 before the read finished and a piped prompt (or
 * a hook's event) was dropped without a word.
 *
 * One strategy from the first byte to the last: a pipe that has nothing yet (EAGAIN, a writer that
 * pauses between chunks) is waited on and read again, so what was already read is never thrown away.
 */
export async function readStdinText(read: typeof readSync = readSync): Promise<string> {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(64 * 1024);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let n: number;
    try {
      n = read(0, buf, 0, buf.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows reports a closed pipe as an error, not as a read of nothing.
      if (code === "EOF") break;
      if (code !== "EAGAIN") throw err;
      Atomics.wait(pause, 0, 0, 20);
      continue;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}
