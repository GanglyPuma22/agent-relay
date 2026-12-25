# Agent Relay

**Search and ask everything your coding agents ever did, on all your machines, with one command.**

Coding agents forget. What Claude Code worked out on your laptop yesterday, Codex on your desktop doesn't know today, and neither do you in a month. Agent Relay collects the sessions these tools already save on disk into one database that you run yourself. You and your agents then look things up with its one command, `hub`:

```console
$ hub search "thumbnail cache"
demo · claude · "Slow photo import" · 2026-12-02 09:15 · photo-importer
  2026-12-02 09:15  assistant   Done: the «thumbnail» «cache» is removed and «thumbnails» go out in batches of 50. …
  2026-12-02 09:13  assistant   I tried a «thumbnail» «cache» on the local disk. Import is down to 3 minutes, but a photo edited later keeps its old «thumbnail», …
  -> hub show demo:claude:a1111111-1111-4111-8111-111111111111@20590000
```

So the next agent doesn't build that cache again. This is what the demo below prints, from made-up sessions (lines shortened here).

## See it work

With [Bun](https://bun.sh) 1.4.2 or newer, on Linux or WSL:

```sh
git clone https://github.com/GanglyPuma22/agent-relay && cd agent-relay
bun install --frozen-lockfile --ignore-scripts
bash examples/demo/run.sh
```

The demo takes about ten seconds. It uses its own sessions, sends nothing anywhere and removes everything it made. Then [try it on your own sessions](docs/setup.md): that takes about five minutes, stays on your machine and calls no model. It starts two small programs that keep running, a server and an agent that reads your sessions, and takes in the last 90 days unless you say otherwise.

## What it does

- **Search** your sessions from Claude Code, Codex, OpenClaw and Antigravity, and folders of Markdown notes. By keyword from the start, and by meaning once you name an embedding model (any OpenAI-compatible API, or Gemini).
- **Ask** a question in plain words: `hub ask "why did we drop the thumbnail cache?"`. The answer links to the messages it rests on. Needs a model of your choice (any OpenAI-compatible API).
- **Send work** to an agent on another machine of yours: `hub d --to desktop:codex --path ~/code/app "run the slow tests"`. In a repository it works in a new git worktree.
- **Teach your agents to use it**, with a skill that has them look things up before they guess.
- **Share with a team**, if you want: everyone's sessions stay private until they share a project. Teammates can read what you share and can't run anything on your machines.

One program does all of it, with one SQLite file and no cloud service. [How it works](docs/architecture.md).

## What to know first

- **It holds everything your agents saw.** Whoever runs the server, or gets its file or a backup, can read all of it. Keep it on a private network.
- **It hides many passwords and keys, not all.** Treat that as a safety net, and read [what is exposed to whom](SECURITY.md).
- **Search by meaning and `hub ask` send session text to the providers you choose.** Keyword search sends nothing.
- **Answers can be wrong.** In our newest test (December 2026), this version of `hub ask` got 42 hard questions about one person's own sessions, twice each. 68% of the answers were good, 20% were wrong and the rest were incomplete or missing, as marked by a second model. Most were picked because an earlier version had missed them; this version hasn't been measured on everyday ones since the answer key was corrected. Open what an answer cites before you rely on it.
- **Team mode is new.** It is tested, but no real team has used it yet. It is for colleagues who mean well: [what it doesn't protect](docs/team.md#what-it-doesnt-protect).
- **At work, ask first** whether session text may be collected, and where.
- **Linux, WSL and Windows.** Nobody has tried it on a Mac yet, and the server needs Linux or WSL.

It was built for one person's machines and is used there every day.

## More

| | |
|---|---|
| [Setup](docs/setup.md) | your own sessions, more machines, meaning search and ask, a team |
| [Architecture](docs/architecture.md) | the parts, the data, the code |
| [Team mode](docs/team.md) | sharing, files between people, and the limits |
| [Security](SECURITY.md) | who can see what, and how to report a problem |
| [hub.example.yaml](hub.example.yaml) | the settings, explained |
| [Running it for real](deploy/README.md) | Windows, updates, small machines |
| [What is read from each agent](docs/transcript-ingestion.md) | formats and gaps |
| [Contributing](CONTRIBUTING.md) | tests, and how the code is laid out |

This project isn't connected to [AgentWorkforce's Agent Relay](https://github.com/AgentWorkforce/relay), and it isn't the `agent-relay` package on npm, PyPI or crates.io.

[MIT license](LICENSE). Libraries it uses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
