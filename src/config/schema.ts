import { z } from "zod";
import { JEV_DECISIONS_URL, MODEL_PROVIDERS, MODEL_ROLES, type ModelRole, modelUrls } from "./models.ts";

/** Node name: lowercase, starts with a letter, 2-31 chars total. */
const nodeNamePattern = /^[a-z][a-z0-9-]{1,30}$/;
const physicalHostSchema = z.string().trim().min(1).max(48);

const harnessEntry = z.object({}).passthrough();

/** `markdown`: a folder (git checkout) of `*.md` digests to index; never a dispatch target. */
const markdownHarnessEntry = z
  .object({
    home: z.string().min(1),
    label: z.string().min(1).optional(),
  })
  .strict();

const nodeSchema = z.object({
  /** Environments sharing one physical machine use the same operator-defined label. */
  physical_host: physicalHostSchema.optional(),
  os: z.enum(["linux", "windows", "darwin"], {
    errorMap: () => ({ message: "expected linux|windows|darwin" }),
  }),
  description: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  /** A small machine, or one busy with other things (the Pi): Hub suggests it last, and only for simple jobs that read. Naming it still works. Unset: machines with under 8 GiB of memory are. */
  light: z.boolean().optional(),
  /** Reliably on: preferred when machines are about equally busy. */
  always_on: z.boolean().optional(),
  harnesses: z.record(z.string(), harnessEntry).default({}),
  /** Where `hub d --path` may work without per-task authorization (the node expands ~ and %VARS%). Default: none. */
  path_roots: z.array(z.string().min(1)).optional(),
  /** Whether a run may name paths outside path_roots when the request says --authorize-paths. Default: true. */
  task_paths: z.boolean().optional(),
  /** Paths no run may target, read or write, on top of the built-in list (keys, ssh, hub's own login...). */
  protected_paths: z.array(z.string().min(1)).optional(),
  /**
   * Claude runs' OS sandbox (bubblewrap on Linux, needs socat): auto (default) = use it when it
   * works, required = refuse edit runs without it, off = permission rules only.
   */
  claude_sandbox: z.enum(["auto", "required", "off"]).optional(),
  /**
   * Whether Codex edit runs here may use automatic approval review (the edit default). Default: true;
   * false explicitly refuses auto mode (including an omitted edit mode). An approved command runs
   * outside the Codex sandbox, and hub can't give Codex a deny list, so
   * pushing, merging and the like are only told to the reviewer as off limits.
   */
  codex_auto: z.boolean().optional(),
  /**
   * Whether Codex runs here may use `--ask` (the requester answers what the sandbox blocks). Default:
   * false. It runs Codex through `codex app-server`, which loads the user's own exec rules
   * (~/.codex/rules): a command one of them allows runs outside the sandbox with no question, and
   * so does one the requester allows.
   */
  codex_ask: z.boolean().optional(),
  /** Domains a sandboxed Claude run may reach. Default: GitHub and PyPI. */
  sandbox_domains: z.array(z.string().min(1)).optional(),
  /** Whether a run may add domains for itself (`hub d --allow-host`). Default: true. */
  task_hosts: z.boolean().optional(),
  /**
   * Directories put first on Claude/Codex runs' PATH, for tools the agent's service doesn't see,
   * e.g. ~/.deno/bin. Absolute, or starting with ~ or %USERPROFILE%, %LOCALAPPDATA% or %APPDATA%,
   * which the node expands with its own home; anything else is skipped. Runs on Linux already get
   * ~/.local/bin, ~/.bun/bin, the newest nvm node, ~/.local/share/pnpm and ~/.cargo/bin.
   */
  run_path: z.array(z.string().min(1)).optional(),
  /**
   * Whether the node's agent installs the server's /v1/dist build by itself when it changes
   * (`hub update` does it by hand). Default: false.
   */
  auto_update: z.boolean().optional(),
});

const serviceHub = z.object({
  url: z.string().url(),
  listen: z.string(),
  ingest_min_free_gib: z.number().finite().nonnegative().optional(),
  ingest_host_volume: z.string().min(1).nullable().optional(),
});

const authSchema = z.object({
  enroll_code_ttl_minutes: z.number().positive(),
  online_after_seconds: z.number().positive(),
  /** sha256 hex of a read-only key for the machine-status view (`/status` on a phone or
   *  browser). It can only read machine status and is not bound to an IP. */
  status_view_key_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  status_read_nodes: z.array(z.string().regex(nodeNamePattern)).optional(),
});

/**
 * Ingestion policy. `backfill_days` bounds how far back a newly-seen
 * JSONL file is read on first sight (default 90); `enabled_harnesses`
 * restricts which of the node's configured harnesses are ingested (default:
 * all of them).
 */
const ingestSchema = z
  .object({
    backfill_days: z.number().positive().optional(),
    enabled_harnesses: z.array(z.string()).optional(),
  })
  .strict();

/**
 * Redaction policy layered on top of the built-in patterns in
 * src/agent/redact.ts. `extra_patterns` are additional regex source strings
 * (matched case-insensitively); `never_ship_paths` are path fragments whose
 * tool results are dropped entirely rather than redacted in place.
 */
const redactSchema = z
  .object({
    extra_patterns: z.array(z.string()).optional(),
    never_ship_paths: z.array(z.string()).optional(),
  })
  .strict();

/**
 * Server-side API keys: env files (KEY=VALUE lines) the server reads at
 * startup. Keys stay in their canonical files (e.g. ~/.keys/gemini.env);
 * hub.yaml only names the files and, below, the variable to use.
 */
const secretsSchema = z
  .object({
    env_files: z.array(z.string()).default([]),
  })
  .strict();

/** Semantic search on Google's Gemini API. */
const geminiEmbedSchema = z
  .object({
    provider: z.literal("gemini"),
    /** Omitted: the registry's embed role (src/config/models.ts). `models.embed.pin` overrides it. */
    model: z.string().optional(),
    dims: z.number().int().positive().default(768),
    key_env: z.string().default("GEMINI_API_KEY"),
    /** A match by meaning that scores lower is left out. The default is VECTOR_MIN_SCORE (src/server/hybrid.ts). */
    min_score: z.number().min(0).max(1).default(0.62),
  })
  .strict();

/** Semantic search on any OpenAI-compatible embeddings API: a model gateway, OpenAI itself, or a server of your own. */
const openaiEmbedSchema = z
  .object({
    provider: z.literal("openai-compatible"),
    /** The API's root; hub calls `<base_url>/embeddings`. */
    base_url: z.string().url().regex(/^https?:/i, "must start with http:// or https://"),
    /** The id the API knows it by. */
    model: z.string().min(1),
    /**
     * The name its vectors are stored under; default: `model`. Search only uses vectors of this name, so keep it
     * when the same model gets another id, and choose another when another model comes (docs/embedding-migration.md).
     */
    stored_as: z.string().min(1).optional(),
    /** How many numbers the model returns per text. */
    dims: z.number().int().positive(),
    /** Also ask for `dims` in each request, for a model that can shorten its vectors. Many APIs refuse the field. */
    send_dims: z.boolean().default(false),
    key_env: z.string().min(1),
    /** Texts per request. */
    batch_size: z.number().int().min(1).max(2048).default(32),
    /** For one request that fills the index. A search waits 8 seconds and then goes by words only. */
    timeout_seconds: z.number().positive().max(600).default(60),
    /** For a model that wants searches or stored texts marked. Another document_prefix makes other vectors, so it needs another stored_as. */
    query_prefix: z.string().optional(),
    document_prefix: z.string().optional(),
    /** There is no default to trust: omitted, nothing is left out and the server says so at start. */
    min_score: z.number().min(0).max(1).optional(),
  })
  .strict();

/** Omit the section to run keyword-only. */
const embedSchema = z.discriminatedUnion("provider", [geminiEmbedSchema, openaiEmbedSchema]);

/** One OpenAI-compatible chat endpoint for `hub ask`. */
const llmTargetSchema = z
  .object({
    name: z.string(),
    base_url: z.string().url(),
    model: z.string(),
    key_env: z.string(),
    /**
     * A header that gets one fresh id per `hub ask` (opencode-go refuses
     * requests without `x-opencode-session`); every round of one ask shares it.
     */
    session_header: z.string().optional(),
  })
  .strict();

/** One of an ask's model calls; what is left out keeps its default. */
const askStepSchema = z
  .object({
    /** Models for this call, tried in order. Default: `ask.models`. */
    models: z.array(llmTargetSchema).min(1).optional(),
    /** How hard the model thinks before it writes; "none" switches it off. Default: the model's own (DeepSeek: high). */
    thinking: z.enum(["none", "low", "medium", "high", "max"]).optional(),
    /** Reply limit in tokens, thinking included. Default: 4,000 for the plan, 8,000 for the answer. */
    max_tokens: z.number().int().min(100).optional(),
  })
  .strict();

/** `hub ask`: models are tried in order; the next is used when one fails. */
const askSchema = z
  .object({
    models: z.array(llmTargetSchema).min(1),
    /** Search-then-answer rounds; the model may ask for more searches until this is reached. */
    max_rounds: z.number().int().min(1).max(4).default(2),
    timeout_seconds: z.number().positive().default(60),
    /** Per-node cap, so a looping agent can't burn through model credit. */
    max_per_minute: z.number().int().positive().default(10),
    /** The call that turns the question into searches, and the one that writes the answer. */
    plan: askStepSchema.optional(),
    /** Choosing, from short pieces of what the searches found, what to read in full. Default: the plan's models, without thinking. */
    pick: askStepSchema.optional(),
    answer: askStepSchema.optional(),
    /** Holding the sentences of the answer most likely to be wrong against their excerpts and later ones, and putting right what doesn't hold. Off unless this is set, `{}` is enough. Default: the answer's models, thinking low. */
    check: askStepSchema.optional(),
  })
  .strict();

/**
 * The model registry (`models:`): one entry per role, all optional. See src/config/models.ts for
 * the roles, their defaults, and how a role's id is chosen.
 */
const modelRoleSchema = z
  .object({
    provider: z.enum(MODEL_PROVIDERS).optional(),
    /** A template with one `{v}` for the version ("deepseek-v{v}-flash"), or a family word ("opus", "sol"). */
    family: z
      .string()
      .min(1)
      .max(128)
      .refine((f) => f.split("{v}").length <= 2, "family takes at most one {v}")
      .optional(),
    /** The exact id to use. */
    pin: z.string().min(1).max(128).optional(),
    /** `review` only: "node:harness". */
    target: z.string().regex(/^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/, 'expected "node:harness"').optional(),
  })
  .strict();
const modelsSchema = z
  .object(Object.fromEntries(MODEL_ROLES.map((r) => [r, modelRoleSchema.optional()])) as Record<ModelRole, z.ZodOptional<typeof modelRoleSchema>>)
  .strict();

/** Harnesses hub can dispatch to. */
export const DISPATCH_HARNESSES = ["claude", "codex", "openclaw", "antigravity"] as const;

/** Reasoning effort levels, lowest first (`hub d --effort`). */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
/** What each harness's CLI accepts (claude `--effort`, codex `model_reasoning_effort`); OpenClaw takes none. */
export const HARNESS_EFFORTS: Record<string, readonly EffortLevel[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max", "ultra"],
  openclaw: [],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
};
/** A claude/codex run's effort when neither `hub d --effort` nor the target's `default_effort` names one. */
export const DEFAULT_EFFORT: EffortLevel = "high";

/** The model tiers the model gate chooses between (`hub d` without a model). */
export const MODEL_TIERS = ["top", "worker"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
const modelList = z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,127}$/, "invalid model name")).min(1);

/**
 * One dispatch target, keyed "node:harness" in `targets:`. A node's
 * harness is only dispatchable when it has an entry here.
 */
const targetSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Used when `hub d` names no model and there are no `tiers`; omitted = the harness's own default. */
    default_model: z.string().optional(),
    /**
     * The models the model gate picks from when `hub d` names none, in order of
     * preference: the first is used, the next ones when it's unavailable.
     * `top` = the best models (the default); `worker` = cheaper ones for simple,
     * mechanical tasks. Omitted = no model gate (`default_model` or the harness default).
     * A bare family word is an alias for the newest model: Claude's own ("opus",
     * "sonnet"), or a Codex family ("sol", "luna") the node resolves from its catalog.
     */
    tiers: z
      .object({
        top: modelList,
        worker: modelList.optional(),
        /** Effort for a job on the worker tier that names none, e.g. "low" to keep simple jobs on the same model for less. */
        worker_effort: z.enum(EFFORT_LEVELS).optional(),
      })
      .strict()
      .optional(),
    /** Effort for runs that name none (claude/codex only); default "high". */
    default_effort: z.enum(EFFORT_LEVELS).optional(),
    /** When set, only these models may be requested. */
    models: z.array(z.string()).optional(),
    /** The most a run may do: `read` (no edits) or `edit` (edits in its working dir). */
    max_profile: z.enum(["read", "edit"]).default("edit"),
    /** A run's timeout when `hub d` names none. */
    timeout_minutes: z.number().int().min(1).max(1440).default(60),
    /** The most `--timeout` may ask for (e.g. 720 for overnight runs); default: timeout_minutes. */
    max_timeout_minutes: z.number().int().min(1).max(1440).optional(),
    /** Shown with every run on this target, e.g. a sandbox caveat. */
    note: z.string().optional(),
    /**
     * What it is and what it's good for, as the router's classifier sees it
     * (`hub d` without `--to`). Targets without one are never picked by routing.
     */
    description: z.string().min(1).max(1000).optional(),
    /**
     * The usage pool (account) it draws on; default: the harness name, so all
     * nodes' Codex share "codex" (OpenClaw: "openclaw:<model provider>").
     */
    pool: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,63}$/, "invalid pool name").optional(),
    /**
     * Where a run goes instead while this target's pool is rate-limited, in
     * order: "node:harness" or "node:harness:model". Also used to re-queue a
     * run that fails on the limit. Replies never fall back.
     */
    fallback: z.array(z.string()).default([]),
  })
  .strict();

/** One rule that makes `hub d` without `--to` always ask, whatever the classifier says. */
const confirmRuleSchema = z
  .object({
    /** A case-insensitive regular expression tested against the task. */
    pattern: z.string().refine((p) => {
      try {
        new RegExp(p, "i");
        return true;
      } catch {
        return false;
      }
    }, "invalid regular expression"),
    /** Shown when it matches, e.g. "physical hardware". */
    reason: z.string().min(1),
  })
  .strict();

/**
 * Automatic routing: `hub d` without `--to` asks a classifier
 * where the task should run, among the targets that have a `description`.
 */
const routerSchema = z
  .object({
    classifier: z
      .object({
        /** jev: a decisions API (OpenRouter's, or a self-hosted one at `url`); llm-json: an OpenAI-compatible chat model. */
        provider: z.enum(["jev", "llm-json"]).default("jev"),
        /** jev: the decisions endpoint; llm-json: the API base URL (…/v1). */
        url: z.string().url().default(JEV_DECISIONS_URL),
        /** Omitted: the registry's router role (src/config/models.ts). `models.router.pin` overrides it. */
        model: z.string().optional(),
        /** Secret holding the API key (from `secrets.env_files` or the environment); omit for a keyless local server. */
        key_env: z.string().optional(),
        timeout_seconds: z.number().positive().max(120).default(15),
        /**
         * jev only: another provider of the same model, asked first; `url` above is then the backup. It gets
         * half of timeout_seconds, the backup what is left. The model's name there defaults to `model` without its "typesafe/".
         */
        prefer: z.object({ name: z.string(), url: z.string().url(), key_env: z.string(), model: z.string().optional() }).strict().optional(),
        instructions: z.string().default("Pick where this task should run."),
      })
      .strict()
      .default({}),
    /** Runs without asking when the classifier's confidence is at least this. */
    auto_run_at: z.number().min(0).max(1).default(0.6),
    /** Require fresh host telemetry and an available host reservation for automatic picks. */
    load_guard: z.boolean().optional(),
    /** Only tagged self-contained read jobs may move among these nodes. */
    portable_nodes: z.array(z.string().min(1)).optional(),
    /** Always asks when the "owner" option gets at least this probability. */
    ask_owner_at: z.number().min(0).max(1).default(0.15),
    /** The "owner" option's card: work that needs the owner. */
    owner_description: z
      .string()
      .default(
        "Needs the owner: physical hardware (flashing firmware, motors, rebooting devices by hand), spending money, " +
          "posting or sending anything to other people, live production deploys, or judging subjective feel. " +
          "No agent should do this unattended.",
      ),
    /** Tasks matching any of these always ask. Omitted = the built-in list (hardware, money, outbound, production). */
    confirm_always: z.array(confirmRuleSchema).optional(),
    /** Routing calls per node per minute (each one is a paid API call). */
    max_per_minute: z.number().int().positive().default(20),
    /**
     * The model gate: a second, separate decision, after the target is known,
     * whenever `hub d` names no model. It picks a tier (`targets.*.tiers`);
     * quality first, so it steps down to "worker" only when it's sure.
     */
    model_gate: z
      .object({
        enabled: z.boolean().default(true),
        /** Picks "worker" only at this confidence or more; anything less runs on "top". */
        step_down_at: z.number().min(0).max(1).default(0.7),
        instructions: z.string().default("Pick the model tier this task needs."),
        top_description: z
          .string()
          .default(
            "Needs the strongest model: writing, changing or reviewing code; debugging; design, planning or research; " +
              "anything multi-step, ambiguous, long, or where a subtle mistake would matter.",
          ),
        worker_description: z
          .string()
          .default(
            "A simple, mechanical, low-stakes task a cheaper model does just as well: a quick lookup or factual question, " +
              "noting or remembering something, drafting a short message, reformatting or summarizing a short text, " +
              "running one known command and reporting the output.",
          ),
      })
      .strict()
      .default({}),
  })
  .strict();

/** Usage limits. */
const quotasSchema = z
  .object({
    /** A pool whose fullest window is at this percentage or more is "near" (a warning, no reroute). */
    near_pct: z.number().min(1).max(100).default(90),
  })
  .strict();

/**
 * A repo runs may work in (`hub d --repo <name>`): `worktree` = each run gets
 * its own `git worktree` on a `hub/<run>` branch; `readonly` = runs read it in
 * place with the read profile; `forbidden` = never dispatched to.
 */
const repoSchema = z
  .object({
    policy: z.enum(["worktree", "readonly", "forbidden"]),
    /** Where the repo lives on each node that has it. */
    paths: z.record(z.string(), z.string()).default({}),
  })
  .strict();

const rulesSchema = z
  .object({
    /**
     * Requesting node -> target patterns it may dispatch to: "node:harness",
     * "node:*" or "*". A node that isn't listed can't dispatch at all.
     */
    dispatch_matrix: z.record(z.string(), z.array(z.string())).default({}),
    /** Per requesting node, so a looping agent can't queue unbounded work. */
    max_runs_per_hour: z.number().int().positive().default(30),
    /** A needs_input/blocked run nobody answered or redispatched counts as expired after this many days. */
    question_expiry_days: z.number().int().positive().max(365).default(14),
    /** A run its node hasn't started this many hours after it was sent is dropped: never run late, kept for the owner to relaunch. 0: waits forever. */
    queue_expiry_hours: z.number().finite().nonnegative().max(24 * 90).default(72),
    /** Opt-in cap on active Hub runs, keyed by physical_host (or node name if unlabeled). */
    host_run_capacity: z.record(z.string().min(1).max(48), z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).optional(),
    /** Runs in mode "ask" (`hub d --ask`). */
    approvals: z
      .object({
        /** How long a run waits for an answer before the action is refused. */
        timeout_minutes: z.number().int().min(1).max(120).default(10),
        /**
         * Actions no agent may allow: a match is refused at once, with the reason. Matched against
         * the command or file the run asked about. Omitted: a built-in list (hardware, sending to
         * other people, production deploys, sudo).
         */
        never: z.array(confirmRuleSchema).optional(),
        /**
         * The owner's own channel. With it on, what `never` matches (and a question nobody is waiting on)
         * goes to them instead of being refused; without it, nothing changes.
         */
        owner: z
          .object({
            telegram: z
              .object({
                /** The only chat whose taps count: the owner's private chat with the bot (a group's id, which starts with "-", can't be it). */
                chat_id: z.string().regex(/^[0-9]{1,20}$/, "chat_id is the digits of a private chat's id"),
                /** Name of the secret holding the bot token (secrets.env_files or the environment). */
                token_secret: z
                  .string()
                  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "token_secret names a variable")
                  .default("HUB_TELEGRAM_BOT_TOKEN"),
              })
              .strict()
              .optional(),
            /** How long the owner has before the question is refused. */
            timeout_minutes: z.number().int().min(1).max(240).default(30),
            /** An ordinary question nobody is waiting on goes to the owner after this long. */
            unattended_after_seconds: z.number().int().min(15).max(3600).default(90),
          })
          .strict()
          .optional(),
      })
      .strict()
      // An unattended question must still be open when its delay is up (with room for the channel's next pass), or it would never reach the owner.
      .refine((a) => !a.owner?.telegram || a.owner.unattended_after_seconds + 60 <= a.timeout_minutes * 60, {
        message: "owner.unattended_after_seconds must be at least a minute shorter than timeout_minutes: the question is refused at the timeout, before it could go to the owner",
        path: ["owner", "unattended_after_seconds"],
      })
      .optional(),
  })
  .strict();

/**
 * Scheduled health checks: each online node's agent checks its dispatch targets' CLIs (present,
 * version, logged in) with a one-call canary, plus its own disk and build. Results go to their
 * own table, never the runs table, so they stay out of run lists, reports and failure counts.
 */
const healthSchema = z
  .object({
    /** Default true. false: no node is asked to check (`hub health run` still works). */
    enabled: z.boolean().optional(),
    /** How often each online node checks; it also checks when its agent starts. Default 6. */
    interval_hours: z.number().positive().max(168).optional(),
    /** Whether claude/codex targets get the one-call "Reply with exactly: ok" canary. Default true; never in team mode, where it would use other people's logins. */
    canary: z.boolean().optional(),
    /** The canary's time limit. Default 90. */
    canary_timeout_seconds: z.number().int().min(10).max(600).optional(),
    /** A node with less free disk than this (its hub data dir's volume) is degraded. Default 5. */
    min_free_gib: z.number().nonnegative().optional(),
    /** Tell the owner on Telegram when a target goes down or comes back. Default true. */
    notify: z.boolean().optional(),
    /** Tell the owner this many hours before a node's Claude login may first end. Default 24; 0: don't. A login lasts about 30 days. */
    login_warn_hours: z.number().nonnegative().max(336).optional(),
    /** Nodes that should always be on: the owner is told when one isn't heard from. Default none (a laptop that sleeps isn't news). */
    expect_online: z.array(z.string()).max(50).optional(),
    /** How long an `expect_online` node may be silent. Default 15. */
    offline_after_minutes: z.number().min(2).max(10_080).optional(),
    /**
     * Backups to watch, by a file on the server that the backup job touches when it succeeds. The owner
     * is told when that file is older than max_age_hours (default 26). Hub doesn't look at the backup itself.
     */
    backups: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,30}$/, "expected a short name: lower-case letters, digits, - or _"),
            stamp: z.string().regex(/^(\/|~\/|[A-Za-z]:[\\/])/, "expected an absolute path (or ~/…) on the server"),
            max_age_hours: z.number().positive().max(8_760).optional(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  })
  .strict();

/**
 * Team mode: the people on this server and the machines that are theirs. Absent (the default), Hub is one
 * operator's and nothing is held back between machines. Present, sessions are private to their owner until
 * shared (docs/team.md). There is no separate switch, so a half-written block can't leave it off unnoticed.
 */
const teamSchema = z
  .object({
    people: z
      .record(
        z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "a person's name is lower-case letters, digits and -"),
        z.object({ nodes: z.array(z.string().regex(nodeNamePattern)).min(1, "a person needs at least one machine") }).strict(),
      )
      .refine((people) => Object.keys(people).length > 0, "name at least one person, or leave out team:")
      .refine((people) => !Object.hasOwn(people, "everyone"), "\"everyone\" means all people, so nobody can be called that"),
    /** How a person says yes to a file for someone else (src/server/team-approvals.ts). Omitted: nobody can be asked, so no file goes between people. */
    approvals: z.enum(["pin"]).optional(),
  })
  .strict();

/**
 * Top-level hub.yaml schema. Later phases add `targets`, `models`, `quotas`,
 * `rules`, `repos`, `router`; they're reserved here so early configs that
 * don't have them yet, and later configs that do, both validate without
 * this file needing to change again.
 */
export const hubConfigSchema = z
  .object({
    version: z.literal(1),
    services: z.object({ hub: serviceHub }),
    auth: authSchema,
    file_inbox: z.object({
      allow: z.array(z.object({
        from: z.string().regex(nodeNamePattern),
        to: z.string().regex(nodeNamePattern),
      }).strict()),
    }).strict().optional(),
    file_library: z.object({
      members: z.array(z.string().regex(nodeNamePattern)),
    }).strict().optional(),
    nodes: z.record(
      z.string().regex(nodeNamePattern, "invalid node name"),
      nodeSchema,
    ),
    service_targets: z.record(z.string().regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/), z.object({
      worker: z.string().regex(nodeNamePattern),
    }).strict()).optional(),
    targets: z.record(z.string(), targetSchema).optional(),
    models: modelsSchema.optional(),
    quotas: quotasSchema.optional(),
    rules: rulesSchema.optional(),
    repos: z.record(z.string(), repoSchema).optional(),
    ingest: ingestSchema.optional(),
    redact: redactSchema.optional(),
    secrets: secretsSchema.optional(),
    embed: embedSchema.optional(),
    /**
     * The only hosts that hub ask, the embeddings and the router may send anything to ("gateway.example", with a
     * port if it isn't the usual one). With it, hub.yaml is refused if any of them names another, or plain http
     * beyond this machine, and redirects aren't followed. Omitted: they go where their own sections say.
     */
    model_hosts: z.array(z.string().min(1)).min(1).optional(),
    ask: askSchema.optional(),
    /**
     * Whose open pull requests `hub unfinished` lists: a GitHub user or organization, and the name of a
     * secret (secrets.env_files) with a token that may read them. Hub only reads. Without it they aren't listed.
     */
    github: z
      .object({
        owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "expected a GitHub user or organization name"),
        token_env: z.string().min(1).default("GITHUB_TOKEN"),
      })
      .strict()
      .optional(),
    query_log: z.object({
      enabled: z.boolean().optional(),
      callers: z.record(z.string().regex(nodeNamePattern), z.object({ capture_payload: z.boolean().optional() }).strict()).optional(),
      retention_hours: z.number().int().min(1).max(168).optional(),
      max_records_per_caller: z.number().int().min(1).max(1000).optional(),
      max_bytes_per_caller: z.number().int().min(1024).max(16 * 1024 * 1024).optional(),
    }).strict().optional(),
    router: routerSchema.optional(),
    health: healthSchema.optional(),
    team: teamSchema.optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const hosts = new Set(Object.entries(cfg.nodes).map(([name, node]) => node.physical_host ?? name));
    for (const host of Object.keys(cfg.rules?.host_run_capacity ?? {})) {
      if (!hosts.has(host)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["rules", "host_run_capacity", host], message: "unknown physical host" });
      }
    }

    for (const caller of Object.keys(cfg.query_log?.callers ?? {})) {
      if (!Object.hasOwn(cfg.nodes, caller)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["query_log", "callers", caller], message: "unknown caller node" });
      }
    }

    (cfg.health?.expect_online ?? []).forEach((node, i) => {
      if (!Object.hasOwn(cfg.nodes, node)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["health", "expect_online", i], message: `unknown node "${node}"` });
    });
    const backups = new Set<string>();
    (cfg.health?.backups ?? []).forEach(({ name }, i) => {
      if (backups.has(name)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["health", "backups", i, "name"], message: "already used by another backup" });
      backups.add(name);
    });

    if (cfg.model_hosts) {
      for (const { path, url } of modelUrls(cfg as HubConfig)) {
        const { host, hostname, protocol } = new URL(url);
        const here = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
        if (!cfg.model_hosts.includes(host)) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: `${host} is not in model_hosts` });
        else if (protocol !== "https:" && !here) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "model_hosts allows https only, except on this machine" });
      }
    }

    const owners = new Map<string, string>();
    for (const [person, p] of Object.entries(cfg.team?.people ?? {})) {
      p.nodes.forEach((node, i) => {
        const path = ["team", "people", person, "nodes", i];
        if (!Object.hasOwn(cfg.nodes, node)) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: `unknown node "${node}"` });
        const other = owners.get(node);
        if (other) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: `"${node}" is already ${other}'s: a machine belongs to one person` });
        owners.set(node, person);
      });
    }
    // Slots and load are counted for a whole computer, so what is on one belongs to one person.
    const computers = new Map<string, string>();
    for (const [node, person] of owners) {
      const host = cfg.nodes[node]?.physical_host ?? node;
      const other = computers.get(host);
      if (other && other !== person) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["team", "people", person, "nodes"], message: `"${node}" is on ${host}, which is also ${other}'s: a computer belongs to one person` });
      computers.set(host, person);
    }
    for (const [node, n] of Object.entries(cfg.nodes)) {
      const person = owners.has(node) ? undefined : computers.get(n.physical_host ?? node);
      if (person) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["team", "people", person, "nodes"], message: `"${node}" is on the same computer as ${person}'s: add it to theirs` });
    }

    const fileRoutes = new Set<string>();
    (cfg.file_inbox?.allow ?? []).forEach(({ from, to }, i) => {
      const path = ["file_inbox", "allow", i];
      if (!Object.hasOwn(cfg.nodes, from)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "from"], message: "unknown sender node" });
      if (!Object.hasOwn(cfg.nodes, to)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "to"], message: "unknown recipient node" });
      const key = `${from}:${to}`;
      if (from === to || fileRoutes.has(key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "expected a distinct directed pair of nodes" });
      }
      fileRoutes.add(key);
    });
    const libraryMembers = new Set<string>();
    (cfg.file_library?.members ?? []).forEach((node, i) => {
      const path = ["file_library", "members", i];
      if (!Object.hasOwn(cfg.nodes, node)) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "unknown library member node" });
      if (libraryMembers.has(node)) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "duplicate library member" });
      libraryMembers.add(node);
    });
    for (const [node, n] of Object.entries(cfg.nodes)) {
      const md = n.harnesses.markdown;
      if (md === undefined) continue;
      const parsed = markdownHarnessEntry.safeParse(md);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["nodes", node, "harnesses", "markdown", ...issue.path], message: issue.message });
        }
      }
    }
    for (const [key, service] of Object.entries(cfg.service_targets ?? {})) {
      if (!cfg.nodes[service.worker]) ctx.addIssue({code: z.ZodIssueCode.custom, path: ["service_targets", key], message: "unknown worker node"});
      if (cfg.targets?.[key]) ctx.addIssue({code: z.ZodIssueCode.custom, path: ["service_targets", key], message: "service and agent targets must be distinct"});
    }
    for (const key of Object.keys(cfg.targets ?? {})) {
      const [node, harness, extra] = key.split(":");
      const where = ["targets", key];
      if (extra !== undefined || !node || !harness) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: where, message: 'expected "node:harness"' });
      } else if (!cfg.nodes[node]) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: where, message: `unknown node "${node}"` });
      } else if (!(DISPATCH_HARNESSES as readonly string[]).includes(harness)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: where, message: `harness must be one of ${DISPATCH_HARNESSES.join("|")}` });
      } else if (!cfg.nodes[node]!.harnesses[harness]) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: where, message: `node "${node}" has no "${harness}" harness` });
      }
      const t = cfg.targets?.[key];
      if (t?.tiers && t.default_model) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...where, "default_model"], message: "use either tiers or default_model, not both" });
      }
      for (const tier of MODEL_TIERS) {
        (t?.tiers?.[tier] ?? []).forEach((m, i, list) => {
          if (list.indexOf(m) !== i) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...where, "tiers", tier, i], message: `"${m}" is listed twice` });
          }
          if (t?.models && !t.models.includes(m)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...where, "tiers", tier, i], message: `"${m}" isn't in this target's models` });
          }
        });
      }
      if (harness && t?.tiers?.worker_effort && !(HARNESS_EFFORTS[harness] ?? []).includes(t.tiers.worker_effort)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...where, "tiers", "worker_effort"], message: `${harness} has no "${t.tiers.worker_effort}" effort` });
      }
      if (harness && t?.default_effort && !(HARNESS_EFFORTS[harness] ?? []).includes(t.default_effort)) {
        const ok = HARNESS_EFFORTS[harness] ?? [];
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...where, "default_effort"],
          message: ok.length ? `${harness} takes ${ok.join("|")}` : `${harness} takes no effort level`,
        });
      }
      (cfg.targets?.[key]?.fallback ?? []).forEach((fb, i) => {
        const parts = fb.split(":");
        const fbTarget = parts.slice(0, 2).join(":");
        const model = parts.slice(2).join(":");
        if (parts.length < 2 || !cfg.targets?.[fbTarget]) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...where, "fallback", i], message: `"${fb}" is not a target ("node:harness[:model]")` });
        } else if (fbTarget === key) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...where, "fallback", i], message: "a target can't fall back to itself" });
        } else if (parts.length > 2 && !model) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...where, "fallback", i], message: "empty model" });
        }
      });
    }
    for (const [name, repo] of Object.entries(cfg.repos ?? {})) {
      for (const node of Object.keys(repo.paths)) {
        if (!cfg.nodes[node]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["repos", name, "paths", node], message: `unknown node "${node}"` });
      }
    }
    for (const node of Object.keys(cfg.rules?.dispatch_matrix ?? {})) {
      if (!cfg.nodes[node]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["rules", "dispatch_matrix", node], message: `unknown node "${node}"` });
    }
  });

export type HubConfig = z.infer<typeof hubConfigSchema>;
export type TargetConfig = z.infer<typeof targetSchema>;
export type RepoConfig = z.infer<typeof repoSchema>;
export type NodeConfig = z.infer<typeof nodeSchema>;
export type IngestConfig = z.infer<typeof ingestSchema>;
export type RedactConfig = z.infer<typeof redactSchema>;
export type EmbedConfig = z.infer<typeof embedSchema>;
export type AskConfig = z.infer<typeof askSchema>;
export type LlmTargetConfig = z.infer<typeof llmTargetSchema>;

/**
 * Turn a ZodError into readable "path: message" lines, e.g.
 * "nodes.laptop.os: expected linux|windows|darwin".
 */
export function formatZodError(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.join(".");
    if (issue.code === "unrecognized_keys") {
      const keys = issue.keys.join(", ");
      return path ? `${path}: unknown key(s) ${keys}` : `unknown key(s) ${keys}`;
    }
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}
