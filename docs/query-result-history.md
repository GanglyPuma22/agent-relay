# Private Search and Ask evaluation

Evaluation history is off by default. On a single-operator Hub, enable it for explicitly named personal caller nodes in the server's `hub.yaml`. The name refers to the authenticated caller, which can differ from the machine whose sessions were searched.

```yaml
query_log:
  enabled: true
  callers:
    laptop: {}
  retention_hours: 168
  max_records_per_caller: 500
  max_bytes_per_caller: 8388608
```

Each eligible caller gets timing, status, outcome and result counts for remote Search and Ask requests, along with the caller name and server build and configuration identifiers. Search counts matched sessions. Ask counts citations or fallback hits. Ask's internal retrieval remains part of the same request. Existing usage reports retain their separate history and access rules.

Use `capture_payload: true` under a particular caller to include its normalized question and filters, and its successful response. The response can contain answers, excerpts, filenames, session names and model details. The worker redacts recognized secrets and configured `redact.extra_patterns` in stored payloads. Keep payload capture limited to material the caller can retain. Error and invalid requests record metadata only.

Use `hub search --no-log` or `hub ask --no-log` to exclude a request from evaluation and usage reporting. The corresponding API field is `"log": false`. `hub review` already uses this field for its Search. Evaluation skips requests with team, shared or unrecognized scope selectors, additional query parameters or unknown JSON fields. Run the feature only on a private deployment with personal sources.

## Read history

Both endpoints require an enrolled, allowlisted token with `search` scope. Records and counts are bound to its node. History reads do not execute Search or Ask.

- `GET /v1/query-results?limit=50&before=<id>` returns `{ records, count }`. Records are ordered newest first. `count` covers the caller's full retained history. The default page size is 50, maximum 100. Pass the last record's opaque `id` to fetch the next page. A cursor outside the caller's retained history returns an empty page.
- `GET /v1/query-results/<id>` returns the caller's record and any opted-in payload. Missing, expired or other callers' records return 404.

Responses use `Cache-Control: private, no-store`. Disabled or unavailable storage returns 503, ineligible callers return 403, and malformed pagination returns 400.

## Retention and shutdown

The worker creates `query-evaluation.sqlite` only when evaluation is enabled and at least one caller is configured. It uses a separate database with private file permissions on Unix. On Windows use a service data directory whose ACL restricts access to the service account and authorized operators. This feature leaves the existing Hub database and any experimental `query-results.sqlite` file outside evaluation retention.

The per-caller defaults are 168 hours, 500 records and 8 MiB of serialized record data. The supported settings are 1–168 hours, 1–1,000 records and 1 KiB–16 MiB. SQLite files also contain page and index overhead. The worker expires old rows at startup, during writes and during periodic sweeps while enabled. Expired records are unavailable even before a sweep. Decreasing a cap takes effect at startup. At the next enabled startup, the worker removes data for callers removed from the allowlist and payload-bearing rows for callers changed back to metadata. Disabling the feature blocks reads and writes immediately after restart. A disabled or stopped worker cannot perform deletion. Backups do not inherit live retention.

The worker queues up to 128 records and 16 MiB, with a 1 MiB bound per record. It drops oversized records and new records arriving after the queue fills. SQLite and payload redaction stay off the HTTP thread. Queries continue during storage failures. Shutdown gives the queue up to five seconds to drain. An interrupted process can lose pending records.

## Isolated verification

```sh
bun test test/query-log.test.ts
bun run typecheck
bun scripts/check-query-log-build.ts <path-to-compiled-hub>
```

The compiled smoke uses a temporary configuration, database and enrolled node on loopback. It exercises the embedded worker with synthetic content.
