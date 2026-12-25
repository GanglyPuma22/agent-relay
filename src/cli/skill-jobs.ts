import { api } from '../shared/client.ts';
import type { SkillOperationInput, SkillOperationResult, SkillOperationView } from '../shared/skill-ops.ts';
const MAX_BYTES = 32 * 1024 * 1024;
interface Deps {
  call: (method: string, path: string, body?: unknown) => Promise<unknown>;
  sleep: (ms: number) => Promise<unknown>;
  timeoutMs: number;
}
export async function executeSkillJob(input: SkillOperationInput, deps: Deps = {
  call: api, sleep: Bun.sleep, timeoutMs: 120_000,
}): Promise<SkillOperationResult> {
  const deadline = Date.now() + deps.timeoutMs;
  let view = await deps.call('POST', '/v1/skill-ops', input) as SkillOperationView;
  while (view.state === 'queued' || view.state === 'claimed') {
    if (Date.now() >= deadline) throw new Error(`skill operation ${input.id} is pending; reconcile with hub skills job get ${input.id}; no write was retried`);
    view = await deps.call('GET', `/v1/skill-ops/${encodeURIComponent(input.id)}`) as SkillOperationView;
    if (view.state === 'queued' || view.state === 'claimed') await deps.sleep(1000);
  }
  if (!view.response || typeof view.response.ok !== 'boolean') throw new Error(`skill operation ${input.id}: invalid terminal response`);
  return view.response;
}
export async function run(args: string[]): Promise<number> {
  try {
    if (args.length === 2 && args[0] === 'get') {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{7,99}$/.test(args[1]!)) throw new Error('invalid skill operation id');
      console.log(JSON.stringify(await api('GET', `/v1/skill-ops/${args[1]}`)));
      return 0;
    }
    if (args.length !== 1 || args[0] !== 'run') throw new Error('usage: hub skills job run < request.json | hub skills job get <id>');
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of Bun.stdin.stream()) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new Error('skill operation request exceeds 32 MiB');
      chunks.push(Buffer.from(chunk));
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SkillOperationInput;
    if (!input || !/^[A-Za-z0-9][A-Za-z0-9._-]{7,99}$/.test(input.id)) throw new Error('invalid skill operation id');
    const response = await executeSkillJob(input);
    console.log(JSON.stringify(response));
    return response.ok ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ok:false,error:(error as Error).message}));
    return 1;
  }
}
