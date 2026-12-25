/** Temporary inventory-only companion for older agents. Same adapters, no work claims,
 * cursors, transcripts, titles, paths, quota, triggers, or transcript backfill. */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { configDir, dataDir } from "../src/shared/paths.ts";
import { harnessHomesFromConfig } from "../src/agent/ingest.ts";
import { newDiscoveryState, discoveryTick } from "../src/agent/inventory.ts";
import { claudeAdapter } from "../src/agent/sources/claude.ts";
import { codexAdapter } from "../src/agent/sources/codex.ts";
import { antigravityAdapter } from "../src/agent/sources/antigravity.ts";
import { openclawAdapter } from "../src/agent/sources/openclaw.ts";
import { markdownAdapter } from "../src/agent/sources/markdown.ts";
import type {Harness, IngestSessionWire, IngestBatchRequest} from "../src/shared/api.ts";
import type {SourceAdapter} from "../src/agent/sources/types.ts";

const adapters:Record<Harness,SourceAdapter>={claude:claudeAdapter,codex:codexAdapter,
 antigravity:antigravityAdapter,openclaw:openclawAdapter,markdown:markdownAdapter};
const read=(file:string)=>JSON.parse(readFileSync(file,"utf8"));
type Session=Pick<IngestSessionWire,"native_id"|"kind"|"parent_id">;
type Progress=NonNullable<IngestBatchRequest["discovery"]>;
export function identity(s:IngestSessionWire): Session|undefined {
 if (!s.native_id || s.native_id.length>4096 || (s.parent_id?.length??0)>4096) return;
 // A fallback Claude subagent identifier can be an absolute path.
 if (/^(?:[a-z]:[\\/]|[\\/])/i.test(s.native_id)) return;
 return {native_id:s.native_id,kind:s.kind,...(s.parent_id?{parent_id:s.parent_id}:{})};
}
const cache=new Map<string, {stamp:string; result:{found: Map<string,Session>; progress: Progress}}>();
export async function scan(h:Harness,home:string){
 const root=h==="claude"?join(home,"projects"):h==="codex"?join(home,"sessions"):home;
 if (h==="openclaw"?!statSync(root).isFile():!statSync(root).isDirectory()) throw Error("root");
 const units=await adapters[h].discover(home,{dataDir:dataDir()});
 // Avoid rereading all project prefixes or Markdown bodies on every health update.
 const key=h+"|"+home;
 const stamp=(h==="markdown"||h==="claude")?Bun.hash(JSON.stringify(units.map(u=>{
   const f=statSync(u.path!);
   return [u.id,f.mtimeMs,f.size];
 }))).toString():"";
 const saved=cache.get(key);
 if(stamp && saved?.stamp===stamp)return saved.result;
 const state=newDiscoveryState(),found=new Map<string,Session>();
 let skipped=0;
 while(state.finishedAt===undefined){
   let received=false;
   await discoveryTick(h,units,home,state,Date.now(),async b=>{
     if(b.discovery?.error || b.events.length)throw Error("invalid batch");
     for(const s of b.sessions){
       const id=identity(s);
       if(!id)skipped++;
       else found.set(id.native_id,id);
     }
     received=true;
   },()=>{});
   if(!received)throw Error("discovery failed");
   if(state.processed%500===0)await Bun.sleep(5);
 }
 const unresolved=state.unresolved+skipped;
 const result={found,progress:{processed:state.processed,total:state.processed,unresolved,complete:unresolved===0}};
 if(stamp)cache.set(key,{stamp,result});
 return result;
}
export function batches(h:Harness,changes:Session[],progress:Progress){
 const result:IngestBatchRequest[]=[];
 for(let i=0;i<Math.max(1,changes.length);i+=80){
   result.push({harness:h,events:[],sessions:changes.slice(i,i+80),source_health:{state:"ok"},
     discovery:{...progress,complete:i+80>=changes.length && progress.complete}});
 }
 return result;
}
const prior=new Map<Harness, Map<string,Session>>();
async function run(){
 const [mode,expected,allowed]=process.argv.slice(2);
 if(!mode||!["--dry","--once","--serve"].includes(mode)||!expected||!allowed)throw Error("usage");
 const node=read(join(configDir(),"node.json"));
 const base=node.server_url.replace(/\/$/,"");
 if(node.node!==expected||base!==allowed||!node.token||!(base.startsWith("https://")||base==="http://127.0.0.1:7440"))throw Error("enrollment");
 const api=async(route:string,body?:IngestBatchRequest)=>{
    const res=await fetch(base+route,{redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{authorization:"Bearer "+node.token,"content-type":"application/json"},
      ...(body?{method:"POST",body:JSON.stringify(body)}:{})});
    if(!res.ok) throw Error("endpoint "+res.status);
    return await res.json() as any;
 };
 // The legacy server could treat discovery as normal ingestion. Check for the
 // inventory API before publishing. No session content is requested.
 const check=await fetch(base+"/v1/work/status",{method:"POST",headers:{authorization:"Bearer "+node.token,"content-type":"application/json"},body:'{"refs":[]}',redirect:"error",signal:AbortSignal.timeout(15000)});
 if(check.status!==200 && check.status!==403)throw Error("missing inventory support");
 await check.arrayBuffer();
 const cfg=await api("/v1/config");
 const homes=harnessHomesFromConfig(cfg);
 if(!cfg.node||!Object.keys(homes).length)throw Error("config");
 const summary:Record<string,unknown>={};
 let errors=0;
 for(const [key,home] of Object.entries(homes)){
   const h=key as Harness;
   let result;
   try{result=await scan(h,home)}
   catch{
     result={found:new Map<string,Session>(),progress:{processed:0,total:null,unresolved:0,complete:false,error:"Metadata source unavailable"}};
     errors++;
   }
   const {found,progress}=result;
   const before=prior.get(h);
   const delta=[...found.values()].filter(s=>{
      const old=before?.get(s.native_id);
      return !old||old.parent_id!==s.parent_id;
   });
   if(mode!=="--dry"){
     for(const batch of batches(h,delta,progress)){
       const receipt=await api("/v1/ingest",batch);
       if(receipt.rejected!==0)throw Error("batch rejected");
       if(!batch.discovery?.complete && delta.length>80)await Bun.sleep(80);
     }
     if(!("error" in progress))prior.set(h,found);
   }
   summary[h]={...progress,unique:found.size,changed:delta.length};
 }
 if(mode!=="--serve")console.log(JSON.stringify(summary));
 if(errors&&mode!=="--serve")process.exitCode=2;
}
if(import.meta.main){
 const daemon=process.argv[2]==="--serve";
 do{
   let failed=false;
   try{await run()}catch(e){
      const msg=(e as Error).message;
      console.error(/^(usage|enrollment|config|missing inventory support|endpoint [0-9]{3})$/.test(msg)?msg:"Metadata check failed");
      failed=true;
      if(!daemon)process.exitCode=1;
   }
   if(daemon)await Bun.sleep(failed?65000:40000);
 }while(daemon);
}
