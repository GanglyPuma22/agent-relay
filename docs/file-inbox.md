# File inbox

Hub supports one-file handoffs between explicitly allowed enrolled nodes over its existing HTTPS endpoint. Handoffs queue while a recipient is offline and arrive on their own, like email: the recipient's Hub agent checks about every 30 seconds and saves each new file to its local inbox folder.

For a file that several enrolled nodes should be able to retrieve repeatedly, use the [shared file library](file-library.md).

## Enable a route

Add a directed pair of existing node names to the server's `hub.yaml` and restart Hub. An omitted or empty `file_inbox.allow` disables the inbox. Removing a pair and restarting disables future access along that route, including its pending handoffs.

```yaml
file_inbox:
  allow:
    - from: atticpc
      to: laptop
```

The sender needs an active enrollment with `dispatch`. The recipient needs an active enrollment with `claim`. Add a separate pair to allow the reverse direction. In [team mode](team.md) both machines have to be the same person's; a route between people does nothing, and a file for someone else goes [another way](team.md#files-between-people).

## Send and receive

```sh
# On the source node
hub files send --to laptop -- ./screenshot.png
hub files status <id>
hub files outbox          # your files still waiting for delivery
hub files cancel <id>     # withdraw an undelivered file; Hub deletes its copy

# On the recipient: nothing to do, the agent saves it. Optional:
hub files inbox
hub files receive <id>   # manual fallback: fetch one now
```

The send command prints **queued** once Hub accepts the file. The recipient's agent (`hub agent`) lists its queued files about every 30 seconds and receives up to four per pass, one pass at a time, logging one line per file with the sender, filename and saved path. Set `HUB_INBOX_AUTO_RECEIVE=0` in the agent's environment to turn this off; it is on by default. When the inbox is disabled or the node has no route, the agent logs once and checks again every 10 minutes. A file that fails verification gets no receipt; the agent logs it and retries later with a growing delay. `hub files receive <id>` does the same steps by hand. Receiving checks the size and SHA-256 and saves it in `<Hub data directory>/inbox/<id>/<filename>`. Hub uses `HUB_DATA_DIR` when set, `%LOCALAPPDATA%/hub` on Windows by default and `~/.local/share/hub` on Linux and macOS by default. Each transfer gets its own folder, so duplicate names across transfers can coexist. Receiving publishes verified bytes atomically. Linux and macOS require hard-link support, and Windows uses the system's PowerShell file move. Hub refuses an existing destination with different bytes, directory links, source hard links and known credential or protected paths. It saves bytes with private permissions on POSIX and uses the local Hub directory's inherited ACLs on Windows.

If the download fails verification or is interrupted, the handoff stays queued. Retry the same ID. If Hub's receipt response is lost, the retry verifies the existing local file and confirms the receipt without replacing it. `hub files status` shows **received** and the SHA-256 when the enrolled recipient has acknowledged verification and local save. Hub trusts that recipient's acknowledgment.

## Size limits

There is no per-file cap. The limit is one total per receiving machine, shared by all of its undelivered inbox files:

> undelivered bytes for the recipient + files being uploaded to it + this file ≤ the recipient disk's free space − min(10 GiB, 10% of that disk's size)

So a disk of 100 GiB or more keeps 10 GiB free, and a smaller one keeps a tenth of its size.

- **Which disk:** the one the recipient's inbox lands on, read from its latest machine-status sample (the fleet status reporter sends one every few seconds). A disk the sampler names `data` or `home` wins. Otherwise Windows uses its `C:` drive (any label starting with `C:`), and Linux and macOS use `/`. On WSL the virtual disk lives on Windows `C:`, so when `C: (Windows)` is also reported, the smaller allowance of `/ (WSL)` and `C:` counts.
- **Fresh sample required:** the sample must be under 2 minutes old and come from the node's current enrollment. Otherwise Hub refuses with `503 recipient_storage_unknown` and names the node, rather than guessing. Check that node's status reporter. If the sample is fresh but has no disk Hub recognises, Hub refuses with `503 recipient_storage_disk_unknown` instead.
- **Declared size:** the upload must carry `Content-Length` (`hub files send` always does), or Hub refuses it with `411`. Hub checks the size before storing a byte and holds the body to exactly that size while it streams.
- **When it doesn't fit:** Hub refuses with `507 recipient_storage_full`. `hub files send` gives only a rough figure for the room left (whole GiB, or "under 1 GiB"), never the recipient's exact free space or disk name.
- **The server:** the bytes pass through the Hub server's disk, so its free-space reserve still applies. The transcript ingest guard (`ingest_min_free_gib`, default 10 GiB, plus the WSL host volume) must pass, and the server must have room for this file above that reserve after counting the not-yet-written part of other uploads in progress. Hub re-checks the server reserve every 64 MiB while a file streams, and stops the upload with `507` (deleting its temp file) if the disk drops below it. Inbox uploads may exceed Bun's 128 MiB request limit; every other route still has it. Otherwise Hub refuses with `507 insufficient_storage` (or `503` if it can't read free space).
- **Time:** a file may take as long as it needs. A send or a delivery ends only after 60 seconds without a byte moving; an interrupted delivery starts again from the beginning on a later pass.
- **At delivery:** the recipient looks at its own disk once more. If the file would leave it under 1 GiB, it stays queued and the agent's log says so.
- **Concurrent uploads:** each one reserves its declared size against both machines up front, so two simultaneous uploads cannot both fit into the same room.
- **Row safety net:** 10,000 undelivered records.

Received records never count toward these limits. Only the original sender can cancel a file, and only before it is received. Undelivered files whose route leaves `file_inbox.allow`, or whose recipient is revoked or no longer enrolled, are kept but hidden from the recipient and do not count toward any limit. `hub files outbox` marks them "recipient not currently allowed"; they become deliverable again if the route comes back, or the sender can cancel them. The transcript ingest disk guard also gates uploads. Undelivered files do not expire: they stay queued until the recipient receives them. Once acknowledged, the server clears the payload and keeps the receipt metadata for 24 hours after `received_at`, so `hub files status` keeps working; after that the record is pruned (on startup, periodically, and when admitting a new upload). The local file remains in the recipient's inbox.

## Storage

Bytes stream through disk on every side; no step holds a whole file in memory.

- **Sender:** the CLI reads the selected file in chunks from its opened descriptor (after the protected-path and link checks) and streams it to Hub.
- **Server:** an upload streams into a private temp file under `<server data dir>/file-inbox/` while Hub hashes it. It is fsynced and renamed to `<server data dir>/file-inbox/<id>` (mode 0600) before the metadata row is committed; SQLite holds only metadata. Hub deletes the payload file on receipt and on cancel, and the server's startup sweep removes temp files and payload files without an undelivered row (for example after a crash). Upgrading moves any payloads still stored in SQLite out to these files first (migration `022_file_inbox_payload_files`).
- **Recipient:** the agent or `hub files receive` streams the download into a private `.partial-*` file in `<Hub data dir>/inbox/<id>/` while hashing, then publishes it without replacing anything and verifies it again before posting the receipt.

Use this inbox for handoffs of data suitable for the Hub server. Deleted payload files, SQLite free pages from older versions, journal files and backups can retain historical bytes on the server's disk. The CLI checks known credential names and paths. Anyone who can upload directly as an enrolled sender must follow the same data rules, since the server receives bytes and a basename. Files remain inert on pickup. Hub performs no execution, extraction, or storage offload; background pickup only saves the verified bytes.
