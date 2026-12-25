import {expect,test} from "bun:test";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openDb,migrate} from "../src/server/db.ts";
import {MIGRATIONS} from "../src/server/migrations.ts";
import {run} from "../src/cli/admin.ts";
test("local grant preserves existing scopes and token, refuses wrong worker",()=>{
 const dir=mkdtempSync(join(tmpdir(), "hub-service-admin-")); const db=openDb(`${dir}/hub.sqlite`);migrate(db,MIGRATIONS);
 db.query("INSERT INTO nodes(name,os,token_hash,scopes) VALUES ('library','linux','hash','search,dispatch')").run();
 const config=`${dir}/hub.yaml`;writeFileSync(config,`version: 1\nservices:\n  hub: {url: 'http://localhost', listen: '127.0.0.1:7440'}\nauth: {enroll_code_ttl_minutes: 10, online_after_seconds: 60}\nnodes:\n  library: {os: linux, harnesses: {}}\n  other: {os: linux, harnesses: {}}\nservice_targets:\n  'library:corpus': {worker: library}\n`);
 try {
  expect(run(['service-scopes','library','--service','library:corpus','--config',config,'--data',dir])).toBe(0);
  expect(run(['service-scopes','library','--service','library:corpus','--config',config,'--data',dir])).toBe(0);
  expect(db.query("SELECT token_hash,scopes FROM nodes WHERE name='library'").get()).toEqual({token_hash:'hash',scopes:'search,dispatch,service:library:corpus:claim,service:library:corpus:respond'});
  expect(run(['service-scopes','other','--service','library:corpus','--config',config,'--data',dir])).toBe(2);
 } finally {db.close();rmSync(dir,{recursive:true});}
});
