'use strict';
const fs=require('node:fs'),path=require('node:path');
(async()=>{
 const name=process.argv[2],action=process.argv[3];
 if(!/^[a-z0-9-]+$/.test(name) ||
   (!['edit','finish','check','local','switch','stop','pending'].includes(action)&&!/^approve-[a-z_]+$/.test(action)))throw Error('Unknown action');
 const route=JSON.parse(fs.readFileSync(path.join(__dirname,'docqa',name,'owner.json'),'utf8'));
 const response=await fetch('http://127.0.0.1:'+route.port+'/owner',{method:'POST',
 headers:{Authorization:'Bearer '+route.id,'content-type':'application/json'},body:JSON.stringify({action}),signal:AbortSignal.timeout(100000)});
 console.log(await response.text());
})().catch(e=>{console.log('Owner control unavailable',e.code||e.message.slice(0,60));process.exitCode=1;});
