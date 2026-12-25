import {test,expect} from "bun:test";
import {identity,scan,batches} from "../scripts/inventory-report.ts";
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
test("identity never transmits title, raw path, events or absolute fallback ids",()=>{
  expect(identity({native_id:"id",kind:"main",title:"hello",cwd:"/home/a",raw_ref:"/tmp/test"})).toEqual({kind:"main",native_id:"id"});
  for(const native_id of ["/abc","C:\\abc",""]) expect(identity({native_id,kind:"main"})).toBeUndefined();
});
test("a scan is complete only on final acknowledgment, including unchanged scans",()=>{
  const p={processed:161,total:161,unresolved:0,complete:true};
  const out=batches("codex",Array.from({length:161},(_,i)=>({native_id:String(i),kind:"main"})),p);
  expect(out.map(b=>[b.sessions.length,b.discovery?.complete,b.events.length])).toEqual([[80,false,0],[80,false,0],[1,true,0]]);
  expect(batches("codex",[],p)[0]?.discovery?.complete).toBe(true);
});
test("local Claude project and child discovered without running via Hub, change does not reuse old snapshot",async()=>{
 const root=mkdtempSync(join(tmpdir(),"fleet-coverage-"));
 try{
  await expect(scan("claude",root)).rejects.toThrow();
  const project=join(root,"projects","test");
  const dir=join(project,"p","subagents");
  mkdirSync(dir,{recursive:true});
  const row={type:"user",sessionId:"p",message:{content:"private"}};
  writeFileSync(join(project,"p.jsonl"),JSON.stringify(row)+"\n");
  expect((await scan("claude",root)).found.size).toBe(1);
  writeFileSync(join(dir,"agent-abc.jsonl"),JSON.stringify({...row,agentId:"abc"})+"\n");
  const s=await scan("claude",root);
  expect(s.found.get("abc")).toEqual({native_id:"abc",kind:"subagent",parent_id:"p"});
  expect(s.progress.complete).toBe(true);
  const large=join(project,"large.jsonl");
  const padded=(size:number)=>JSON.stringify({type:"settings",blob:"x".repeat(size)})+"\n"+JSON.stringify({...row,sessionId:"long"})+"\n";
  writeFileSync(large,padded(70000));
  expect((await scan("claude",root)).found.has("long")).toBe(true);
  writeFileSync(large,padded(270000));
  expect((await scan("claude",root)).found.has("long")).toBe(false);
  writeFileSync(join(project,"new.jsonl"),"");
  expect((await scan("claude",root)).progress.complete).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true})}
});
