/**
 * Patches the Subsystem field of a Windows PE executable's optional
 * header, e.g. to turn a console app into a "GUI" app with no visible
 * console window — used for hubw-windows-x64.exe, since neither
 * `bun build --windows-hide-console` nor the JS API's
 * `compile.windows.hideConsole` actually take effect when
 * cross-compiling from Linux (the CLI flag errors outright; the JS
 * API silently no-ops, verified empirically against bun 1.3.11).
 */

export const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2;
export const IMAGE_SUBSYSTEM_WINDOWS_CUI = 3;

/**
 * Mutates `buffer` in place, setting the PE Subsystem field, and
 * returns it. Layout: e_lfanew (uint32 LE at 0x3C) points at the
 * "PE\0\0" signature; the Subsystem field is a uint16 LE at
 * `e_lfanew + 4 (signature) + 20 (COFF header) + 68`.
 */
export function patchPeSubsystem(buffer: Buffer, subsystem: number): Buffer {
  if (buffer.length < 0x40) {
    throw new Error("buffer too small to contain a DOS header");
  }
  const eLfanew = buffer.readUInt32LE(0x3c);
  if (eLfanew + 4 > buffer.length) {
    throw new Error("e_lfanew points past the end of the buffer");
  }
  const signature = buffer.toString("ascii", eLfanew, eLfanew + 4);
  if (signature !== "PE\0\0") {
    throw new Error(
      `not a PE file: expected "PE\\0\\0" at offset 0x${eLfanew.toString(16)}, got ${JSON.stringify(signature)}`,
    );
  }
  const subsystemOffset = eLfanew + 4 + 20 + 68;
  if (subsystemOffset + 2 > buffer.length) {
    throw new Error("buffer too small to contain the Subsystem field");
  }
  buffer.writeUInt16LE(subsystem, subsystemOffset);
  return buffer;
}
