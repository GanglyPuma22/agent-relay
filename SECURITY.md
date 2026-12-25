# Security

Agent Relay gathers the most candid text you have: what you told your agents, what they read, what they ran. Please set it up with that in mind.

## Reporting a problem

Use the repository's Security tab ("Report a vulnerability") if it is switched on. Otherwise open an issue that says only that you have found something and need a private way to send it. Leave tokens, transcripts, machine names and database files out of public issues; a made-up example is enough.

## Who can see what

| Who | What they can read |
|---|---|
| Whoever runs the server, or has its file or a backup | Everything, team mode or not |
| A machine with the `search` scope, no `team:` block | Every session on the server |
| The same with a `team:` block | Its owner's sessions, and what others shared with that person |
| An agent working on a machine | What that machine may read: it can use the same token |
| Someone you sent a file to, in team mode | That one file, after you both typed your PIN |
| A provider you set for embeddings | The text of every session |
| A provider you set for ask | Questions, and the excerpts used for them |
| A provider you set for routing | The text of jobs that Hub picks for: sent without a target, or to one with `tiers` and no model named |

[docs/team.md](docs/team.md) lists what team mode doesn't protect. It is new, and separates colleagues who mean well. It isn't built for people who would attack each other, or for customers of different companies.

## Setting it up safely

- Keep the server on loopback or a private network, behind HTTPS (a VPN such as Tailscale, or a reverse proxy). It isn't built for the open internet.
- `/v1/dist` (the program files), `/healthz`, the status page shell and enrolling answer without a token. Everything else needs one. An enrolment code works once and for 10 minutes by default.
- Give a machine only the scopes it needs: `hub admin enroll <node> --scopes ingest,search`. That is enough for a teammate who only shares and reads. `hub admin revoke <node>` ends a token at once.
- Keep `~/.config/hub` readable by you only (`chmod 700`), and backups too: a backup holds everything. The server and the agent close their data folder, `~/.local/share/hub`, themselves.
- Name folders that must never be read or sent (`redact.never_ship_paths`), and forms of your own secrets (`redact.extra_patterns`).
- Name the hosts that session text may be sent to (`model_hosts`). Embeddings, ask and the router then refuse any other, plain http and redirects.
- Look at what `hub agent scan` counts before the first upload.

## Secrets in sessions

Known kinds of keys, tokens and passwords are replaced on the machine before sending and again on the server. That catches many, and never all: a password in a plain sentence, or an in-house key without a known form, goes through. Job prompts are stored as written, since the machine that runs the job needs them. `hub admin secrets scan` counts what an older version stored unhidden. If a real key was in a session, replace the key.

## Running jobs

A job is a real agent with that machine's login. `rules.dispatch_matrix` says who may send where; nothing is allowed until it is written there. In team mode a job runs only on the machines of the person who sent it, whatever that list says. Profiles, protected folders and approval rules limit what a job may do, and how firmly depends on the agent and the system: Claude Code on Linux can run in an OS sandbox, on Windows it is policy only. `hub d … --check` says which. A command that a job may run, such as your test suite, runs with your rights.

## Files between people

Off until the operator turns it on. The owner's PIN lets one named file leave their machine, and the recipient's PIN lets it land on theirs. An agent has the same login as its person but not the PIN, so it can ask for a file or offer one and can't agree to it. That doesn't hold against software that has taken over someone's account, or against whoever runs the server, who hands out the codes for choosing a PIN. Nobody is told what is inside a file: look before you type. [docs/team.md](docs/team.md#files-between-people) has the rest.

## Text that gives orders

Sessions contain web pages, issues and other people's words, and some of that may try to instruct an agent. The ask models get no tools and are told to treat excerpts as information, and so does the skill for agents. That lowers the risk and doesn't remove it: an agent that reads a hostile session with `hub show` may still be fooled.
