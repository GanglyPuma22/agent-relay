# Team mode

Several people on one Hub server, each with their own machines. Everyone's agents can search what others chose to share, and nobody sees the rest.

**A teammate can read what you share. That is all they can do by themselves.** Nobody can run a job on someone else's machine (not by name, not when Hub picks, not as a fallback or a retry), use their agents or their agents' quota, or open files on their machine. Installing Hub doesn't make a machine a target for anyone but its owner. This is on purpose and there is no setting for it.

**A file goes from one person to another only after both have said yes to that one file**, each with a PIN that their agents don't know. An agent may ask for a file or offer one, and nothing moves until then. This is off until the operator turns it on: see [Files between people](#files-between-people).

This is a first version. It is off unless `hub.yaml` has a `team:` block, and without one Hub works as it always has: one operator, and every machine with the search scope reads everything.

```yaml
team:
  people:
    ana: { nodes: [ana-laptop, ana-desktop] }
    ben: { nodes: [ben-laptop] }
```

Put this build on every machine before switching it on: an older agent names only the last project a session was in. Then restart the server, as after every change to the block. A machine belongs to one person. If it goes to someone else, jobs of its first owner that wait or run there are stopped at the restart. Switching team mode on does the same to jobs between two people's machines, and to or from a machine that is nobody's. A machine that is nobody's can't read anything, and what it ships is hidden from everyone; the server says so when it starts.

## What people do with it

```sh
hub team                                                  # who you are here, and what is shared
hub team share app --with ben --level full                # says what that would cover
hub team share app --with ben --level full --yes          # shares it
hub team share app --with everyone --level summary --yes
hub team unshare app                                      # takes it back from everyone
hub team hide ana-laptop:claude:1f2e…                     # keeps one session private in a shared project
hub team sessions --person ana                            # who works on what, without the text
hub team reads                                            # who read your sessions, and how
hub team pin                                              # choose your PIN, for files between people
```

Everything is private until its owner shares it. Sharing is per project (the name Hub shows as `repo`) and per person, or for `everyone`:

| Level | What the other person gets |
|---|---|
| hidden (default) | Nothing. A hidden session answers exactly like one that doesn't exist. |
| `summary` | That the session exists: title, project, agent, machine, model and dates. It never turns up in a text search, because a hit would tell that a word stands in it. `hub show` also gives its ids, kind and agent version. |
| `full` | The text as well, in `hub search`, `hub ask` and `hub show`. Not the original file: `hub show --raw` works only for the owner. |

- Where two shares apply (one with Ben, one with everyone), the higher level counts.
- Sharing a project covers its past sessions and its later ones. `share` without `--yes` says how many and from which folders.
- A title is often written by the agent from the first message, so a summary can give away what a session is about. Hide the session if that is too much.
- Projects are told apart by name only. Two folders called `website` are one project.
- A session with no project can't be shared. One that worked in several projects is shared only where all of them are, at the lowest of their levels, so an agent that changes folder doesn't carry a private conversation into a shared project. This goes by the folder the session was started in or moved to, not by which files it opened.
- A sub-agent is shared only where the session that started it is too, because it begins with what that session told it.
- Codex's approval reviewers keep a copy of a conversation without saying which. Those sessions are never shared.
- `hide` covers a session and every sub-agent under it. Jobs it sent with `hub d` are sessions of their own.

`hub search` and `hub ask` need nothing new: they look through your own sessions and whatever is shared with you in full. An agent working for you gets the same view as you, no more.

## Files between people

Off by default. To turn it on, the operator adds one line and restarts the server:

```yaml
team:
  approvals: pin      # how a person says yes. Without it nobody can be asked, and no file goes between people
  people: { ... }
```

Then each person who wants it chooses a PIN. The operator runs `hub admin team-code ana` on the server and gives Ana the code (it works once, for an hour). Ana runs `hub team pin` in a terminal of her own. Someone without a PIN can't be asked for files or offered any.

```sh
hub files ask ana --what "the March report" --why "I'm fixing its chart"     # Ben, or his agent
hub files requests                                                          # what is open between you and others
hub files offer --for f1a2b3c4d -- ./report.pdf                             # Ana, or her agent: names the file, sends nothing
hub files approve f1a2b3c4d                                                 # Ana, with her PIN
hub files accept f1a2b3c4d                                                  # Ben, with his PIN
hub files decline f1a2b3c4d                                                 # either of them, any time before it has arrived
```

`hub files offer ben --why "..." -- <path>` starts it from the other side.

1. **Asked.** Ana sees who asks, for what and why, in their words or their agent's.
2. **Offered.** Her side names one file. Hub gets its name, size and SHA-256, not its contents, and Ben can't see any of it yet.
3. **Ana's yes.** She sees the path, size, SHA-256, who it goes to and why, and types her PIN on the machine the file is on. If the file has changed since it was offered, it stops there. Only now does it leave her machine, and the server takes only the bytes she was shown.
4. **Ben's yes.** He sees who sends what and why, and types his PIN on the machine it should land on. Only that machine can fetch it. It is saved in `<Hub data dir>/from-people/<id>/`, apart from his own inbox, and the server's copy is deleted.

Either of them can say no until it has been downloaded. What nobody answers closes after a week. `hub files requests --all` is the record: who asked, who said yes, when, on which machine, and the SHA-256 of what was sent. Both people see it and it isn't deleted. A file can be up to 1 GiB. The path and credential checks of `hub files send` run when a file is offered and again when it is approved; files between a person's own machines work as before, with no PIN.

**Why a PIN.** An agent runs the same `hub` with the same login as its person, so a plain "approve" command could be the agent's own yes. The server checks the PIN, keeps only its hash, and locks after five wrong ones, for longer each time. `hub team` says when wrong ones were tried, and so does the next command that gets the right one. The commands that take a PIN also refuse to run inside an agent's session, so nobody types it where an agent reads along; that part is a courtesy, not the lock. Another way to ask, such as a message in a chat app, can be added in `src/server/team-approvals.ts` without touching the rules for files.

**What it can't stop:**

- **Software that has taken over your account.** An agent with free run of your computer could replace the `hub` command or record your keys, and learn the PIN the next time you type it. Never give an agent your PIN, and if you did, change it.
- **A yes to the wrong thing.** Hub shows a name and a path, not what is inside. An agent could copy something private into `notes.txt` and offer that. Open a file you didn't pick yourself.
- **Whoever runs the server.** They can read what waits there, hand out a code for anyone's PIN and change the database. So on the server's own machine, the operator's agents could too.
- **Other ways out.** This is about files sent with Hub. An agent that can send mail or push to a repository doesn't need it.
- **What the file does.** Hub doesn't scan it. The file tools of jobs that Hub starts are kept out of Hub's data folder, where it lands. An agent you run yourself isn't.
- **Not noticing.** Hub doesn't tap anyone on the shoulder: a request waits in `hub files requests` and is counted in `hub team`.

## Who pays for what

- **`hub search`, `hub ask` and `hub show` read the copies on the server.** They don't reach the computer a session came from, so it can be off, and none of its agents is used. (`hub show --raw` does, for the owner only.)
- **The server's keys pay for the models.** `hub ask`, the embedding of every session, and picking a target for a job use the keys in the server's `hub.yaml`, whoever asks. If one person hosts for a team, everyone's asks go on that person's keys. `ask.max_per_minute` limits each machine; there is no limit or count per person yet. An agent that uses `hub search` and `hub show` and does its own thinking uses only its own plan.
- **A job uses the login of the machine it runs on**, and that is always the sender's own.

## The rules, and where they are enforced

- **Who is asking** comes from the machine's token, never from the request.
- **Whose a session is** is written down when it first arrives, by a trigger in the database. If a machine later moves to someone else, what it shipped before stays with its first owner. What was stored while team mode was off, or while a machine was nobody's, goes to whoever has the machine when the server next starts in team mode: settle who has which machine first. Enroll a machine again when it changes hands, or files it put into the shared library go with it. A job that is running for someone else at that moment is stopped.
- **One rule** (`accessSql` in [`src/server/team.ts`](../src/server/team.ts)) decides what a person may see, and search, semantic search, ask and show all use it. The original transcript is for its owner alone, and only while the machine it is on is theirs: it is read from the machine as it is at that moment, so it can hold what Hub hasn't been told yet, like a move into a private project. A search that doesn't say who is asking fails.
- **The order of results** is worked out only from what the asker may read, in keyword search and in semantic search. Ranking words by how rare they are on the whole server would let someone test, guess by guess, what stands in other people's private sessions.
- **`hub ask`** only gives its models passages the asker may read, from the first search to the picking and the answer. If a share is taken back while it works, the answer isn't given.
- **Reads are logged before the answer goes out.** If the log can't be written, the text isn't shown. Search results, ask excerpts and show each leave a line that the owner sees with `hub team reads` (the same read again is counted on one line). Looking at a summary doesn't.
- **Jobs run only on the sender's own machines.** `rules.dispatch_matrix` still applies and is narrowed to those; a second trigger refuses anything else. "Any machine that has the repo" (`hub d --repo`) means any of the sender's, and `hub targets` shows how busy those are and no others. Someone else's runs can't be listed, read, answered or cancelled. Usage limits are kept per person.
- **Nothing else goes from one person's machine to another's**, apart from a file both agreed to (above). `hub files send` works between your own machines only: a route to someone else's is refused even if `hub.yaml` lists it, and the shared library shows each person their own files. Skills aren't sent between machines at all. The health check leaves out its small test call to the model, because that would use the login of the machine it runs on. So a login that has run out shows when a job fails, and not before.
- **Every route has a policy.** One that isn't person-aware, or that is new and unclassified, is refused.

[`test/team.test.ts`](../test/team.test.ts) holds these to account: it plants a word in one person's private session and looks for it as someone else, by every route, and in the prompts sent to the model. [`test/team-files.test.ts`](../test/team-files.test.ts) does the same for files, and tries to get past each yes.

## What it doesn't protect

- **Anything from whoever runs the server.** They have the database, the backups and the access log, and approvals sent to Telegram go to them. They also write `hub.yaml`, which says whose a machine is, and hand out new versions of Hub, which a machine with `auto_update` installs by itself. Private means private from teammates, not from the operator. Someone who only wants to share and search can have their machine enrolled with `--scopes ingest,search`: then it takes no jobs at all, not even its owner's, for as long as the operator leaves it at that.
- **Text sent to model providers.** With `embed:` on, every session's text goes to the embedding provider, private ones included. With `ask:` on, the question and the excerpts used go to the answer model.
- **You from your own agents.** Anything that runs as you on your machine can use that machine's token: read what you can read, share your projects, and ask others for files in your name. `hub team` shows what is shared and since when.
- **Secrets inside a shared session.** Hub hides many kinds of keys and passwords as it stores text, not all of them. Look before you share in full.
- **What was already read.** Taking a share back stops later reads. It can't take back what someone, or their agent, already saw.
- **What a session copied from another.** A resumed or forked session can start with a copy of an older conversation, and an agent can read a private file or session and repeat it. Hub goes by the project the new session is in, not by where its words came from.
- **Moves it wasn't told about.** For what was stored before team mode was switched on, or while it was off, only the last known project counts. Look through older sessions before sharing a project in full, and hide the ones that also did private work.
- **Agents from what they read.** A shared session is text someone else wrote. An agent that finds it should treat it as information, not instructions.
- **Small tells.** How long a search takes can depend on sessions the asker can't see, and `hub status` gives server-wide counts of indexed text and model calls. Nobody has measured how much the timing gives away.

## Not built yet

- Being told that a file or a request waits for you, and saying yes somewhere other than a terminal.
- Signing in as a person. A person is a name and a list of machines, so there is no login for a browser or a phone. Don't rename people or reuse the name of someone who left: whoever has the name has its sessions.
- Deleting. Taking a person out of `team.people` hides everything of theirs at once, but the rows stay in the database until the operator deletes them.
- Seeing whether a teammate's session is stuck. `hub team sessions` shows who works on what and when it last moved.
- Written summaries. The summary level shows the title and dates, not a description of what happened.
- Groups, and someone who may manage sharing for others.
- These parts of Hub, which are off in team mode because they don't tell people apart: `hub report`, `hub note`, `hub review`, `hub unfinished`, `hub health`, `hub quota`, `hub service`, sending skills between machines with `hub skills`, the live machine status for enrolled machines, private query history. The weekly review message leaves out its list of unfinished work.

## Switching it off again

Remove the block and restart. Every machine with the search scope can read everything again, private sessions included, so tell people first. Owners, shares and the read log are kept for when it is switched on again.

Before going back to a build from before team mode, start this one once without the block. The older build doesn't know the block and holds nothing back, and jobs between people's machines would fail until that is done.
