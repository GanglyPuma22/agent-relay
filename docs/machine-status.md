# Fleet status

Open `/status` on the private Hub origin. **Machines** groups environments by physical host. **Activity** lists Hub dispatches, session signals and detected OS processes separately. The page cannot start jobs. It does not infer which machine should take the next one.

## Configuration

Merge these fields into the existing server configuration. Use the same physical host label for Windows and its WSL environments. Without a label each node has its own group.

```yaml
auth:
  # Optional. Enrolled nodes allowed to read machine status, including via MCP.
  status_read_nodes: [laptop]
  # Optional. Put only the SHA-256 hex digest of a random reader key here.
  # status_view_key_sha256: ...
nodes:
  laptop:
    physical_host: Laptop
  gpu-lab:
    physical_host: Laptop
```

Normal enrollment and node configuration still apply. For the browser, issue a high-entropy read-only status key through a secure channel. It authorizes status reads from devices with network access to the server. Keep Hub behind the private HTTPS endpoint. The key stays in page memory until reload. Do not paste a node credential into the browser. Changing the configured digest and restarting the server invalidates old keys. Existing readers stop receiving data when the server stops. Keep the allowed reader list narrow. Status reveals node names, machine load, process labels, service times and limited run metadata. Never rely on this personal view for team isolation.

Each agent with ingest permission can post only for its own authenticated identity and OS. Body size is limited to 32 KiB. Successful frequent requests omit per-sample access-log lines. JSON and event-stream reads share the same projection. Revoking a node ends its reader stream. A viewer key cannot enroll, post or dispatch. The optional desktop helper `hub status-mcp` uses the local enrolled node, which must be on the reader list. Its tool is `machine_status`.

## Observe without installing

- On Windows run `powershell.exe -NoProfile -File scripts/machine-status/sampler.ps1 -LocalOnly`.
- On Linux run `python3 scripts/machine-status/sampler.py --local-only`.

Both diagnostics print a single sample locally without reading enrollment credentials or uploading. Process labels may include model or branch names. Do not paste raw output into shared reports. `-Once` and `--once` send a real sample.

## Read the display

- Heartbeat is the enrolled agent's last check-in. Missing telemetry means there is no usable reading from this enrollment in server memory. A fresh reading can coexist with an offline agent. The compatibility field `online` requires both a fresh reading and a live heartbeat.
- Hardware readings expire five seconds after receipt. A stream gap hides all live figures. Restarting the server retains configured and enrolled identities but clears observations and the last ingest outcome.
- The disk column shows the volume with the lowest free percentage. Bars represent use. Warnings flag less than 8% free. This advisory is independent of the ingestion reserve in GiB. The footer reports the last validated batch's storage outcome. Its age matters.
- Process counts are heuristic root process counts. Some helpers, GUI sessions and short-lived workers may be missed or misclassified. No GPU utilization is collected. A single process may host many sessions.
- **Hub jobs** counts Hub's own active jobs on that machine, queued ones included. **Other active** and **Waiting** count sessions that Hub did not start: working, and waiting for an answer. "Not sent" means that the machine's sampler sends no session states, so it is not a zero. A star means that only some environments sent them.
- Active work comes from leased Hub jobs. An approval wait is a subset of those jobs. Activity shows up to 50 recent active records per node, identified by harness and run ID. It excludes prompt text, task titles, approval contents, raw paths and session transcripts. A service answer timestamp describes past work, without implying current availability.

## Pilot and rollback

Keep the previous version and config. Start with a single Windows node and a single Linux node. Verify OS totals, CPU over the same time window, process roots, restart behavior, token rotation and idle cost. Check a stopped sampler, disconnected browser and a full 15-minute stream rollover through the private reverse proxy. Inspect both sides of a shared WSL host. Check receipt and timeout behavior on old agents before fleet rollout.

The installers create one persistent task per machine. Use only on an authorized destination. With a usable Python 3.9+ (`/usr/bin/python3` on Linux) they install `observe.py --publish`, which also sends session states. Otherwise they install the older sampler. Running one again replaces what it installed before, under the same task or service name, and warns about a sampler started another way. `observe.py` does not send the process labels that the older samplers send. Windows installs a per-user logon task via `scripts/machine-status/install-windows.ps1`. Linux uses `bash scripts/machine-status/install-linux.sh` and a user systemd service. A binary upgrade alone does not install or update those scripts. For rollback stop and disable the HubMachineStatus scheduled task or the hub-machine-status user service. Restore the prior server and config, invalidate the reader key and leave ingestion cursors intact.

## Checks

Run `bun test test/machine-status.test.ts test/ingest.test.ts test/agent-ingest.test.ts test/config.test.ts` and the normal type check. For browser checks use `node test/ui-browser/machine-status-check.mjs` with local Chrome or set `BROWSER_CHANNEL=msedge`. The browser fixture serves synthetic data on loopback only.

## Optional session signals

Run `python -I scripts/machine-status/observe.py` with Python 3.9+ on Windows or Linux for one local sample. Add `--stream` for a reading every three seconds. Use `--publish` only with an existing enrollment on an upgraded private HTTPS server. This mode sends readings to Hub. Run only one sampler for a node. The older OS-only samplers lack these fields. The installers above set this mode up.

Give Windows and its WSL guest the same `physical_host`. The physical row uses only Windows counters when Windows is listed. Guest RAM is shown separately. Linux virtual disk capacity can exceed available space on the Windows volume.

Claude requires a local status record and the live process that wrote it. The record's `procStart` is compared with the process's start time, so a reused process number does not count. Without a usable `procStart`, the process must be called `claude`, `claude-code`, `node` or a version number such as `2.1.356`, which is how native installs run. A record may also carry a coarse origin from a fixed list, or `other`.

Codex checks unfinished turns using two daily directories and up to 40 catalog entries. It reads up to 48 recent files and 4 MiB per tail. Reviewer threads are skipped, and a subagent's work counts as its parent's, once. The window is five minutes. A turn that is still open may be silent for up to an hour, for example during a slow tool call, if a Codex process has been running since before it went quiet. Crashes, other users and nonstandard home directories can still make these estimates wrong.

Both send at most the 48 newest sessions. Each signal holds only a short hash, a state, a timestamp and, for Claude, the origin. The hash is the first 8 hex digits of the SHA-256 of the session or thread id.

## Hub's own sessions

Hub hashes the session ids of its started jobs on that node the same way and marks the matching signals with `hub: true`. Each machine in `GET /v1/machine-status` has a `sessions` object, or null when its sampler sends no session states:

- `hub`: started Hub jobs whose session was found.
- `hub_unmatched`: started Hub jobs without one. The job is just starting, or its harness has no session signals. Until a job reports its session id, that session can briefly also count as another one.
- `other_working`, `waiting`, `idle`, `unknown`: sessions that are not Hub's. Each is counted once.

Add `other_working` to the number of Hub jobs for a machine's active work. Do not add the raw provider signals, because they include Hub's own sessions. If only one provider sends states, the counts cover only that one.

Run `python -I test/observe_test.py` for lifecycle fixtures including frozen Windows timestamps.
