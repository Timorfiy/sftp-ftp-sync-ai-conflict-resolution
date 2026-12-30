'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {record,root,report}=require('./stage-run');
const {textReply}=require(path.join(root,'test/fixtures/mcpText'));
const Ajv=require('ajv');
const {randomUUID}=require('node:crypto');

async function guide(cell,client,reader='text',tag='main') {
  const ajv=new Ajv({strict:false,validateFormats:false});
  const tools=(await client.client.listTools()).tools;
  const manual=await fs.readFile(path.join(cell.info.extensionPath,'docs/mcp-tools.md'),'utf8');
  const pages=Array.from(manual.matchAll(/\x60{3}json[ \t]*\r?\n([\s\S]*?)\x60{3}/g),m=>JSON.parse(m[1]));
  const recipes=new Map(pages.flatMap((row,i)=>row.name?[[row.name,{request:row.arguments,reply:pages[i+1]}]]:[]));
  const runtime=new Map();
  for(const tool of tools) {
    const validate=ajv.compile(tool.inputSchema);
    const item=recipes.get(tool.name);
    assert(item&&validate(item.request),'Invalid reference '+tool.name);
    runtime.set(tool.name,validate);
  }
  assert.equal(recipes.size,36);
  assert.equal(tools.length,36);
  record.toolsChecked=tools.length;
  record.calls??=[];
  const measured=Buffer.byteLength;
  record.initialBytes??={instructions:measured(client.client.getInstructions()),tools:measured(JSON.stringify(tools)),
    descriptions:measured(JSON.stringify(tools.map(t=>t.description)))};
  async function run(name,args={},options={}){
    const sample=recipes.get(name);
    assert(sample,'Missing recipe '+name);
    const input={};
    for(const [key,value] of Object.entries(sample.request)) {
      if(Object.hasOwn(args,key))input[key]=args[key];
      else if(key==='requestId')input[key]=randomUUID();
      else if(['timeoutSeconds','offset','limit','maxBytes'].includes(key))input[key]=value;
    }
    Object.assign(input,args);
    for(const k of Object.keys(input))if(input[k]===undefined)delete input[k];
    if(options.useAllArgs)for(const [k,v] of Object.entries(sample.request))if(!Object.hasOwn(input,k))input[k]=v;
    assert(runtime.get(name)(input),'Schema rejected '+name);
    assert(!/DEMO_BUCKET|LOCAL_SESSION|REMOTE_SESSION|10000000-0000-4000-8000/.test(JSON.stringify(input)),'Placeholder in live call '+name);
    const t=performance.now();
    const response=await client.call(name,input,options.client);
    const structured=response.structuredContent;
    const parsed=textReply(response.content);
    assert(JSON.stringify(parsed)===JSON.stringify(structured)||require('node:util').isDeepStrictEqual(parsed,structured),'Mismatched MCP text data '+name);
    const data=reader==='text'?parsed:structured;
    assert.equal(response.isError===true,data.ok===false&&data.terminal!==false,'isError '+name);
    const event={tag,reader,name,ms:Math.round((performance.now()-t)*100)/100,ok:data.ok,terminal:data.terminal,status:data.status||data.result?.status,
      code:data.error?.code,timedOut:data.timedOut,partial:data.partial||data.result?.partial||undefined,
      blocks:response.content.length,requestBytes:measured(JSON.stringify(input)),resultBytes:measured(JSON.stringify(data))};
    record.calls.push(event);
    if(options.mayFail!==true&&!data.ok&&data.terminal!==false) {
      await report('Rejected '+name+' · '+data.error?.code);
      throw Error(name+' rejected '+(data.error?.code||data.status||data.files?.[0]?.status));
    }
    return data;
  }
  return {...client,run,recipes};
}
module.exports={guide};
