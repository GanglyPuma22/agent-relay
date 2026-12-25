import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from '../src/server/http.ts';
import { openDb, migrate } from '../src/server/db.ts';
import { MIGRATIONS } from '../src/server/migrations.ts';
import { createEnrollCode } from '../src/server/admin.ts';
import { runJobLoop } from '../src/agent/jobs.ts';
import { loadSkillWorkerConfig } from '../src/agent/skill-ops.ts';
import type { HubConfig } from '../src/config/schema.ts';
import type { RunReporter } from '../src/agent/exec/supervisor.ts';

const repo=process.env.HUB_TEST_SKILLS_REPO;
test.skipIf(!repo)('real controller -> server -> agent -> worker, capture/apply/replay/rollback', async()=>{
 const base=mkdtempSync(join(tmpdir(),'hub-skill-integration-'));
 const root=join(base,'skills'); mkdirSync(root);
 mkdirSync(join(root,'unrelated'));writeFileSync(join(root,'unrelated','SKILL.md'),'keep');
 const source=join(base,'source');mkdirSync(join(source,'sources','sample'),{recursive:true});
 writeFileSync(join(source,'sources','sample','SKILL.md'),'---\nname: sample\n---\nfixture\n');
 const dataDir=join(base,'agent');mkdirSync(dataDir);writeFileSync(join(dataDir,'config-cache.json'),'{}');
 const db=openDb(join(base,'hub.sqlite'));migrate(db,MIGRATIONS);
 const config:HubConfig={version:1,services:{hub:{url:'http://127.0.0.1:7440',listen:'127.0.0.1:7440'}},auth:{enroll_code_ttl_minutes:10,online_after_seconds:60},nodes:{controller:{os:'linux',harnesses:{}},fixture:{os:'linux',harnesses:{}}}};
 const server=createServer({db,config,configVersion:'test',distDir:base,port:0});
 const url=`http://127.0.0.1:${server.port}`;
 async function enroll(node:string,scopes:string[]){
  const {code}=createEnrollCode(db,node,scopes as never,10);
  const r=await fetch(url+'/v1/enroll',{method:'POST',body:JSON.stringify({code,os:'linux',hostname:node,agent_version:'test'})});return (await r.json() as {token:string}).token;
 }
 const token=await enroll('controller',['dispatch']);const agentToken=await enroll('fixture',['claim']);
 const worker=join(repo!,'tools','skill_sync_worker.py');
 const skillConfig=loadSkillWorkerConfig({HUB_SKILLS_WORKER:worker,HUB_SKILLS_ROOTS:JSON.stringify({'fixture:codex':root})});
 const controller=new AbortController();let launched=0;
 const loop=runJobLoop({dataDir,skillConfig,serverUrl:url,token:agentToken,signal:controller.signal,reporter:{} as RunReporter,now:Date.now,log:()=>{},launch:()=>{launched++;throw Error('must never launch model');},claimWaitS:1});
 async function command(argv:string[],env?:Record<string,string>){
  const p=Bun.spawn(argv,{env:{...process.env,...env},stdout:'pipe',stderr:'pipe'});
  const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
  if(code!==0)throw Error(`${argv[0]} failed ${code}: ${out} ${err}`);return out.trim();
 }
 try{
  await command(['git','init','-q',source]);await command(['git','-C',source,'config','user.email','test@example.invalid']);await command(['git','-C',source,'config','user.name','Test']);await command(['git','-C',source,'add','.']);await command(['git','-C',source,'commit','-qm','fixture']);
  const targets=join(base,'targets.json'),packages=join(base,'packages.json'),state=join(base,'controller-state');
  writeFileSync(targets,JSON.stringify({schema:'hub-skills-targets/v1',targets:{'fixture:codex':{transport:'hub',hub_target:'fixture:codex',root,selected:['writing']}}}));
  writeFileSync(packages,JSON.stringify({schema:'hub-skills-packages/v1',packages:{writing:{provenance:'fixture owner',redistribution:'owner-approved',skills:{sample:'sources/sample'}}}}));
  // Shell is only a test launcher; job transport itself never accepts or invokes shell text.
  const launcher=join(base,'hub');
  writeFileSync(launcher,`#!/bin/sh\nexec '${process.execPath}' '${resolve('src/bin.ts')}' "$@"\n`,{mode:0o700});
  const nodeDir=join(base,'node');mkdirSync(nodeDir);writeFileSync(join(nodeDir,'node.json'),JSON.stringify({node:'controller',token,server_url:url}));
  // Nodefile honors HUB_DATA_DIR.
  const env={HUB_URL:url,HUB_CONFIG_DIR:nodeDir,HUB_SKILLS_HUB:launcher};
  const cli=async(...args:string[])=>JSON.parse(await command(['python3',join(repo!,'tools','skill_sync.py'),'--repo',source,'--targets',targets,'--packages',packages,'--state',state,...args],env));
  const inventory=await cli('inventory','--to','fixture:codex');expect(inventory.status).toBe('complete');
  const plan=await cli('plan','--package','writing','--to','fixture:codex');
  const receipt=await cli('apply',plan.id);expect(receipt.kind).toBe('apply');
  expect(readFileSync(join(root,'sample','SKILL.md'),'utf8')).toContain('fixture');
  const replay=await cli('apply',plan.id);expect(replay.id).toBe(receipt.id);
  const candidate=await cli('promote','--from','fixture:codex','--skill','sample','--rights','owner-approved');expect(JSON.stringify(candidate)).toContain('sample');
  const history=await cli('history','--to','fixture:codex');expect(history.receipts).toHaveLength(1);
  const rollback=await cli('rollback',receipt.id);expect(rollback.kind).toBe('rollback');expect(existsSync(join(root,'sample'))).toBe(false);
  expect(readFileSync(join(root,'unrelated','SKILL.md'),'utf8')).toBe('keep');expect(launched).toBe(0);
 }finally{controller.abort();await loop;server.stop(true);db.close();rmSync(base,{recursive:true,force:true});}
},30000);
