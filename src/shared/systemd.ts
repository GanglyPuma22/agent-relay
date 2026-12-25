/** Options for rendering a minimal systemd user-unit file. */
export interface SystemdUnitOptions {
  description: string;
  execStart: string;
  restart?: "on-failure" | "always" | "no";
  restartSec?: number;
  /** Exit codes that should NOT trigger a restart, e.g. 77 for "token revoked". */
  restartPreventExitStatus?: number;
}

/** Renders a `[Unit]`/`[Service]`/`[Install]` systemd user-unit file. */
export function renderSystemdUnit(opts: SystemdUnitOptions): string {
  const lines = [
    "[Unit]",
    `Description=${opts.description}`,
    "",
    "[Service]",
    `ExecStart=${opts.execStart}`,
    `Restart=${opts.restart ?? "on-failure"}`,
    `RestartSec=${opts.restartSec ?? 10}`,
  ];
  if (opts.restartPreventExitStatus !== undefined) {
    lines.push(`RestartPreventExitStatus=${opts.restartPreventExitStatus}`);
  }
  lines.push("", "[Install]", "WantedBy=default.target", "");
  return lines.join("\n");
}
