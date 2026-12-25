import { parseArgs } from "node:util";
import { api } from "../shared/client.ts";
import { readStdinText } from "../shared/stdin.ts";

const USAGE = `usage: hub service targets
       hub service dispatch <service> --environment <harness> [--session <ref>] [--run <id>] [--wait] [--timeout <seconds>] [--json] "<prompt>"|-
       hub service show|wait <service> <request-id> [--timeout <seconds>] [--json]
  Wait is bounded (default 30 seconds, maximum 1800); exit 3 means still pending.
  Example: hub d --to library:corpus --environment claude --wait "<question>"
  No agent run is spawned. Read the response using the requesting node's login.`;
interface RequestView {id:string; service:string; state:string; response:string|null}
export async function run(args:string[]):Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {console.log(USAGE);return 0;}
  try {
    const {values,positionals}=parseArgs({args,options:{environment:{type:"string"},session:{type:"string"},run:{type:"string"},wait:{type:"boolean"},timeout:{type:"string"},json:{type:"boolean"}},allowPositionals:true,strict:true});
    const [verb,service,...rest]=positionals;
    if (verb==="targets") {console.log(JSON.stringify(await api("GET","/v1/services"),null,2));return 0;}
    if (!["dispatch","show","wait"].includes(verb??"") || !service || !/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(service)) {console.error(USAGE);return 2;}
    const seconds=Number(values.timeout??30);
    if (!Number.isFinite(seconds) || seconds<0 || seconds>1800) throw Error("--timeout must be 0..1800 seconds");
    const base=`/v1/services/${service}/requests`;
    let request:RequestView;
    if (verb==="dispatch") {
      if (!values.environment) throw Error("--environment is required for service dispatch");
      const prompt=rest.join(" ")==="-" ? await readStdinText() : rest.join(" ");
      request=await api<RequestView>("POST",base,{prompt,environment:values.environment,session_ref:values.session,run_ref:values.run});
    } else {
      if (rest.length!==1 || !/^s[0-9a-f-]{36}$/.test(rest[0]!)) throw Error("expected a service request id");
      request=await api<RequestView>("GET",`${base}/${rest[0]}`);
    }
    if (verb==="wait" || values.wait) {
      const deadline=Date.now()+seconds*1000;
      while (!["answered","delivered","expired"].includes(request.state) && Date.now()<deadline) {
        await Bun.sleep(Math.min(1000,deadline-Date.now()));
        request=await api<RequestView>("GET",`${base}/${request.id}`);
      }
    }
    if (values.json) console.log(JSON.stringify(request,null,2));
    else {
      console.log(`${request.id} ${request.state} → ${service}`);
      if (request.response!==null) console.log(request.response);
      else console.log(`hub service wait ${service} ${request.id} --timeout 30`);
    }
    // A show/wait which actually outputs an answer acknowledges pickup, after stdout drains.
    if (request.state==="answered") {
      await new Promise<void>((resolve,reject)=>process.stdout.write("",err=>err?reject(err):resolve()));
      await api("POST",`${base}/${request.id}/delivered`);
    }
    return request.state==="expired" ? 1 : ((verb==="wait" || values.wait) && !request.response ? 3 : 0);
  } catch(err) {console.error(err instanceof Error?err.message:String(err));return 1;}
}
