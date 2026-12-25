import type { MachineLoad } from "./api.ts";

/** "1 of 3 slots busy, CPU 12%, 2 other sessions" */
export function describeLoad(l: MachineLoad): string {
  return [
    l.slots === null ? `${l.hub_jobs} Hub job${l.hub_jobs === 1 ? "" : "s"}` : `${l.hub_jobs} of ${l.slots} slots busy`,
    l.cpu === null ? "no current reading of the machine" : `CPU ${Math.round(l.cpu)}%`,
    l.other_sessions === null ? (l.cpu === null ? undefined : "other sessions unknown") : `${l.other_sessions} other active session${l.other_sessions === 1 ? "" : "s"}`,
  ].filter(Boolean).join(", ");
}
