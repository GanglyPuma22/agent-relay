import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, researchRefusal } from '../src/main.ts';

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

describe('hub skills', () => {
  test('help is available without a repo or network', async () => {
    expect(await main(['skills', '--help'])).toBe(0);
  });
  test('passes literal arguments to the configured portable controller', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'hub-skills-')); folders.push(repo);
    mkdirSync(join(repo, 'tools'));
    const output = join(repo, 'args.json');
    writeFileSync(join(repo, 'tools/skill_sync.py'), `import json,sys\njson.dump(sys.argv[1:],open(${JSON.stringify(output)},'w'))\n`);
    expect(await main(['skills', 'plan', '--package', 'writing', '--to', 'fixture:codex', '--repo', repo, '--state', join(repo, 'state with spaces'), '--json'])).toBe(0);
    const args = await Bun.file(output).json();
    expect(args).toEqual(['--repo', repo, '--state', join(repo, 'state with spaces'), '--json', 'plan', '--package', 'writing', '--to', 'fixture:codex']);
  });
  test('missing controller gives a bounded error, not a dispatch', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'hub-no-skills-')); folders.push(repo);
    expect(await main(['skills', 'inventory', '--repo', repo])).toBe(2);
  });
  test('research profile cannot invoke sync mutations or inventory', () => {
    expect(researchRefusal('skills', ['apply', 'id'], { HUB_RUN_PROFILE: 'research' })).toContain('refused');
    expect(researchRefusal('skills', ['inventory'], { HUB_RUN_PROFILE: 'research' })).toContain('refused');
  });
});
