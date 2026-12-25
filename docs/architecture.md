# Architecture

One program, `hub`, in three roles: a **server** that keeps everything, an **agent** on every machine that reads sessions and runs jobs, and the **command** that people and agents type. TypeScript on [Bun](https://bun.sh), with SQLite as the only database and three libraries.

## The life of a message

1. Claude Code, Codex, OpenClaw or Antigravity writes a line to its own session file. Agent Relay never changes those files.
2. **The machine's agent** (`src/agent/`) notices it within seconds. An adapter per tool (`src/agent/sources/`) turns the format into plain events: who spoke, when, what text, which tool. The agent's private reasoning isn't indexed, and long tool output is shortened. (`hub show --raw` fetches the original file, reasoning included.)
3. **Secrets are replaced** (`src/agent/redact.ts`) before anything leaves the machine. The server does it again when text arrives.
4. The batch goes to the server (`POST /v1/ingest`). The agent moves its bookmark forward only once the server has said it has it, so nothing is lost when the server is away. A batch sent twice is stored once.
5. **The server** (`src/server/ingest.ts`) stores sessions and events. Triggers keep the keyword index (SQLite FTS5) up to date.
6. If an embedding model is set, a queue (`src/server/embed/`) cuts new text into pieces and asks for their vectors. They live in the same file and are searched in memory.

## A search

`src/server/search.ts` finds events by keyword: every word first, then any of them. `src/server/hybrid.ts` finds pieces by meaning. The two rankings are merged by position, recent and human-written text counts a little more, and results are grouped by conversation. Without an embedding model the first half works alone.

## An ask

`src/server/ask.ts`, all on the server:

1. A model turns the question into one to three searches.
2. They run like any search. The best conversations are then looked through for their closest passages.
3. A model skims short pieces and picks what to read in full.
4. A model answers **only from those excerpts** and cites them by number. Citations to excerpts that don't exist are dropped, and it can ask for another round of searches.

Excerpts are other people's and agents' words, so the prompts treat them as information and never as instructions. The models have no tools here.

## A job

`hub d` creates a run on the server (`src/server/runs.ts`). The target machine's agent asks for work, claims it, checks folder, permissions and sandbox (`src/agent/exec/preflight.ts`), and starts the real command-line agent under a supervisor (`src/agent/exec/supervisor.ts`). By default a repo job gets a new git worktree, so it can't touch what you're doing. The run ends as succeeded, failed, or with a question that you or the agent that sent it can answer. `src/server/router/` picks a machine when nobody named one, and asks when it isn't sure.

## Who may see what

Each machine has a token with scopes (send sessions, search, send jobs, run jobs). The server keeps only a hash of it.

- **Without a `team:` block**, everything belongs to one person: a machine with the search scope reads everything.
- **With one**, machines belong to people and one rule in `src/server/team.ts` decides what a person may read. Search, meaning search, ask, show and raw transcripts all go through it, and a route that nobody has classified is refused. Jobs stay on the sender's own machines. A file between people waits for a PIN from each (`src/server/team-files.ts`; `team-approvals.ts` is the place for another way to ask). [team.md](team.md) has the rules and the gaps.

## Where things are

| Folder | What |
|---|---|
| `src/bin.ts`, `src/main.ts` | the entry point and the list of commands |
| `src/cli/` | one file per command |
| `src/agent/` | reading sessions, sending them, running jobs, updating itself |
| `src/server/` | the HTTP API (`http.ts`), storage, search, ask, jobs, team mode |
| `src/server/migrations.ts` | the database, as the list of changes that made it |
| `src/config/schema.ts` | every setting in `hub.yaml`, with its default |
| `src/shared/api.ts` | the types both sides of the API use: a good first read |
| `test/` | tests by subject; `test/team.test.ts` and `test/team-files.test.ts` try to break into other people's sessions and files |

On disk: settings in `~/.config/hub` (`hub.yaml` on the server, `node.json` with the token on each machine) and data in `~/.local/share/hub` (`hub.sqlite` on the server). `HUB_CONFIG_DIR` and `HUB_DATA_DIR` move them.

## Choices worth knowing

- **One SQLite file.** Easy to run, copy and understand. There is one server, and when it is down nothing can be looked up; agents catch up afterwards.
- **It reads what the tools already save.** Nothing to install inside them, but a new version of a tool can change its format. `hub status` then shows that source as degraded, and the rest of that session waits.
- **It is an index and not an archive.** Some things are shortened or left out. `hub show --raw` fetches the original from its machine while it is there (in team mode, only for its owner).
- **Agents are users too.** Commands have `--json`, exit codes mean something, and `hub skill print` teaches an agent when to use them.
