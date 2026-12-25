# Transcript ingestion coverage

Every enrolled agent ingests its configured sources independently of dispatch. Enrolling a new machine does not itself discover every installed provider: configure each harness home (or OpenClaw database), leave it enabled in `ingest.enabled_harnesses`, and keep the agent running. Search uses SQLite FTS immediately; semantic search requires an embedding model; Ask additionally requires a working answer model.

Antigravity defaults to `~/.gemini` when its harness is configured with only a binary. It discovers:

- `antigravity-cli/brain/<UUID>/.system_generated/logs/transcript.jsonl`
- `antigravity/brain/<UUID>/.system_generated/logs/transcript.jsonl` (desktop)
- `<hub-data>/runs/*/antigravity-home/.gemini/antigravity-cli/brain/<UUID>/.system_generated/logs/transcript.jsonl` (Hub runs and replies)

Only canonical exported transcripts are read. Encrypted/remote conversations without a local JSONL export are not imported. Completed user input and assistant prose are indexed and redacted. Private reasoning, injected user-envelope metadata, tool arguments/results, full exports and duplicate chunks are excluded. Tool outputs have no dependable correlation IDs for never-ship redaction. `show --raw` returns the same dialogue-only representation, not private provider fields.

Stable native IDs and step indexes make retries/backfill idempotent. Changes to a snapshot trigger replay, including steps that were previously still running. Cursor advancement follows server acknowledgement. Summary-cache titles are optional; a missing cache does not prevent importing messages. Repository/model metadata is not inferred when absent from the transcript.

Before writing an ingest batch, the server checks for at least 10 GiB available on the database volume. On WSL2 it also checks `/mnt/c` by default, since the Linux virtual disk can report free space while its Windows backing drive fills up. Set `services.hub.ingest_host_volume` to the actual mounted drive for a distro stored elsewhere. A value of `null` checks only the database volume. Adjust the reserve with `services.hub.ingest_min_free_gib`. A value of `0` disables the check.

Low space returns HTTP 507 with a message identifying the affected volume. An unavailable space check returns HTTP 503. The agent logs the message, keeps its cursors, and retries after a minute. The guard applies to new transcript batches. It does not cap other disk use, including embeddings already queued.

`hub agent scan --harness antigravity --days 3650 --json` inspects coverage without shipping text. Normal enrollment applies `ingest.backfill_days` (90 by default). An operator-requested historical replay should use a separate cursor directory/config with a wider window, preserving the live agent's cursors; the server deduplicates the replay.

Small runners use the same adapters and embedding queue as other nodes; the one-job runner limit is independent of ingestion. OpenClaw accepts verified database schemas 19, 24, 27 and 48, including bounded zstd payloads. Unsupported schemas and read failures must report degraded source health even when they produce no events.

A Gemini HTTP 402 is a billing outage, not an invalid transcript: keep chunks pending with backoff and resume after credits are restored. Previously failed chunks need an explicit operator replay/requeue after inspecting the failure cause. Do not silently delete the index or re-embed already completed chunks.
