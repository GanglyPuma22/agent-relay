import { run as runJob } from './skill-jobs.ts';
import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DRIFT_STATES, managedSkillStatus, managedSkillsDisabled, refreshManagedSkills } from '../shared/managed-skills.ts';

const HELP = `usage: hub skills <status|refresh|inventory|plan|diff|apply|history|rollback|recover|promote> [options]

Generated skills (hub, corpus-ask; text from hub skill print), handled by hub itself:
  status [--json]                        each copy on this machine: current, stale (older hub),
                                        modified (hand-edited; overwritten next update, backed up once),
                                        missing, not_installed (HUB_MANAGED_SKILLS=existing), symlink, sync_owned.
                                        Exit 1 only for stale/modified/missing.
  refresh [--json]                       rewrite stale/modified/missing copies now. The agent and server
                                        do this on every start, so every deploy/update does it.
  Folders: local roots in the targets file (opted in: missing skills are created), plus
  ~/.claude/skills, ~/.codex/skills and ~/.openclaw/workspace/skills (only skills already there).
  Symlinked skills and skills the sync controller owns (.hub-skill-sync/ownership.json) are skipped.
  HUB_MANAGED_SKILLS=off turns all rewriting off, including refresh.

Explicit deterministic skill sync; never a background watcher or model dispatch.
Requires the reviewed agent-skills repository's tools/skill_sync.py and Python3. They aren't part of this repository.

  inventory [--to node:harness]          bounded configured-target observations
  plan --package writing --to node:harness [--revision <git-ref>]
                                        reviewable hash-pinned plan, no target writes
       [--replace skill=<current-digest>] explicitly review an unmanaged replacement
  diff <plan-id>                        complete-file diff against a pinned plan
  apply <plan-id>                       recheck, preserve preimages, journal, verify
  history [--to node:harness]           immutable per-target receipts
  rollback <receipt-id>                 restore only if content/ownership still match
  recover --to node:harness --acknowledge-stopped
                                        recover interrupted work without deleting preimages
  promote --from node:harness --skill <name> --rights owner-approved|licensed-approved
                                        candidate only: review/commit/select separately

Common options (before or after subcommand):
  --repo <path>       reviewed agent-skills repo (HUB_SKILLS_REPO or ~/agent-skills)
  --targets <path>    explicit per-target roots/opt-ins (HUB_SKILLS_TARGETS or ~/.config/hub/skills-targets.json)
  --state <path>      private plans/receipts (HUB_SKILLS_STATE or ~/.local/share/hub/skills)
  --packages <path>   package source/provenance config (default <repo>/sync/packages.json)
  --json             output is always JSON

  job run < request.json                 submit typed operation and await its durable result
  job get <operation-id>                 reconcile an existing operation without resubmitting

Local, Hub and SSH transports use explicit roots; SSH requires trusted host config and target Python3.
HUB_SKILLS_PYTHON overrides the controller's Python executable. Hub transport requires the skill-job server/agent version and destination-local opt-in.
Existing observations do not opt a harness in. Runtime discovery is reported separately as unverified.
`;

function runManaged(verb: 'status' | 'refresh', args: string[]): number {
  const json = args.includes('--json');
  if (args.some(a => a !== '--json')) { console.error(`usage: hub skills ${verb} [--json]`); return 2; }
  const NOTE: Record<string, string> = {
    modified: '  hand-edited: the next deploy/update overwrites it (backup kept)',
    stale: '  older hub text: rewritten on the next deploy/update',
    missing: '  not installed yet: installed on the next deploy/update',
    not_installed: '  not installed here: left alone (HUB_MANAGED_SKILLS=existing)',
    symlink: '  symlink: never replaced or written through',
    sync_owned: '  owned by the skill-sync controller: left to it',
  };
  if (verb === 'status') {
    const copies = managedSkillStatus({ examples: false });
    const modified = copies.filter(c => c.state === 'modified');
    if (json) console.log(JSON.stringify({ copies, overwrite_on_next_update: modified.map(c => c.path), automatic_refresh: !managedSkillsDisabled() }, null, 2));
    else if (!copies.length) console.log('no skills folders on this machine');
    else {
      for (const c of copies) console.log(`${c.state.padEnd(13)} ${c.path}${c.version ? `  (hub ${c.version})` : ''}${NOTE[c.state] ?? ''}`);
      if (modified.length) console.log(`\n${modified.length} hand-edited cop${modified.length === 1 ? 'y' : 'ies'} will be overwritten (backed up once): edit via hub skill print instead.`);
      if (managedSkillsDisabled()) console.log('HUB_MANAGED_SKILLS=off: the automatic rewrite is off.');
    }
    return copies.some(c => DRIFT_STATES.has(c.state)) ? 1 : 0;
  }
  if (managedSkillsDisabled()) { console.error('HUB_MANAGED_SKILLS=off: nothing rewritten'); return json ? (console.log(JSON.stringify({ results: [] })), 0) : 0; }
  const results = refreshManagedSkills({ examples: false });
  if (json) console.log(JSON.stringify({ results }, null, 2));
  else for (const r of results) console.log(`${(r.error ? 'failed' : r.action).padEnd(9)} ${r.path}${r.backup ? `  (hand-edited copy saved to ${r.backup})` : ''}${r.action === 'skipped' ? NOTE[r.state] : ''}${r.error ? `: ${r.error}` : ''}`);
  return results.some(r => r.error) ? 1 : 0;
}

export async function run(args: string[]): Promise<number> {
  if (args[0] === 'job') return runJob(args.slice(1));
  if (args[0] === 'status' || args[0] === 'refresh') return runManaged(args[0], args.slice(1));
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return 0;
  }
  if (!args.length) {
    console.error(HELP);
    return 2;
  }
  const common: string[] = [];
  const rest: string[] = [];
  let repo = process.env.HUB_SKILLS_REPO || join(homedir(), 'agent-skills');
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (['--repo', '--targets', '--state', '--packages'].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) { console.error(`${arg} requires a path`); return 2; }
      if (arg === '--repo') repo = value;
      else common.push(arg, value);
    } else if (arg === '--json') common.push(arg);
    else rest.push(arg);
  }
  if (!isAbsolute(repo)) { console.error('--repo must be an absolute path'); return 2; }
  const controller = join(repo, 'tools', 'skill_sync.py');
  if (!existsSync(controller)) {
    console.error(`skill sync controller is not installed at ${controller}; set --repo or HUB_SKILLS_REPO to the reviewed agent-skills checkout`);
    return 2;
  }
  const python = process.env.HUB_SKILLS_PYTHON || (platform() === 'win32' ? 'python' : 'python3');
  try {
    const child = Bun.spawn([python, controller, '--repo', repo, ...common, ...rest], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
    return await child.exited;
  } catch (error) {
    console.error(`skill sync controller unavailable: ${(error as Error).message}`);
    return 2;
  }
}
