# Setup

Only want a look? `bash examples/demo/run.sh` shows it with made-up sessions and leaves nothing behind.

Do part 1 first. After it, take the parts you want, in any order; part 6 needs part 3.

Needs: [Bun](https://bun.sh) 1.4.2 or newer, and more than 10 GiB of free disk: below that the server takes no new sessions and says so (`services.hub.ingest_min_free_gib` changes it). The server and these steps are for Linux or WSL; other machines can be Linux or Windows. A Mac is untested.

## 1. One machine, from source

In the folder with this repository:

```sh
bun install --frozen-lockfile --ignore-scripts
mkdir -p -m 700 ~/.config/hub ~/.local/share/hub && cp examples/quickstart.yaml ~/.config/hub/hub.yaml
alias hub="bun $PWD/src/bin.ts"

export HUB_MANAGED_SKILLS=off   # see "your agents" below

hub config check        # ok (version …, 1 nodes)
hub agent scan          # counts the sessions it would read. Sends nothing.
hub server              # leave it running
```

If your Claude or Codex folder isn't `~/.claude` or `~/.codex`, change `home:` in `~/.config/hub/hub.yaml`. Remove the line of a tool you don't have.

**Older sessions:** Hub reads the last 90 days. If you want more, add this to `hub.yaml` before you start the agent for the first time, because a change later doesn't bring older sessions in:

```yaml
ingest:
  backfill_days: 3650
```

In a second terminal (same folder; set the `alias` and `HUB_MANAGED_SKILLS` again):

```sh
hub admin enroll laptop                                   # prints a code that works once, for 10 minutes
hub enroll --code <the code> --server http://127.0.0.1:7440
hub agent                                                 # leave it running
```

In a third (set the `alias` once more):

```sh
hub status              # the machine is online, and how many events came in
hub search "something you worked on"
hub show <session_id>   # an id from the results
```

`hub ask` says `ask_not_configured` until you name a model in part 5.

A source marked `degraded` has a line the adapter doesn't understand. What follows it in that session waits until Hub can read it; other sessions still come in.

**Your agents.** `hub skill print` shows a skill that teaches an agent when and how to use `hub`. Read it: among other things it tells agents to look things up before they guess, and Codex to run `hub` outside its sandbox, because the sandbox has no network. If you want it, leave out `HUB_MANAGED_SKILLS=off`: the server and the agent then put it into `~/.claude/skills`, `~/.codex/skills` and `~/.openclaw/workspace/skills`, where those tools are installed, and keep it up to date, overwriting changes made by hand (with a backup). The skill calls `hub` as a command, so it needs part 2.

## 2. Keep it running

Stop the server and the agent of part 1 first (Ctrl-C in their terminals).

```sh
bun run build           # fetches the Bun runtime for Linux (x64, ARM) and Windows, so it needs the network
mkdir -p ~/.local/bin ~/.local/share/hub/dist
install -m 0755 dist/hub-linux-x64 ~/.local/bin/hub
cp dist/hub-* dist/hubw-* dist/SHA256SUMS ~/.local/share/hub/dist/     # what other machines download
unalias hub; export PATH="$HOME/.local/bin:$PATH"     # use the installed hub from here on
hub server install
hub agent install
systemctl --user daemon-reload
```

The two install lines write systemd user services without starting them. **To keep the skill out of your agents' folders, do this now:** run `systemctl --user edit hub-server`, add these two lines, and do the same for `hub-agent`.

```ini
[Service]
Environment=HUB_MANAGED_SKILLS=off
```

Then start both:

```sh
systemctl --user enable --now hub-server hub-agent
```

They stop when you log out, unless you run `loginctl enable-linger`.

## 3. Another machine

The server listens on this machine only. Put it on a **private** network, with encryption, and never on the open internet: for example `tailscale serve --bg --https=443 http://127.0.0.1:7440`. Then add this to `hub.yaml` on the server, under the `services:` and `nodes:` that are already there, and keep your first machine:

```yaml
services:
  hub:
    url: https://my-server.example.ts.net # what machines use
    listen: 127.0.0.1:7440
nodes:
  desktop:
    os: windows
    harnesses:
      codex: { bin: codex.exe, home: "%USERPROFILE%\\.codex" }
```

On Linux write `~/.codex`: `~` is the home folder of the machine it stands under, not the server's.

Restart the server, run `hub admin enroll desktop`, and run the command it prints on the other machine, then `hub agent install --now` there. [deploy/README.md](../deploy/README.md) has the Windows steps, updates and small machines.

## 4. Sending work

Add what may be sent where, and restart the server:

```yaml
targets:
  laptop:claude:
    note: Claude Code on this machine
rules:
  dispatch_matrix:
    laptop: ["laptop:*"] # who may send where: node name, then "node:agent" patterns
  max_runs_per_hour: 30
health:
  canary: false # the default, true, makes one tiny model call per target every 6 hours
```

```sh
hub targets
hub d --to laptop:claude --profile read --path ~/code/app --authorize-paths --check "Which tests are slowest?"
hub d --to laptop:claude --profile read --path ~/code/app --authorize-paths --wait "Which tests are slowest?"
```

The first line starts no model. It says whether the run could start and how firmly it would be kept to its folder, which depends on the agent and the system. The second starts a real agent with that machine's login and uses its quota. `--profile read` can't edit files. A machine that is off gets the job when it comes back.

## 5. Search by meaning, and ask

Both send text to the provider you name: embeddings send every session's text, ask sends the question and the excerpts it uses. Decide whether that is all right first.

```yaml
secrets:
  env_files: [~/.config/hub/keys.env] # KEY=value lines, readable by you only
embed:
  provider: openai-compatible
  base_url: https://gateway.example/v1 # Hub calls <base_url>/embeddings
  model: <an embedding model it offers>
  dims: 1024 # how many numbers that model returns per text; if it is wrong, the log says what to write
  key_env: GATEWAY_KEY
ask:
  models:
    - name: answers
      base_url: https://gateway.example/v1 # Hub calls <base_url>/chat/completions
      model: <a chat model it offers>
      key_env: GATEWAY_KEY
model_hosts: [gateway.example] # nothing is sent to a model anywhere else
```

One gateway for both is only an example: they can have different addresses and keys, `ask` can list several models as backups for each other, and `embed` also takes `provider: gemini` with `dims` and `key_env`. `ask` works without `embed`, on keyword search. After a restart `hub models check` tries each of them, and `hub status` shows how much has been embedded and which model answers.

**Pick the embedding model before the first start.** Two models' vectors can't be compared, so another one later finds nothing of what this one stored, until that is embedded again. The stored ones are kept. And set `embed.min_score` once some sessions are in: every model scores differently, and without it weak matches are never held back. To see scores, try `hub search --min-score 0.3 "…"`; `hub embed eval` suggests a value once you've written about 20 test questions. Both are explained in [embedding-migration.md](embedding-migration.md#on-a-gateway).

```sh
hub ask "what did we decide about the loader?"
```

An answer can be wrong. Open what it cites before you rely on it.

## 6. Several people

Start with two or three people and one harmless project. Read [team.md](team.md) together first, above all what it doesn't protect: **whoever runs the server can read everything**, and until the block is there every enrolled machine with the search scope can too. So add the block before a second person's machine is enrolled.

```yaml
team:
  people:
    ana: { nodes: [laptop] }
    ben: { nodes: [desktop] }
```

Sessions stored before the block was there are known only by their last project. Look through the older ones before you share a project, and hide those that also did private work (`hub team hide <session_id>`).

Every machine has to be listed under `nodes:` as well. Restart the server; its log says how many people it knows and which machines belong to nobody. Enroll Ben's machine with only what sharing and reading need: `hub admin enroll desktop --scopes ingest,search`. Then, on Ana's machine:

```sh
hub team                                            # who you are here, what is shared
hub team share app --with ben --level full          # says what that covers, and changes nothing
hub team share app --with ben --level full --yes
hub team reads                                      # who has read your sessions
```

Ben can now search, ask about and read that project. He can't run anything on Ana's machine. Questions to `hub ask` go on the server's keys, whoever asks them.

**Files between people** are off until you add `approvals: pin` under `team:` and restart. After that:

```sh
hub admin team-code ana         # on the server: a code for Ana, for one use within an hour
hub team pin                    # Ana, in a terminal of her own: she picks a PIN and tells no agent
hub files ask ana --what "the March report" --why "I'm fixing its chart"   # Ben, or his agent
hub files requests              # each of them: what is waiting for a yes, and the command for it
```

Ben needs a PIN too. Nothing leaves Ana's machine before her PIN, and nothing lands on Ben's before his. [team.md](team.md#files-between-people) goes through it step by step.

## Taking it away again

Stop the two commands, or run `systemctl --user disable --now hub-server hub-agent` if you installed them. Then delete what you no longer want:

- `~/.config/hub` and `~/.local/share/hub`: settings, and everything that was collected
- `~/hub-work`: folders of jobs, which may hold work you want to keep
- `~/.local/bin/hub`, and `hub-server.service` and `hub-agent.service` in `~/.config/systemd/user`
- the `hub` folder in your agents' skills folders, if you let it in

The folder with this repository can go too. Your agents' own session files are never changed.
