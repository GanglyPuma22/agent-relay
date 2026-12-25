# Running it for real

[docs/setup.md](../docs/setup.md) gets a server and a first machine going. This page has what comes after:
Windows, updates, Antigravity, small machines and the weekly model check. The examples call the server's
machine `my-server` and the other one `laptop`; use your own names, as in `hub.yaml`.

## A Windows machine

Put both programs in a folder that stays: the logon task points at `hubw.exe` next to `hub.exe`. Fetch them
from the running server, in PowerShell:

```powershell
$server = "https://my-server.example.ts.net"
$dir = "$env:LOCALAPPDATA\Programs\hub"; New-Item -ItemType Directory -Force $dir | Out-Null; Set-Location $dir
curl.exe -fo hub.exe $server/v1/dist/hub-windows-x64.exe
curl.exe -fo hubw.exe $server/v1/dist/hubw-windows-x64.exe
[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ";$dir", 'User')
```

`/v1/dist` needs no token, so whoever can reach the server can download the program. Then run
`hub admin enroll laptop` on the server, and with the code it prints:

```powershell
.\hub.exe enroll --code <the code> --server $server
.\hub.exe agent scan            # what would be sent
.\hub.exe agent install --now   # a hidden task that starts at log on
.\hub.exe status
```

## Updating

On the server, build and swap the files by renaming, so a running program isn't overwritten:

```sh
bun run build
cp dist/hub-linux-x64 ~/.local/bin/hub.new && mv ~/.local/bin/hub.new ~/.local/bin/hub
for f in hub-linux-arm64 hub-linux-x64 hub-windows-x64.exe hubw-windows-x64.exe SHA256SUMS; do
  cp dist/$f ~/.local/share/hub/dist/$f.new && mv ~/.local/share/hub/dist/$f.new ~/.local/share/hub/dist/$f
done
systemctl --user restart hub-server hub-agent
```

`SHA256SUMS` goes last, as above: other machines look at it. Each of them updates with `hub update`, or by
itself when its node has `auto_update: true`. Back up `~/.local/share/hub/hub.sqlite` first (stop the server, or
use SQLite's `.backup`): a new build may change the database, and an older one may not read it afterwards.

`hub status` should show every machine as `online` within a minute.

## Antigravity on a Windows runner

`laptop:antigravity` uses Google's official **Antigravity CLI (`agy`)**, not the
Antigravity IDE launcher or Gemini CLI. Install the CLI from
https://antigravity.google/docs/install?tab=cli and authenticate once as the user
who runs the hub agent. An existing Antigravity desktop sign-in can be reused via
the Windows keyring. Verify `agy models` and a headless prompt before enrollment.
The adapter was exercised on Windows with agy **1.4.6**. Other operating systems
currently fail preflight rather than assuming the same credential/permission behavior.

Add these entries to the server's `hub.yaml` (merge them; do not replace the node):

```yaml
nodes:
  laptop:
    os: windows
    harnesses:
      antigravity:
        bin: '%LOCALAPPDATA%/agy/bin/agy.exe'
targets:
  laptop:antigravity:
    default_model: gemini-4-neon # an id from this account's `agy models`; hub also takes neon, carbon, hydrogen
    default_effort: high
    max_profile: edit
    timeout_minutes: 60
    pool: antigravity
    note: 'File permissions only; explicitly granted commands run with user rights.'
```

Model ids are agy's: `gemini-4-neon`, `gemini-4-carbon`, `claude-opus-5-5` take `--effort` (neon/hydrogen low..xhigh,
carbon and the Claude ones low..high; none take `max`); ids that end in an effort (`gemini-4-neon-high`) and
`gemini-pro-orchestrator*` take none. Hub resolves `--model neon` to `gemini-4-neon` and lowers or drops an
unsupported effort, saying so in the run's model note (agy itself reports an unknown id as "--effort is not
supported").

Keep the node's existing path roots and dispatch matrix. Add `laptop:antigravity`
to any requester whose matrix does not already include `laptop:*` or `*`.
Without a description, the target is explicit-only and is not selected by routing.
The standard Windows install location is also detected without `bin`; the laptop
agent need not restart just to refresh PATH after CLI installation.

```powershell
hub d --to laptop:antigravity --profile read --path C:/code/project --check --tag test --wait
hub d --to laptop:antigravity --profile read --path C:/code/project --tag test --wait "Explain the main entry point."
hub d --to laptop:antigravity --profile edit --path C:/code/project --allow-command "npm test" --check --tag test --wait
hub d --to laptop:antigravity --profile edit --path C:/code/project --allow-command "npm test" --tag test --wait "Fix the bug and run npm test."
hub runs reply <run-id> --wait "Continue with the next change."
```

Each thread gets a private home under its first run's spool directory. Settings
and the `hub-run` agent definition are regenerated for every turn; the child's
HOME/USERPROFILE point there, while Windows keyring locations remain unchanged.
No credentials are copied and the interactive user's settings are not rewritten.
Keep that directory for replies, which resume the exact conversation ID.

The read profile exposes file-reading/search tools and denies writes and commands.
The edit profile adds file-editing tools. Commands require **exact** grants:
`--allow-command "npm test"` permits that command, not arbitrary npm commands,
arguments, shell chains, or wildcards. Simple unquoted arguments are supported;
git, gh, shell wrappers and privilege-elevation commands are not. A granted test
or script runs with user rights and network access and can modify files outside
the workspace: preflight therefore reports `policy_only`, never OS containment.
The isolated home can also affect tools that normally read user-level config.

Browser, MCP, subagent, scheduling and other tools are absent from the generated
agent. Protected files and read-only reference paths get deny rules. Workspace
hooks, MCP configuration, plugins and custom agents are rejected, including after
a worktree is created, to avoid startup execution outside the run policy.
`--auto`, `--ask`, `--publish`, `--allow-host` and `--no-sandbox` are explicitly
unsupported. There is no approval relay or publishing support in this first adapter.

Run output, refusals, usage and conversation IDs are kept; replies work. What Antigravity saves is
searchable where it writes a transcript file: see [what is read](../docs/transcript-ingestion.md).
Its usage windows aren't read, but a reported rate limit still moves work to a fallback.

For a live integration check on Windows, run `bun scripts/smoke-antigravity.ts`.
It uses the existing login and consumes model usage. It starts a temporary loopback
hub, enrolls an isolated test node, dispatches a file task, and checks a reply's
conversation continuity. It leaves receipts in the printed temporary directory.
The ordinary `bun test test/antigravity.test.ts` uses no model or credentials.

Protocol references: [headless CLI](https://antigravity.google/docs/cli/headless/),
[permissions](https://antigravity.google/docs/permissions),
[settings](https://antigravity.google/docs/settings), and
[custom agents](https://antigravity.google/docs/subagents/).

## Small Linux machines

Use the ARM64 build on a 64-bit system such as a Raspberry Pi. The agent runs up to three jobs at a time. For
one at a time, add a drop-in, then `systemctl --user daemon-reload` and restart `hub-agent`:

```ini
# ~/.config/systemd/user/hub-agent.service.d/capacity.conf
[Service]
Environment=HUB_MAX_CONCURRENT_RUNS=1
```

Other jobs wait in line, and sessions are still sent meanwhile. The limit covers jobs from here only, not
agents you start yourself. To keep the services running after you log out, on any Linux machine:
`loginctl enable-linger`.

## Weekly model check

The hub server does this itself, with nothing to install: every Monday from 08:30 (its machine's
time), before the 09:00 review, and after a restart that changed a model in hub.yaml. It is
`hub models check`: it reads the providers' model lists and calls no model. The result
(`~/.local/share/hub/models/check-latest.json`) shows up in `hub report` and in the review's bundle.

It never changes hub.yaml. The owner gets a Telegram note once for each newer model, with the line to
change, and every week while a configured model is no longer offered. It compares versions within a
family (`deepseek-v{v}-flash`), and dated builds of one version by when the provider listed them, so it can't
tell you about a model with a new name. Family words (`opus`, `sol`) are the newest that the Claude Code or Codex
installed on each machine knows: keeping those updated is what keeps them current, and this check doesn't look at it.
