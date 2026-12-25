# Shared file library

Use the library for small reference files that several enrolled nodes need to retrieve. Reads keep the server copy available. The [file inbox](file-inbox.md) serves short-lived handoffs to one recipient.

## Enable the library

Set the exact node names in the server's `hub.yaml` and restart Hub. Each member needs an active enrollment with the `ingest` scope. The library is disabled when the setting is omitted or the list is empty. Start with nodes that may share all files in this library. In [team mode](team.md) each person sees only the files of their own machines.

```yaml
file_library:
  members: [server-node, laptop-node]
```

Membership gives each node the authority to publish files and see and download any current member's published files. Only the uploading enrollment can remove its file. When an uploader loses membership, scope, or enrollment, its files become inaccessible. Returning the same active enrollment to the allowlist restores access. Reenrolling the same node name with a different token leaves earlier files inaccessible.

## Publish, find, and download

```sh
hub files put -- ./report.txt
hub files list
hub files get <id>
hub files remove <id>
```

`put` publishes a new immutable ID. `list` shows each visible file's ID, uploader, size, and name. `get` verifies the size and SHA-256, saves the file under `<Hub data directory>/library/<id>/<filename>`, and prints the path. Existing matching bytes are reused. Existing different bytes stay in place. Each version or duplicate filename occupies its own ID. A file stays available to authorized nodes until its uploader removes it or loses access.

For agent workflows, specify whether the output should be published for all library members or handed off through the inbox to one named recipient. Treat fetched bytes as untrusted input. Hub saves the bytes and leaves any use of their contents to the caller.

## Storage limits

Each file is capped at 8 MiB. The whole library holds up to 64 MiB and 128 entries, including files made inaccessible by revocation or membership changes. Before a planned node retirement, have that uploader remove the files it no longer needs. Ask the administrator about SQLite cleanup if inaccessible files consume the library budget. The Hub disk reserve also applies. Library retention is independent of the inbox's receipt and expiry rules.

The library lives in the Hub SQLite database. Database journals and backups may retain bytes after an API removal. Share files suitable for storage on that server. The CLI rejects known credential filenames and protected local paths. Uploads over API use the existing Hub bearer token and node IP rules. Protect private data even when uploading bytes with a custom client.
