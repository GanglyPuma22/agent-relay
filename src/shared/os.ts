import { platform } from "node:os";
import type { Os } from "./api.ts";

/** Maps node:os platform() to the Os union used in the API/config. */
export function currentOs(): Os {
  const p = platform();
  if (p === "win32") return "windows";
  if (p === "darwin") return "darwin";
  return "linux";
}
