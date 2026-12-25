# Work-awareness API

These read APIs require an enrolled bearer token with `search` scope. They do not
call embeddings, semantic retrieval, or a model. The inventory is observational;
it neither resumes sessions nor subscribes them to notifications.

## Session inventory

`GET /v1/sessions?node=atticpc&harness=codex&limit=50&order=asc`

All parameters are optional. `limit` is an integer from 1 through 200 (default 50).
`order` is `asc` (default) or `desc`, ordering by node and then stable session ID.
`node` and `harness` are exact filters. Response:

- `now`: Hub epoch milliseconds.
- `sessions`: metadata entries with `session_id`, node/harness/native identity,
  title/cwd/repo/kind, `last_event_at`, separate `last_discovered_at` and
  `last_ingested_at`, `events_count`, `lifecycle`, `freshness`, and `history`.
- `groups`: `{node, sessions}` counts for the entire filtered traversal.
- `coverage`: source scopes, scan progress, freshness, and `indexed_only`,
  `partial`, or `complete` sweep state.
- `next_cursor`: opaque continuation token or null. Repeat the same filters and
  order with `cursor=<token>`. Page size may change.

A cursor binds filters/order and a monotonic insertion high-water mark. New
sessions, including deleted/reinserted IDs, are excluded until a new traversal;
activity updates cannot reorder a traversal. Existing sessions may be deleted
between pages. This is **not** an immutable historical snapshot: displayed
metadata/status and coverage remain current. Groups use the insertion high-water,
while coverage describes current source observations. Invalid/mismatched cursors,
limits, orders, and harness filters return 400.

### Discovery and coverage

Agent metadata sweeps run independently of transcript backfill. Old discovered
sessions can therefore have metadata and `events_count: 0`, without replaying
history. `last_discovered_at` is a Hub receipt time for metadata, **not** activity.
`last_ingested_at` is a session-metadata ingestion receipt, not proof that the
source is caught up. Legacy rows have null receipt timestamps until observed.

Upgrade the Hub server before enabling metadata sweeps on agents. Older servers
can treat a discovery payload as normal ingestion.

The new prefix stage processes at most 25 file units per configured harness/tick,
reading at most 64 KiB per prefix. Claude files without a resolvable identity in a full prefix get one retry capped at 256 KiB. The database adapter returns at most 100
OpenClaw metadata rows per page. This does **not** bound existing adapter directory
walks, Codex title/fork-header discovery, total ingestion I/O, or underlying SQLite
query work. Existing fleet timing remains unchanged: a 5s ingest sleep after work,
15s discovery cache, and separate 15s heartbeat sleep. Large metadata sweeps take
multiple ticks; unresolved identities remain partial. Failed uploads do not advance
sweep progress. Metadata writes cannot delete/replace transcript events or
advance transcript cursors/activity timestamps; richer indexed metadata wins.

`complete` means that the **adapter-enumerated unit sweep** finished with no
unresolved identities. It does not attest every directory's readability or mean
all sessions on a machine. Scope limits remain explicit:

| Harness | Enumerated scope and gaps |
| --- | --- |
| Claude | Configured projects/subagent JSONL; identities must be resolvable in the bounded prefix. |
| Codex | Configured `sessions/` rollout JSONL; excludes `archived_sessions/` and other stores. |
| OpenClaw | Configured verified-schema (19/24/27/48) DB's canonical historic transcript IDs and current navigation IDs; excludes other agent DBs/cold archives. No payload decoding is needed for metadata. |
| Antigravity | Canonical exports and already-discovered Hub run exports only. |
| Markdown | Configured curated directory, adapter depth/file limits; complete frontmatter must fit the prefix. |

Unavailable configured roots cannot report a successful empty sweep. Older agents
without metadata sweeps report `indexed_only`. Coverage `stale` means its observation
is older than the configured node-online freshness window; timestamps/progress are
provided rather than a claim of total fleet completeness. Missing sessions are not
removed merely because a metadata sweep did not see them.

## Explicitly selected work status

`POST /v1/work/status`

```json
{"refs":[{"run_id":"r123456"},{"session_id":"atticpc:codex:native-id"}]}
```

Accepts 0–100 references, each with exactly one nonempty `run_id` or `session_id`.
Returns `{now, statuses}` in input order, including missing references:

- `reference`, `found`, node, and stable `session_id` when known.
- `lifecycle`, including provenance, observed time, lease, stale flag, and whether
  an explicit Hub run awaits approval.
- `session`: inventory metadata/history when ingested/discovered, otherwise null.
  A run can exist before its session metadata/history arrives.
- `freshness`: node last-seen/online/revoked, source state/last ingestion receipt,
  and metadata scan observation. These are not lifecycle evidence.
- `change_token`: opaque SHA256 comparison token over lifecycle/activity/history
  evidence; timestamps of polls, ordinary heartbeat renewals, and metadata receipt
  refreshes do not churn it. Actual activity, history availability, explicit state,
  and stale/nonstale transitions can change it.

No references are selected automatically. A client should initially poll only
runs it dispatched and arbitrary sessions a user explicitly watches, retain its
own watch list, and compare tokens. A token is **not** a durable notification event
ID: a terminal run's later history arrival can change it. Deduplicate outcome
notifications by stable run identity and explicit outcome, not solely by token;
activity updates are not new completion notifications. There is no delivery
journal, push/SSE, blanket subscription, or notification UI in this API.

### Lifecycle semantics

Arbitrary sessions are `unknown`, with provenance `unverified`, regardless of
recent text, assistant final-looking prose, quiet files, or node heartbeat.
`last_event_at` is separate indexed activity evidence, not running/completed proof.

A linked Hub run has provenance `hub_run` and its explicit queued/claimed/running
or terminal outcome. `needs_input` is distinct from success. An expired/missing
lease for claimed/running work yields `state: unknown`, `stale: true`, and preserves
`last_reported_state`; silence never becomes a terminal outcome. For a session
shared by reply runs, its latest run is selected by creation time then ID. Direct
run references retain that exact run's lifecycle. A reported native session can
link to an active run before its final report arrives. Approval is pending while
the lease is current and the request is undecided and unexpired. All states describe a dispatched
**turn**, not completion of the broader human objective.

### Discuss/history handoff

Use `history.session_id` as the stable reference and `history.path` as the encoded
existing `/v1/sessions/:id` API path. The existing `around`/`context` history window
parameters remain supported. This is a read/history reference, not a native resume
capability or an app navigation URL. For runs awaiting session ingestion, preserve
the stable run reference and use existing run detail/log APIs until history exists.
