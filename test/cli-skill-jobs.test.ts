import { expect, test } from 'bun:test';
import { executeSkillJob } from '../src/cli/skill-jobs.ts';
import type { SkillOperationInput } from '../src/shared/skill-ops.ts';
const input: SkillOperationInput = {id:'inventory-fixture',node:'fixture',target:'fixture:codex',action:'inventory',worker_digest:'a'.repeat(64),request:{protocol:'hub-skills-worker/v1',action:'inventory',root:'/tmp/fixture'}};
test('job waits on durable operation and returns worker response without dispatch', async () => {
 const calls: string[]=[];
 const reply=await executeSkillJob(input, {call:async (method,path,body)=>{calls.push(method+' '+path);return method==='POST'?{id:input.id,state:'queued'}:{id:input.id,state:'succeeded',response:{ok:true,result:{skills:[]}}};},sleep:async()=>{},timeoutMs:100});
 expect(reply).toEqual({ok:true,result:{skills:[]}});
 expect(calls).toEqual(['POST /v1/skill-ops','GET /v1/skill-ops/inventory-fixture']);
});
test('pending timeout keeps ID available for reconciliation; no resubmit',async()=>{
 let submissions=0;
 await expect(executeSkillJob(input,{call:async(method)=>{if(method==='POST')submissions++; return {id:input.id,state:'queued'};},sleep:async()=>{await Bun.sleep(2);},timeoutMs:1})).rejects.toThrow('inventory-fixture');
 expect(submissions).toBe(1);
});
test('existing terminal submission uses its response immediately',async()=>{
 const response={ok:false,error:'interrupted; inspect history',indeterminate:true};
 expect(await executeSkillJob(input,{call:async()=>({id:input.id,state:'failed',response}),sleep:async()=>{},timeoutMs:10})).toEqual(response);
});
