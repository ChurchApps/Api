// Run in two separate Lambdas. The outside function can only invoke its peer.
// The VPC function can only request fixed scenarios from the temporary demo host.
const assert = require("node:assert/strict");
const widths = {login:3, selectChurch:2, people:1, checkin:2, giving:2, lesson:8};
const order = Object.keys(widths);
async function read(name, step) {
  const r=await fetch("http://"+process.env.WORKER_IP+":8080/bench/"+name+"/"+step, {
    headers:{"x-lab-church-id":"LAB00000001"}, redirect:"error", signal:AbortSignal.timeout(5000)
  });
  assert(r.ok);
  return r.json();
}
async function serial(n, get) {
  const rows=[];
  for(let i=0;i<n;i++) rows.push(await get(i));
  return rows;
}
exports.handler=async ({name, path, step, concurrency})=>{
  assert(order.includes(name));
  const width=widths[name];
  if(process.env.WORKER_IP) {
    const start=performance.now();
    if(path==="relay") {
      assert(Number.isInteger(step)&&step>=0&&step<width);
      return read(name,step);
    }
    assert(path==="local" || path==="direct");
    const data=path==="local" ? await read(name,"all") : await serial(width,i=>read(name,i));
    return {data,ms:performance.now()-start};
  }
  assert([1,8,20].includes(concurrency));
  const {LambdaClient,InvokeCommand}=require("@aws-sdk/client-lambda");
  const client=new LambdaClient({maxAttempts:1});
  const invoke=async (path,step)=>{
    const res=await client.send(new InvokeCommand({FunctionName:process.env.TARGET,Payload:Buffer.from(JSON.stringify({name,path,step}))}));
    assert(!res.FunctionError);
    return JSON.parse(Buffer.from(res.Payload).toString());
  };
  const sample=await invoke("local");
  assert(sample.data.length===width && sample.data.every(rows=>rows.length));
  const results=[];
  for(const mode of ["relay","direct","local"]){
    const durations=[],total=[];
    const one=async (record)=>{
      const start=performance.now();
      const reply=mode==="relay" ? {data:await serial(width,i=>invoke(mode,i))} : await invoke(mode);
      const elapsed=performance.now()-start;
      assert.deepEqual(reply.data,sample.data);
      if(record){durations.push(reply.ms??elapsed); total.push(elapsed);}
    };
    await Promise.all(Array.from({length:concurrency},()=>one(false)));
    await Promise.all(Array.from({length:concurrency},async()=>{
      for(let n=0;n<Math.ceil(20/concurrency);n++)await one(true);
    }));
    const pct=(list,p)=>Math.round(100*list.sort((a,b)=>a-b)[Math.ceil(p*list.length)-1])/100;
    results.push({name,mode,width,concurrency,n:durations.length,p50:pct(durations,.5),p95:pct(durations,.95),outer95:pct(total,.95)});
  }
  client.destroy();
  return results;
};
