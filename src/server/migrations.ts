import { repoNameOf } from "../shared/worktree.ts";
import type { Migration } from "./db.ts";

/**
 * The first schema: nodes (enrollment + auth state) and enroll_codes
 * (one-time codes handed out by `hub admin enroll`). Later phases add
 * sources/sessions/events/events_fts/runs/quota in their own migrations.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: "001_nodes_and_enroll_codes",
    sql: `
      CREATE TABLE nodes (
        name TEXT PRIMARY KEY,
        os TEXT NOT NULL,
        hostname TEXT,
        token_hash TEXT UNIQUE,
        scopes TEXT NOT NULL DEFAULT '',
        tailnet_ip TEXT,
        enrolled_at INTEGER,
        last_seen_at INTEGER,
        agent_version TEXT,
        revoked_at INTEGER
      );

      CREATE TABLE enroll_codes (
        code_hash TEXT PRIMARY KEY,
        node_name TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
    `,
  },
  {
    id: "002_search",
    sql: `
      CREATE TABLE sources (
        node TEXT NOT NULL,
        harness TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'ok',
        last_error TEXT,
        last_ingest_at INTEGER,
        events_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node, harness)
      );

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        node TEXT NOT NULL,
        harness TEXT NOT NULL,
        native_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'main',
        parent_id TEXT,
        title TEXT,
        cwd TEXT,
        cwd_norm TEXT,
        repo TEXT,
        git_branch TEXT,
        model TEXT,
        harness_version TEXT,
        started_at INTEGER,
        last_event_at INTEGER,
        raw_ref TEXT
      );
      CREATE INDEX sessions_node_harness_last_event ON sessions (node, harness, last_event_at);
      CREATE INDEX sessions_repo ON sessions (repo);

      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        role TEXT NOT NULL,
        tool_name TEXT,
        text TEXT NOT NULL,
        orig_len INTEGER NOT NULL,
        raw_pos INTEGER NOT NULL,
        UNIQUE (session_id, seq)
      );

      CREATE VIRTUAL TABLE events_fts USING fts5(
        text,
        content='events',
        content_rowid='id',
        tokenize="porter unicode61 remove_diacritics 2"
      );

      CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES('delete', old.id, old.text);
      END;
      CREATE TRIGGER events_au AFTER UPDATE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES('delete', old.id, old.text);
        INSERT INTO events_fts(rowid, text) VALUES (new.id, new.text);
      END;
    `,
  },
  {
    id: "003_embeddings",
    sql: `
      CREATE TABLE chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        start_pos INTEGER NOT NULL,
        end_pos INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        vec BLOB,
        scale REAL,
        embedded_at INTEGER
      );
      CREATE INDEX chunks_status ON chunks(status, id);
      CREATE INDEX chunks_event ON chunks(event_id);

      CREATE TABLE embed_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL);

      CREATE TRIGGER events_ad_chunks AFTER DELETE ON events BEGIN
        DELETE FROM chunks WHERE event_id = old.id;
      END;
    `,
  },
  {
    id: "004_runs",
    sql: `
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        requester TEXT NOT NULL,
        target_node TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT,
        profile TEXT NOT NULL,
        repo TEXT,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        claimed_at INTEGER,
        started_at INTEGER,
        finished_at INTEGER,
        lease_until INTEGER,
        claims INTEGER NOT NULL DEFAULT 0,
        cancel_requested_at INTEGER,
        timeout_seconds INTEGER NOT NULL,
        cwd TEXT,
        branch TEXT,
        session_native_id TEXT,
        session_id TEXT,
        exit_code INTEGER,
        error TEXT,
        error_kind TEXT,
        final_text TEXT,
        question TEXT,
        usage_json TEXT,
        activity TEXT,
        activity_at INTEGER
      );
      CREATE INDEX runs_queue ON runs (target_node, state, created_at);
      CREATE INDEX runs_requester ON runs (requester, created_at);
      CREATE INDEX runs_session ON runs (session_id);
      ALTER TABLE sessions ADD COLUMN run_id TEXT;
    `,
  },
  {
    id: "005_raw_fetches",
    sql: `
      CREATE TABLE raw_fetches (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        node TEXT NOT NULL,
        harness TEXT NOT NULL,
        native_id TEXT NOT NULL,
        raw_ref TEXT NOT NULL,
        requester TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        lease_until INTEGER,
        finished_at INTEGER,
        content TEXT,
        bytes INTEGER,
        truncated INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE INDEX raw_fetches_queue ON raw_fetches (node, state, created_at);
    `,
  },
  {
    // `hub runs reply` threads. workdir_id = the thread's first run
    // (whose workdir replies reuse); resume_ref = the harness id to continue;
    // harness_ref = the OpenClaw helper reference, which isn't the session id.
    id: "006_run_threads",
    sql: `
      ALTER TABLE runs ADD COLUMN parent_id TEXT;
      ALTER TABLE runs ADD COLUMN workdir_id TEXT;
      ALTER TABLE runs ADD COLUMN resume_ref TEXT;
      ALTER TABLE runs ADD COLUMN harness_ref TEXT;
      CREATE INDEX runs_parent ON runs (parent_id);
    `,
  },
  {
    // Wake the requesting agent when a run ends (`--notify`).
    // notify_node delivers it; notify_state: pending → claimed → done | failed.
    id: "007_run_notify",
    sql: `
      ALTER TABLE runs ADD COLUMN notify TEXT;
      ALTER TABLE runs ADD COLUMN notify_node TEXT;
      ALTER TABLE runs ADD COLUMN notify_state TEXT;
      ALTER TABLE runs ADD COLUMN notify_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN notify_lease_until INTEGER;
      ALTER TABLE runs ADD COLUMN notify_error TEXT;
      CREATE INDEX runs_notify ON runs (notify_node, notify_state);
    `,
  },
  {
    // Quota ledger + fallbacks: see server/quota.ts.
    id: "008_quota",
    sql: `
      CREATE TABLE quota_windows (
        pool TEXT NOT NULL,
        window TEXT NOT NULL,
        used_pct REAL NOT NULL,
        resets_at INTEGER,
        observed_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (pool, window)
      );
      CREATE TABLE quota_pools (
        pool TEXT PRIMARY KEY,
        limited_until INTEGER,
        reason TEXT,
        source TEXT,
        updated_at INTEGER NOT NULL
      );
      ALTER TABLE runs ADD COLUMN pool TEXT;
      ALTER TABLE runs ADD COLUMN no_fallback INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN rerouted_from TEXT;
      ALTER TABLE runs ADD COLUMN rerouted_to TEXT;
      ALTER TABLE runs ADD COLUMN route_note TEXT;
    `,
  },
  {
    // Automatic routing: every classifier decision, and what came of it.
    id: "009_route_decisions",
    sql: `
      CREATE TABLE route_decisions (
        id TEXT PRIMARY KEY,
        requester TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        mode TEXT NOT NULL,
        task TEXT NOT NULL,
        classifier TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        confidence REAL,
        p_owner REAL,
        decision_json TEXT NOT NULL,
        latency_ms INTEGER,
        cost REAL,
        error TEXT,
        outcome TEXT,
        chosen_target TEXT,
        run_id TEXT
      );
      CREATE INDEX route_decisions_created ON route_decisions (created_at);
      ALTER TABLE runs ADD COLUMN decision_id TEXT;
    `,
  },
  {
    // --path runs. access_json = the requested RunAccess (replies copy it),
    // preflight_json = what the node resolved and enforced, denials_json = refused actions.
    id: "010_run_access",
    sql: `
      ALTER TABLE runs ADD COLUMN access_json TEXT;
      ALTER TABLE runs ADD COLUMN preflight_json TEXT;
      ALTER TABLE runs ADD COLUMN denials_json TEXT;
    `,
  },
  {
    // The model gate: every tier decision (data to tune it with, joined to the run's outcome),
    // and how each run's model and effort were chosen.
    id: "011_model_gate",
    sql: `
      CREATE TABLE model_decisions (
        id TEXT PRIMARY KEY,
        requester TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        mode TEXT NOT NULL,
        target TEXT,
        task TEXT NOT NULL,
        classifier TEXT NOT NULL,
        tier TEXT NOT NULL,
        confidence REAL,
        p_worker REAL,
        decision_json TEXT NOT NULL,
        latency_ms INTEGER,
        cost REAL,
        error TEXT,
        run_id TEXT
      );
      CREATE INDEX model_decisions_created ON model_decisions (created_at);
      ALTER TABLE runs ADD COLUMN tier TEXT;
      ALTER TABLE runs ADD COLUMN effort TEXT;
      ALTER TABLE runs ADD COLUMN effort_asked TEXT;
      ALTER TABLE runs ADD COLUMN model_resolved TEXT;
      ALTER TABLE runs ADD COLUMN model_note TEXT;
      ALTER TABLE runs ADD COLUMN model_decision_id TEXT;
    `,
  },
  {
    // `hub runs clean`, on a thread's first run: a removal in progress (replies wait), when its
    // workdir was removed (replies are refused: there's nothing left to continue in), and which
    // cleanup closed it (only that one may reopen it).
    id: "012_workdir_cleanup",
    sql: `
      ALTER TABLE runs ADD COLUMN workdir_reserved_until INTEGER;
      ALTER TABLE runs ADD COLUMN workdir_removed_at INTEGER;
      ALTER TABLE runs ADD COLUMN workdir_close_token TEXT;
      CREATE INDEX runs_workdir_id ON runs (workdir_id);
    `,
  },
  {
    // How the hub is used, for `hub report` and the weekly review: tags on runs (`test` runs are left
    // out), notes on what got in the way (`hub note`), and each search and ask (what was asked, how much
    // it found, how long it took).
    id: "013_usage",
    sql: `
      ALTER TABLE runs ADD COLUMN tags TEXT;
      ALTER TABLE route_decisions ADD COLUMN tags TEXT;
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        node TEXT NOT NULL,
        run_id TEXT,
        text TEXT NOT NULL
      );
      CREATE INDEX notes_created ON notes (created_at);
      CREATE TABLE usage_log (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        node TEXT NOT NULL,
        kind TEXT NOT NULL,
        query TEXT,
        results INTEGER,
        ms INTEGER NOT NULL,
        status INTEGER NOT NULL,
        outcome TEXT
      );
      CREATE INDEX usage_log_ts ON usage_log (ts);
      CREATE INDEX runs_created ON runs (created_at);
    `,
  },
  {
    // Mode "ask": the action a run is waiting on (approval_json, a RunApproval) and the ones answered
    // before it (approvals_json).
    id: "014_approvals",
    sql: `
      ALTER TABLE runs ADD COLUMN approval_json TEXT;
      ALTER TABLE runs ADD COLUMN approvals_json TEXT;
    `,
  },
  {
    // A question put to the owner (Telegram): where it was sent and the nonce its buttons carry.
    // Server-private: never part of a run's API view. Nullable, so an older server ignores it.
    id: "015_approval_owner",
    sql: `
      ALTER TABLE runs ADD COLUMN approval_owner_json TEXT;
      -- The owner's channel looks every few seconds for open questions and sent messages: only the
      -- runs that have one are indexed, so the look doesn't read the whole history.
      CREATE INDEX runs_approval_set ON runs (id) WHERE approval_json IS NOT NULL;
      CREATE INDEX runs_approval_owner_set ON runs (id) WHERE approval_owner_json IS NOT NULL;
    `,
  },
  {
    id: "016_service_requests",
    sql: `CREATE TABLE service_requests (
      id TEXT PRIMARY KEY, service TEXT NOT NULL, requester_node TEXT NOT NULL REFERENCES nodes(name),
      environment TEXT NOT NULL, session_ref TEXT, run_ref TEXT, prompt TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','claimed','answered','delivered','expired')),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      claimed_at INTEGER, lease_until INTEGER, claim_token TEXT, response TEXT,
      answered_at INTEGER, delivered_at INTEGER
    );
    CREATE INDEX service_requests_queue ON service_requests(service,state,created_at);
    CREATE INDEX service_requests_owner ON service_requests(requester_node,created_at);`,
  },
  {
    // Some databases already applied 016_service_requests; others may
    // already have these schema objects under the former 016_skill_operations ID.
    id: "017_skill_operations",
    sql: `
      CREATE TABLE IF NOT EXISTS skill_operations (
        id TEXT PRIMARY KEY,
        node TEXT NOT NULL,
        requester TEXT NOT NULL,
        input_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'succeeded', 'failed')),
        response_json TEXT,
        created_at INTEGER NOT NULL,
        lease_until INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS skill_operations_queue ON skill_operations (node, state, created_at);
    `,
  },
  {
    id: "018_session_inventory",
    sql: `
      CREATE TABLE session_inventory (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
        last_discovered_at INTEGER,
        last_ingested_at INTEGER
      );
      INSERT INTO session_inventory (session_id) SELECT id FROM sessions ORDER BY id;
      CREATE TRIGGER sessions_inventory_ai AFTER INSERT ON sessions BEGIN
        INSERT INTO session_inventory (session_id) VALUES (new.id);
      END;
      CREATE TABLE source_discovery (
        node TEXT NOT NULL,
        harness TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        progress_json TEXT NOT NULL,
        PRIMARY KEY (node, harness)
      );
      CREATE INDEX runs_unlinked_native_session ON runs (target_node, harness, session_native_id)
        WHERE session_id IS NULL AND session_native_id IS NOT NULL;
    `,
  },
  {
    id: "019_file_inbox",
    sql: `
      CREATE TABLE file_inbox (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL REFERENCES nodes(name),
        recipient TEXT NOT NULL REFERENCES nodes(name),
        filename TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 8388608),
        sha256 TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        received_at INTEGER,
        payload BLOB,
        CHECK ((received_at IS NULL AND payload IS NOT NULL AND length(payload) = size)
          OR (received_at IS NOT NULL AND payload IS NULL))
      );
      CREATE INDEX file_inbox_recipient ON file_inbox (recipient, queued_at, id);
      CREATE INDEX file_inbox_expiry ON file_inbox (expires_at);
    `,
  },
  {
    id: "020_file_library",
    sql: `
      CREATE TABLE file_library (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL REFERENCES nodes(name),
        owner_token_hash TEXT NOT NULL,
        filename TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 8388608),
        sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        payload BLOB NOT NULL CHECK (length(payload) = size)
      );
    `,
  },
  {
    // Undelivered files no longer expire: expires_at is NULL while queued and becomes the
    // receipt-metadata prune time (received_at + 24 h) once received. Rows already expired under the
    // old rules are deleted first (as the old prune would have), so they don't come back.
    id: "021_file_inbox_no_expiry",
    guard: (db) => {
      db.query("DELETE FROM file_inbox WHERE expires_at <= ?").run(Date.now());
      const { rows } = db.query("SELECT count(*) AS rows FROM file_inbox").get() as { rows: number };
      return () => {
        const after = db.query("SELECT count(*) AS rows FROM file_inbox").get() as { rows: number };
        if (after.rows !== rows) throw new Error(`migration 021: copied ${after.rows} of ${rows} file inbox rows`);
      };
    },
    sql: [
      `CREATE TABLE file_inbox_v2 (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL REFERENCES nodes(name),
        recipient TEXT NOT NULL REFERENCES nodes(name),
        filename TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 8388608),
        sha256 TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        expires_at INTEGER,
        received_at INTEGER,
        payload BLOB,
        CHECK ((received_at IS NULL AND expires_at IS NULL AND payload IS NOT NULL AND length(payload) = size)
          OR (received_at IS NOT NULL AND expires_at IS NOT NULL AND payload IS NULL))
      )`,
      `INSERT INTO file_inbox_v2 (id, sender, recipient, filename, size, sha256, queued_at, expires_at, received_at, payload)
        SELECT id, sender, recipient, filename, size, sha256, queued_at,
          CASE WHEN received_at IS NULL THEN NULL ELSE received_at + 86400000 END, received_at, payload
        FROM file_inbox`,
      "DROP TABLE file_inbox",
      "ALTER TABLE file_inbox_v2 RENAME TO file_inbox",
      "CREATE INDEX file_inbox_recipient ON file_inbox (recipient, queued_at, id)",
      "CREATE INDEX file_inbox_expiry ON file_inbox (expires_at)",
    ],
  },
  {
    // Undelivered payloads move from BLOBs to files under <data dir>/file-inbox. exportBlobPayloads
    // (run by migrateServerDb before this) writes and fsyncs each file and records its ID in
    // file_inbox_exported. The guard aborts this migration if any undelivered row was not exported,
    // so the column is never dropped before its bytes are safely on disk.
    id: "022_file_inbox_payload_files",
    guard: (db) => {
      db.exec("CREATE TABLE IF NOT EXISTS file_inbox_exported (id TEXT PRIMARY KEY)");
      const { unexported } = db.query(`SELECT count(*) AS unexported FROM file_inbox
        WHERE received_at IS NULL AND id NOT IN (SELECT id FROM file_inbox_exported)`).get() as { unexported: number };
      if (unexported) {
        throw new Error(`migration 022: ${unexported} undelivered inbox payload(s) are not yet on disk; start the server (or hub admin) to export them first`);
      }
      const { rows } = db.query("SELECT count(*) AS rows FROM file_inbox").get() as { rows: number };
      return () => {
        const after = db.query("SELECT count(*) AS rows FROM file_inbox").get() as { rows: number };
        if (after.rows !== rows) throw new Error(`migration 022: copied ${after.rows} of ${rows} inbox rows`);
      };
    },
    sql: [
      `CREATE TABLE file_inbox_v3 (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL REFERENCES nodes(name),
        recipient TEXT NOT NULL REFERENCES nodes(name),
        filename TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 8388608),
        sha256 TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        expires_at INTEGER,
        received_at INTEGER,
        CHECK ((received_at IS NULL AND expires_at IS NULL) OR (received_at IS NOT NULL AND expires_at IS NOT NULL))
      )`,
      `INSERT INTO file_inbox_v3 (id, sender, recipient, filename, size, sha256, queued_at, expires_at, received_at)
        SELECT id, sender, recipient, filename, size, sha256, queued_at, expires_at, received_at FROM file_inbox`,
      `DROP TABLE file_inbox`,
      `ALTER TABLE file_inbox_v3 RENAME TO file_inbox`,
      `CREATE INDEX file_inbox_recipient ON file_inbox (recipient, queued_at, id)`,
      `CREATE INDEX file_inbox_expiry ON file_inbox (expires_at)`,
      `DROP TABLE file_inbox_exported`,
    ],
  },
  {
    // No per-file cap for inbox files: drop the 8 MiB CHECK on size (machine free space is the limit).
    id: "023_file_inbox_no_size_cap",
    guard: (db) => {
      const { rows } = db.query("SELECT count(*) AS rows FROM file_inbox").get() as { rows: number };
      return () => {
        const after = db.query("SELECT count(*) AS rows FROM file_inbox").get() as { rows: number };
        if (after.rows !== rows) throw new Error(`migration 023: copied ${after.rows} of ${rows} inbox rows`);
      };
    },
    sql: [
      `CREATE TABLE file_inbox_v4 (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL REFERENCES nodes(name),
        recipient TEXT NOT NULL REFERENCES nodes(name),
        filename TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size >= 0),
        sha256 TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        expires_at INTEGER,
        received_at INTEGER,
        CHECK ((received_at IS NULL AND expires_at IS NULL) OR (received_at IS NOT NULL AND expires_at IS NOT NULL))
      )`,
      `INSERT INTO file_inbox_v4 (id, sender, recipient, filename, size, sha256, queued_at, expires_at, received_at)
        SELECT id, sender, recipient, filename, size, sha256, queued_at, expires_at, received_at FROM file_inbox`,
      "DROP TABLE file_inbox",
      "ALTER TABLE file_inbox_v4 RENAME TO file_inbox",
      "CREATE INDEX file_inbox_recipient ON file_inbox (recipient, queued_at, id)",
      "CREATE INDEX file_inbox_expiry ON file_inbox (expires_at)",
    ],
  },
  {
    // needs_input vs blocked: who a question is for, and closing it when a reply
    // or a redispatch succeeds, or when nobody answered it in time.
    id: "024_run_resolution",
    sql: `
      ALTER TABLE runs ADD COLUMN by_person INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN resolved_at INTEGER;
      ALTER TABLE runs ADD COLUMN resolved_by TEXT;
      ALTER TABLE runs ADD COLUMN resolution TEXT;
      CREATE INDEX runs_open_questions ON runs (state, resolved_at) WHERE state IN ('needs_input', 'blocked');
    `,
  },
  {
    // Its own tables, not runs: canaries never show in run lists, reports or failure counts.
    // Numbered 030 (not 025) because it was built alongside 021-024; ids only need to be unique.
    id: "030_health_checks",
    sql: `
      CREATE TABLE health_targets (
        target TEXT PRIMARY KEY,
        node TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}',
        trigger TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        since_at INTEGER NOT NULL,
        notified_down INTEGER NOT NULL DEFAULT 0,
        down_streak INTEGER NOT NULL DEFAULT 0,
        notice_state TEXT,
        notice_failures INTEGER NOT NULL DEFAULT 0,
        notice_retry_at INTEGER,
        notice_error TEXT
      );
      CREATE TABLE health_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target TEXT NOT NULL,
        node TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        trigger TEXT NOT NULL,
        checked_at INTEGER NOT NULL
      );
      CREATE INDEX health_checks_target ON health_checks (target, checked_at);
      CREATE TABLE health_schedule (
        node TEXT PRIMARY KEY,
        last_check_at INTEGER,
        offered_at INTEGER,
        requested_at INTEGER,
        recheck_at INTEGER
      );
    `,
  },
  {
    // The sender's own id for a dispatch: a retry after "the server didn't answer" finds the run it started.
    id: "031_run_request_id",
    sql: `
      ALTER TABLE runs ADD COLUMN request_id TEXT;
      CREATE UNIQUE INDEX runs_request_id ON runs (requester, request_id) WHERE request_id IS NOT NULL;
      -- Requests that joined a run already under way instead of starting one.
      CREATE TABLE run_joins (
        requester TEXT NOT NULL,
        request_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs (id),
        -- What of the request the run doesn't do, as the first answer said.
        note TEXT,
        PRIMARY KEY (requester, request_id)
      );
    `,
  },
  {
    // Runs dropped for waiting too long, kept for the owner to start again or dismiss (src/server/dropped.ts).
    id: "032_dropped_runs",
    sql: `
      CREATE TABLE dropped_runs (
        run_id TEXT PRIMARY KEY REFERENCES runs (id),
        dropped_at INTEGER NOT NULL,
        reason TEXT NOT NULL,
        notified_at INTEGER,
        notice_failures INTEGER NOT NULL DEFAULT 0,
        notice_retry_at INTEGER,
        resolution TEXT CHECK (resolution IN ('relaunched', 'dismissed')),
        resolved_at INTEGER,
        resolved_by TEXT,
        relaunch_id TEXT UNIQUE REFERENCES runs (id)
      );
      -- What the sender asked for (runs.ts, AskedFor), kept when quota moves the run to a target that makes something else of it.
      ALTER TABLE runs ADD COLUMN asked_json TEXT;
    `,
  },
  {
    // The list of unfinished work (src/server/unfinished.ts): what each edit run left in git, which run
    // folders still hold uncommitted edits, and the open pull requests as GitHub last gave them.
    id: "033_unfinished_work",
    guard: (db) => {
      // Sessions of dispatched runs were filed under their folder's name, which is the run's id: give them
      // the repository's name, as agents do from now on.
      const rows = db
        .query(
          `SELECT DISTINCT r.id, r.target_node AS node, r.repo,
             CASE WHEN json_valid(r.preflight_json) THEN json_extract(r.preflight_json, '$.git.common_dir') END AS common_dir
           FROM runs r JOIN sessions s ON s.repo = r.id AND s.node = r.target_node`,
        )
        .all() as { id: string; node: string; repo: string | null; common_dir: string | null }[];
      for (const r of rows) {
        const name = (r.common_dir && repoNameOf(r.common_dir)) || r.repo;
        if (name) db.query("UPDATE sessions SET repo = ? WHERE repo = ? AND node = ?").run(name, r.id, r.node);
      }
    },
    sql: `
      ALTER TABLE runs ADD COLUMN changes_json TEXT;
      -- One row per run folder (named by its thread's first run) that was looked at.
      CREATE TABLE work_folders (
        run_id TEXT PRIMARY KEY REFERENCES runs (id),
        -- NULL: it couldn't be read (error says why).
        uncommitted INTEGER,
        error TEXT,
        checked_at INTEGER NOT NULL,
        -- When its uncommitted edits were first heard of (NULL: there are none).
        found_at INTEGER
      );
      CREATE TABLE pull_requests (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        draft INTEGER NOT NULL,
        cloud INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        first_seen_at INTEGER NOT NULL,
        PRIMARY KEY (repo, number)
      );
      CREATE TABLE pull_request_checks (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tried_at INTEGER NOT NULL,
        checked_at INTEGER,
        error TEXT
      );
    `,
  },
  {
    // Team mode (src/server/team.ts). team_nodes is filled from hub.yaml at every start and is empty without a
    // `team:` block, and then the triggers do nothing. They, and not the code that writes the rows, decide whose
    // a session or run is, and that a run stays on its sender's own machines.
    id: "034_team",
    sql: `
      ALTER TABLE sessions ADD COLUMN owner TEXT;
      ALTER TABLE runs ADD COLUMN owner TEXT;
      CREATE INDEX sessions_owner ON sessions (owner, repo);
      CREATE TABLE team_nodes (
        node TEXT PRIMARY KEY,
        person TEXT NOT NULL
      );
      -- Who shared what with whom ('*': everyone). No row: hidden.
      CREATE TABLE team_shares (
        owner TEXT NOT NULL,
        project TEXT NOT NULL,
        shared_with TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('summary', 'full')),
        created_at INTEGER NOT NULL,
        created_by_node TEXT NOT NULL,
        PRIMARY KEY (owner, project, shared_with)
      );
      -- Every project a session has been in ('': none, while it already had text). Access needs all of them shared.
      CREATE TABLE team_session_projects (
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        project TEXT NOT NULL,
        PRIMARY KEY (session_id, project)
      ) WITHOUT ROWID;
      CREATE INDEX sessions_parent ON sessions (node || ':' || harness || ':' || parent_id) WHERE parent_id IS NOT NULL;
      CREATE TABLE team_hidden (
        session_id TEXT PRIMARY KEY,
        hidden_at INTEGER NOT NULL
      );
      CREATE TABLE team_reads (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        reader TEXT NOT NULL,
        reader_node TEXT NOT NULL,
        owner TEXT,
        session_id TEXT NOT NULL,
        how TEXT NOT NULL
      );
      CREATE INDEX team_reads_owner ON team_reads (owner, at);
      CREATE TRIGGER sessions_owner_ai AFTER INSERT ON sessions WHEN EXISTS (SELECT 1 FROM team_nodes) BEGIN
        UPDATE sessions SET owner = (SELECT person FROM team_nodes WHERE node = new.node) WHERE id = new.id;
      END;
      CREATE TRIGGER sessions_project_ai AFTER INSERT ON sessions WHEN new.repo IS NOT NULL AND EXISTS (SELECT 1 FROM team_nodes) BEGIN
        INSERT OR IGNORE INTO team_session_projects (session_id, project) VALUES (new.id, new.repo);
      END;
      CREATE TRIGGER sessions_project_au AFTER UPDATE OF repo ON sessions WHEN new.repo IS NOT old.repo AND EXISTS (SELECT 1 FROM team_nodes) BEGIN
        INSERT OR IGNORE INTO team_session_projects (session_id, project)
          SELECT new.id, '' WHERE old.repo IS NULL AND EXISTS (SELECT 1 FROM events WHERE session_id = new.id);
        INSERT OR IGNORE INTO team_session_projects (session_id, project) SELECT new.id, new.repo WHERE new.repo IS NOT NULL;
      END;
      CREATE TRIGGER runs_owner_ai AFTER INSERT ON runs WHEN EXISTS (SELECT 1 FROM team_nodes) BEGIN
        UPDATE runs SET owner = (SELECT person FROM team_nodes WHERE node = new.requester) WHERE id = new.id;
      END;
      CREATE TRIGGER runs_same_person_bi BEFORE INSERT ON runs WHEN EXISTS (SELECT 1 FROM team_nodes) AND (
        NOT EXISTS (SELECT 1 FROM team_nodes a JOIN team_nodes b ON b.person = a.person WHERE a.node = new.requester AND b.node = new.target_node)
        OR (new.notify_node IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM team_nodes a JOIN team_nodes b ON b.person = a.person WHERE a.node = new.requester AND b.node = new.notify_node)))
      BEGIN SELECT RAISE(ABORT, 'team mode: a run stays on its sender''s own machines'); END;
    `,
  },
  {
    // How busy the machine was when a run started (router/machines.ts, MachineLoad), to compare choices of machine later.
    id: "035_run_load",
    sql: "ALTER TABLE runs ADD COLUMN load_json TEXT;",
  },
  {
    id: "036_team_files",
    sql: `
      -- A person's PIN, as a hash (team-approvals.ts), and the operator's one-time codes to choose one.
      CREATE TABLE team_pins (
        person TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        set_at INTEGER NOT NULL,
        set_node TEXT NOT NULL,
        wrong INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER
      );
      CREATE TABLE team_pin_codes (
        code_hash TEXT PRIMARY KEY,
        person TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      -- Files between people, and the record of them (team-files.ts). The bytes wait in <data dir>/team-files/<id>.
      CREATE TABLE team_files (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('asked', 'offered', 'approved', 'uploaded', 'accepted', 'received', 'closed')),
        started_by TEXT NOT NULL,
        owner TEXT NOT NULL,
        recipient TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        changed_at INTEGER NOT NULL,
        asked_at INTEGER,
        asked_node TEXT,
        asked_what TEXT,
        asked_why TEXT,
        offered_at INTEGER,
        offer_why TEXT,
        owner_node TEXT,
        filename TEXT,
        size INTEGER,
        sha256 TEXT,
        approved_at INTEGER,
        approved_node TEXT,
        approved_via TEXT,
        uploaded_at INTEGER,
        accepted_at INTEGER,
        accepted_via TEXT,
        recipient_node TEXT,
        fetched_at INTEGER,
        received_at INTEGER,
        closed_at INTEGER,
        closed_by TEXT,
        closed_why TEXT,
        CHECK (owner != recipient),
        -- No bytes on the server without the owner's yes, and none handed out without the recipient's.
        CHECK (state NOT IN ('approved', 'uploaded', 'accepted', 'received') OR approved_at IS NOT NULL),
        CHECK (state NOT IN ('accepted', 'received') OR accepted_at IS NOT NULL)
      );
      CREATE INDEX team_files_owner ON team_files (owner, created_at);
      CREATE INDEX team_files_recipient ON team_files (recipient, created_at);
    `,
  },
  {
    // What a run's tool calls came to, so a run that ended normally without doing anything can be told apart.
    id: "037_run_work",
    sql: "ALTER TABLE runs ADD COLUMN work_json TEXT;",
  },
];
