import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { createServer } from "../src/server/http.ts";
import { sha256hex } from "../src/server/auth.ts";

function setup() {
  const db = openDb(":memory:"); migrate(db, MIGRATIONS);
  for (const [name, scopes] of Object.entries({ laptop: "dispatch,search", other: "dispatch,search", library: "search,dispatch,service:library:corpus:claim,service:library:corpus:respond", rogue: "search,dispatch,service:other:corpus:claim,service:other:corpus:respond" })) {
    db.query("INSERT INTO nodes(name,os,token_hash,scopes) VALUES (?, 'linux', ?, ?)").run(name,sha256hex(name),scopes);
  }
  const clock = {now: Date.now()};
  const server = createServer({ db, config: {version:1, services:{hub:{url:"http://localhost",listen:"127.0.0.1:0"}}, auth:{enroll_code_ttl_minutes:10,online_after_seconds:60}, nodes:{laptop:{os:"windows",harnesses:{claude:{}}}}, service_targets:{"library:corpus":{worker:"library"}} } as any, configVersion:"test",distDir:"/tmp",port:0,now:()=>clock.now });
  const call = async (node:string, method:string, path:string, body?:unknown) => fetch(`http://127.0.0.1:${server.port}${path}`,{method,headers:{authorization:`Bearer ${node}`},body:body===undefined?undefined:JSON.stringify(body)});
  const base = "/v1/services/library:corpus/requests";
  return {db,server,clock,call,base};
}

test("service round trip stays attached to laptop request and creates no run", async()=>{
  const {db,server,call,base} = setup();
  try {
    const created = await call("laptop","POST",base,{prompt:"synthetic question 1",environment:"claude",session_ref:"acceptance-1"});
    expect(created.status).toBe(201); const request = await created.json() as any;
    expect(request.requester_node).toBe("laptop"); expect(request.state).toBe("queued");
    expect((await call("other","GET",`${base}/${request.id}`)).status).toBe(403);
    expect((await call("rogue","GET",base)).status).toBe(403);
    const claimRes = await call("library","POST",`${base}/${request.id}/claim`); expect(claimRes.status).toBe(200);
    const claim = await claimRes.json() as any; expect(claim.claim_token).toBeString();
    expect((await call("library","POST",`${base}/${request.id}/claim`)).status).toBe(409);
    expect((await call("library","POST",`${base}/${request.id}/response`,{claim_token:"wrong",response:"bad"})).status).toBe(409);
    expect((await call("rogue","POST",`${base}/${request.id}/response`,{claim_token:claim.claim_token,response:"bad"})).status).toBe(403);
    expect((await call("library","POST",`${base}/${request.id}/response`,{claim_token:claim.claim_token,response:"synthetic test answer"})).status).toBe(200);
    const answer = await (await call("laptop","GET",`${base}/${request.id}`)).json() as any;
    expect(answer.response).toBe("synthetic test answer"); expect(answer.state).toBe("answered"); expect(answer.claim_token).toBeUndefined();
    expect((await call("library","POST",`${base}/${request.id}/delivered`)).status).toBe(403);
    const delivered = await (await call("laptop","POST",`${base}/${request.id}/delivered`)).json() as any; expect(delivered.state).toBe("delivered");
    expect(db.query("SELECT count(*) AS n FROM runs").get()).toEqual({n:0});
  } finally {server.stop(true);db.close();}
});

test("leases recover, stale claims cannot respond, requests expire and identity cannot be forged",async()=>{
  const {db,server,clock,call,base} = setup();
  try {
    expect((await call("laptop","POST",base,{prompt:"x",environment:"missing"})).status).toBe(400);
    expect((await call("laptop","POST",base,{prompt:"x",environment:"claude",requester_node:"other"})).status).toBe(400);
    const r = await (await call("laptop","POST",base,{prompt:"x",environment:"claude"})).json() as any;
    const old = await (await call("library","POST",`${base}/${r.id}/claim`)).json() as any;
    clock.now += 11*60_000;
    const queue = await (await call("library","GET",base)).json() as any; expect(queue.requests.map((x:any)=>x.id)).toContain(r.id);
    const fresh = await (await call("library","POST",`${base}/${r.id}/claim`)).json() as any;
    expect(fresh.claim_token).not.toBe(old.claim_token);
    expect((await call("library","POST",`${base}/${r.id}/response`,{claim_token:old.claim_token,response:"stale"})).status).toBe(409);
    clock.now += 25*60*60_000;
    const expired = await (await call("laptop","GET",`${base}/${r.id}`)).json() as any; expect(expired.state).toBe("expired");
    expect((await call("library","POST",`${base}/${r.id}/response`,{claim_token:fresh.claim_token,response:"late"})).status).toBe(409);
    expect((await call("library","GET","/v1/services/other:corpus/requests")).status).toBe(404);
  } finally {server.stop(true);db.close();}
});

test("service CLI dispatch and show share the ordinary node login",async()=>{
  const {db,server,call,base} = setup();
  const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs"); const dir=mkdtempSync(join(tmpdir(), "hub-service-cli-"));
  const env={...process.env,HUB_CONFIG_DIR:dir,HUB_URL:`http://127.0.0.1:${server.port}`,HUB_RUN_PROFILE:""};
  writeFileSync(`${dir}/node.json`,JSON.stringify({node:"laptop",token:"laptop",server_url:env.HUB_URL}));
  const cli=async(args:string[])=>{const p=Bun.spawn([process.execPath,"src/bin.ts",...args],{env,stdout:"pipe",stderr:"pipe"});const output=await new Response(p.stdout).text(); const err=await new Response(p.stderr).text();return {code:await p.exited,output,err};};
  try {
    const result=await cli(["d","--to","library:corpus","--environment","claude","--json","--","CLI synthetic question-1","--to=literal-prompt"]);
    expect(result.code).toBe(0); const r=JSON.parse(result.output); expect(r.state).toBe("queued");
    const claimed=await (await call("library","POST",`${base}/${r.id}/claim`)).json() as any;
    expect(claimed.prompt).toBe("CLI synthetic question-1 --to=literal-prompt");
    await call("library","POST",`${base}/${r.id}/response`,{claim_token:claimed.claim_token,response:"CLI test answer"});
    const picked=await cli(["service","wait","library:corpus",r.id,"--json","--timeout","1"]);
    expect(picked.code).toBe(0); expect(JSON.parse(picked.output).response).toBe("CLI test answer");
    expect((await (await call("laptop","GET",`${base}/${r.id}`)).json() as any).state).toBe("delivered");
  } finally {server.stop(true);db.close();rmSync(dir,{recursive:true});}
});

test("prototype property is not a registered environment and upload time cannot extend a lease",async()=>{
 const {db,server,clock,call,base}=setup();
 try {
  expect((await call("laptop","POST",base,{prompt:"x",environment:"constructor"})).status).toBe(400);
  const r=await (await call("laptop","POST",base,{prompt:"x",environment:"claude"})).json() as any;
  const claimed=await (await call("library","POST",`${base}/${r.id}/claim`)).json() as any;
  // Exercise the handler clock change during body decoding, not a wall-clock sleep.
  const {handleServiceRequest}=await import("../src/server/service-requests.ts");
  const req=new Request(`http://localhost${base}/${r.id}/response`,{method:"POST",headers:{authorization:"Bearer library"},body:"{}"});
  Object.defineProperty(req,"text",{value:async()=>{clock.now+=11*60_000;return JSON.stringify({claim_token:claimed.claim_token,response:"too late"});}});
  const ctx={db,now:()=>clock.now,config:{service_targets:{"library:corpus":{worker:"library"}}} as any};
  const result=await handleServiceRequest(req,"127.0.0.1",ctx,"library:corpus",r.id,"response");expect(result.response.status).toBe(409);
 } finally {server.stop(true);db.close();}
});
