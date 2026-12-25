/**
 * Build-time version info. `HUB_VERSION` / `HUB_GIT_SHA` are injected at
 * compile time via `--define` in scripts/build.ts; running from source
 * (`bun src/main.ts`) falls back to "dev".
 */
export const VERSION: string = process.env.HUB_VERSION || "dev";
export const GIT_SHA: string = process.env.HUB_GIT_SHA || "dev";

/** What model providers see: OpenCode Go asks each client to name itself. */
export const USER_AGENT = `hub/${VERSION}`;

/** What `hub version` prints after "hub ", and what agents report in their heartbeat. */
export const BUILD = `${VERSION} (${GIT_SHA})`;
