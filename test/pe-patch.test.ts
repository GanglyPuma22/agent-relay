import { describe, expect, test } from "bun:test";
import {
  IMAGE_SUBSYSTEM_WINDOWS_CUI,
  IMAGE_SUBSYSTEM_WINDOWS_GUI,
  patchPeSubsystem,
} from "../scripts/pe-patch.ts";

/** Builds the smallest buffer that satisfies patchPeSubsystem's layout assumptions. */
function makeSyntheticPe(subsystem: number): Buffer {
  const eLfanew = 0x80;
  const subsystemOffset = eLfanew + 4 + 20 + 68;
  const buf = Buffer.alloc(subsystemOffset + 2);
  buf.writeUInt32LE(eLfanew, 0x3c);
  buf.write("PE\0\0", eLfanew, "ascii");
  buf.writeUInt16LE(subsystem, subsystemOffset);
  return buf;
}

describe("patchPeSubsystem", () => {
  test("flips CUI (3) to GUI (2) on a synthetic buffer", () => {
    const buf = makeSyntheticPe(IMAGE_SUBSYSTEM_WINDOWS_CUI);
    const eLfanew = buf.readUInt32LE(0x3c);
    const subsystemOffset = eLfanew + 4 + 20 + 68;

    patchPeSubsystem(buf, IMAGE_SUBSYSTEM_WINDOWS_GUI);
    expect(buf.readUInt16LE(subsystemOffset)).toBe(IMAGE_SUBSYSTEM_WINDOWS_GUI);
  });

  test("returns the same buffer instance", () => {
    const buf = makeSyntheticPe(IMAGE_SUBSYSTEM_WINDOWS_CUI);
    expect(patchPeSubsystem(buf, IMAGE_SUBSYSTEM_WINDOWS_GUI)).toBe(buf);
  });

  test("leaves bytes outside the Subsystem field untouched", () => {
    const buf = makeSyntheticPe(IMAGE_SUBSYSTEM_WINDOWS_CUI);
    const before = Buffer.from(buf);
    patchPeSubsystem(buf, IMAGE_SUBSYSTEM_WINDOWS_GUI);
    const eLfanew = buf.readUInt32LE(0x3c);
    const subsystemOffset = eLfanew + 4 + 20 + 68;
    // zero out the 2 patched bytes in both copies, then compare the rest
    before.writeUInt16LE(0, subsystemOffset);
    const after = Buffer.from(buf);
    after.writeUInt16LE(0, subsystemOffset);
    expect(after.equals(before)).toBe(true);
  });

  test("rejects a buffer that's too small", () => {
    expect(() => patchPeSubsystem(Buffer.alloc(10), IMAGE_SUBSYSTEM_WINDOWS_GUI)).toThrow();
  });

  test("rejects a buffer without a PE signature at e_lfanew", () => {
    const buf = makeSyntheticPe(IMAGE_SUBSYSTEM_WINDOWS_CUI);
    const eLfanew = buf.readUInt32LE(0x3c);
    buf.write("XXXX", eLfanew, "ascii");
    expect(() => patchPeSubsystem(buf, IMAGE_SUBSYSTEM_WINDOWS_GUI)).toThrow(/not a PE file/);
  });
});
