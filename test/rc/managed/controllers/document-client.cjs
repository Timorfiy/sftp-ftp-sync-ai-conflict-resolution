'use strict';
// A thin interface to one running MCP client, usable without an IDE plugin.
// Usage: node client.cjs tools/list, or JSON on stdin to node client.cjs tools/call
const fs=require('node:fs');
const path=require('node:path');
(async()=>{
 const op=process.argv[2];
 if(!['tools/list','tools/call','initialize'].includes(op))throw Error('Use initialize, tools/list or tools/call.');
 const params=op==='tools/call'?JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF/,'')):{};
 const route=JSON.parse(fs.readFileSync(path.join(__dirname,'private-session.json'),'utf8'));
 if(!Number.isInteger(route.port))throw Error('Invalid local profile.');
 const response=await fetch('http://127.0.0.1:'+route.port+'/mcp',{method:'POST',
  headers:{Authorization:'Bearer '+route.id,'content-type':'application/json'},
  body:JSON.stringify({method:op,params}),signal:AbortSignal.timeout(140000)});
 if(!response.ok)throw Error('MCP request failed, status '+response.status);
 console.log(await response.text());
})().catch(error=>{console.error(error.message.slice(0,125));process.exitCode=1;});
