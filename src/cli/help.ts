export const USAGE = `hub - one command to ask about, and delegate to, any agent on any machine

Usage: hub <verb> [options]

Verbs:
  version                    print the version
  server                     run the hub server
  server install             install the systemd unit (linux only)
  agent                      run the hub agent (every node)
  agent install              install the agent as a service/task
  update [--check]           install the hub server's build here, restart the agent on it
  agent scan                 dry-run size a node's sessions before backfill (no network)
  enroll                     exchange a one-time code for a node token
  status                     show enrolled nodes and ingest sources
  status-mcp                 stdio MCP server with live machine status (Claude desktop app)
  ask "<question>"           a cited answer from every machine's sessions
  search "<query>"           search across every machine's sessions
  show <session_id>[@seq]    show a session, optionally around a seq
  d [--to <node:harness>] "<prompt>"
                             run a prompt on another machine/harness (alias: delegate);
                             without --to the router picks, or asks when unsure
  route "<task>"             where the router would send a task, and why (dry run)
  runs [list|show|wait|cancel|reply|dropped|relaunch|dismiss]
                             dispatched runs, and the ones that waited too long
  service                    dispatch to a polling service, show/wait for its response
  files                      send files (they arrive automatically) or use the shared file library
  targets                    where hub d can send work (models, limits, fallbacks)
  health [run [<node>]]      whether each target still works (scheduled canary checks)
  team [share|unshare|hide|sessions|reads|pin]
                             who sees whose sessions, when several people share this hub
  claude-token [set|status|clear]
                             this machine's year-long Claude login for the runs hub starts
  quota [set|clear <pool>]   usage limits per account; limited pools use fallbacks
  report [--since 7d]        how the hub was used: runs, errors, routing, lookups, notes
  unfinished                 what is still open: questions, blocked runs, uncommitted edits, cloud PRs
  note "<text>" [--run <id>] record something about the hub worth fixing (note list: read them)
  review [--dry-run]         have an agent turn the week's usage into ranked frictions and fixes
  review install             run hub review weekly (systemd user timer)
  models [check]             model roles and their ids; check: still listed by the provider? newer one?
  embed eval [--model <id>]  recall@k / MRR of semantic search on the fixed query set
  embed compare --model <id> does this embedding model still match the stored vectors?
  skill print [corpus-ask]   print a generated agent skill (hub by default)
  skills                     installed skill copies (status, refresh) and versioned skill sync
  admin enroll <node>        issue a one-time enroll code
  admin revoke <node>        revoke a node's token
  admin nodes                list enrolled nodes
  admin secrets scan         count keys and passwords stored unhidden (clean: replace them)
  config check [<path>]      validate hub.yaml
  help                       show this message

Run "hub <verb> --help" for verb-specific options.`;

export function printHelp(): void {
  console.log(USAGE);
}
