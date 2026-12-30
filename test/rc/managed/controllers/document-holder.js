'use strict';
const {record,cellSetup,waitFor,sleep,write,lab,screenshot,text,sha256,Installed,editor,dir,session,evidence,start,choose,ui}=require('./stage-run');
const {policy,sshPolicy,keyFor,login}=require('./installed-mcp');
const {setRemote,remoteLogin,setting,remoteDigest,encoded,input}=require('./installed-remote');
const {addDatabase}=require('./installed-db');
const {seedFiles,grant}=require('./installed-b');

const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID,randomBytes}=require('node:crypto');
const http=require('node:http');
const {performance}=require('node:perf_hooks');
const name=process.argv[4],task=process.argv[5],channel=process.argv[6]||'external';
assert(/^[a-z0-9-]{1,60}$/.test(name)&&['config','remote','merge'].includes(task));
assert(['builtin','external'].includes(channel));
assert.equal(editor,'vscode');
const docroot=path.join(__dirname,'docqa',name), runner=path.join(docroot,'reader');
const cell=new Installed('vscode',dir);
const ownerId=randomBytes(32).toString('hex'),agentId=randomBytes(32).toString('hex');
const bytes=v=>Buffer.byteLength(JSON.stringify(v));
let sdk,server,base,fixture,expected,docs,original,protocol,verified=false;
const pending=new Set();
const evidenceItem={name,task,channel,session};
Object.assign(record,evidenceItem,{actions:[],interactions:[],calls:[]});

async function builtIn(){
 await sleep(900);
 const job=await cell.start('workbench.mcp.startServer',['*',{waitForLiveTools:true}]);
 const found=await waitFor(async()=>{
  const tools=await cell.probe({op:'tools'});
  const first=tools.find(t=>t.name.endsWith('conflicts_workspaces'));
  if(first&&tools.filter(t=>t.name.startsWith(first.name.slice(0,-'conflicts_workspaces'.length))).length===36)return true;
  await cell.cdp.click('Start').catch(()=>{});return false;
 },'register editor provider',30000);
 assert(found);
 record.mcpBuiltIn=await cell.probe({op:'job',id:job.id});
 assert.equal((await cell.probe({op:'lmCall'})).length,36);
}
async function request(method,params) {
 if(method==='initialize') {
    return {serverInfo:{name:'sftp-sync-ai-conflicts',version:record.installation.productVersion},
      instructions:sdk.client.getInstructions()};
 }
 if(method==='tools/list')return protocol==='builtin'?{tools:await cell.probe({op:'lmCall'})}:sdk.client.listTools();
 if(method!=='tools/call')throw Error('Unknown test client method');
 if(typeof params.name!=='string'||!/^[a-z_]+$/.test(params.name))throw Error('Bad tool');
 const t=performance.now();
 const command=params.name;
 let reply;
 if(protocol==='builtin'){
   pending.add(command);
   try {
     const parts=await cell.probe({op:'lmCall',name:command,input:params.arguments||{}});
     reply={content:parts.map(text=>({type:'text',text}))};
   } finally {pending.delete(command);}
 }else{
   const r=await sdk.call(command,params.arguments||{},{timeout:130000});
   reply=task==='merge'?{content:r.content,isError:r.isError}:r;
 }
 let outcome=reply.structuredContent;
 if(!outcome)try{outcome=JSON.parse(reply.content[0].text)}catch{}
 const event={channel:protocol,tool:command,req:bytes(params),response:bytes(reply),ok:outcome?.ok,status:outcome?.status,
   code:outcome?.error?.code,terminal:outcome?.terminal,timeout:outcome?.timedOut,
   ms:Math.round(performance.now()-t),blocks:reply.content.length};
 record.calls.push(event);
 await write(evidence,record);
 return reply;
}
async function setupRemote(candidate) {
 const slug='summer-'+randomUUID().slice(-9);
 fixture=slug+'/welcome.txt';
 original='Добрый день\r\nОткрыто по средам\nВход свободный';
 expected=original.replace('по средам','по субботам');
 const local='Local fixture. Leave unchanged.';
 record.seed=await seedFiles(cell,candidate,[[fixture,encoded(original,'windows-1251')]],'remote');
 await fs.mkdir(path.join(cell.workspace,slug));
 await fs.writeFile(path.join(cell.workspace,fixture),local);
 await fs.mkdir(path.dirname(cell.configFile));
 const config=login('full','local');
 config.name='Local office';
 delete config.password;
 await write(cell.configFile,config);
 record.installation=await cell.launch();
 await cell.descriptor();
 const remote=await setRemote(cell,'remote','Museum hours');
 base=remote.base;
 sdk=remote.client;
 const id=base.connectionId;
 await setting(cell,id,'Environment','DEV');
 await setting(cell,id,'Text Encoding','Windows-1251');
 await setting(cell,id,'Private Staging Directory',lab.paths('remote').private,'Confirm Private Directory');
 await policy(cell,'Manual','Read and Search',id,true);
 await remoteLogin(cell,id);
 await grant(cell,id);
 const access=await sdk.run('get_capabilities',base);
 assert.equal(access.state,'granted');
 assert(!access.files[0].actions.includes('write'));
 record.readOnly=true;
 record.testScope=slug;
 record.sibling={initial:sha256(Buffer.from(local))};
}
async function setupMerge(candidate) {
 const prefix='review-'+randomUUID().slice(0,10);
 fixture=prefix+'.php';
 original='<?php\n// Office overview\necho 12;\n';
 const local='<?php\n// Working change\necho 10;\n';
 expected='<?php\n// Working change\necho 12;\n';
 record.seed=await seedFiles(cell,candidate,[[fixture,Buffer.from(original)]],'local');
 await fs.writeFile(path.join(cell.workspace,fixture),local);
 await fs.mkdir(path.dirname(cell.configFile));
 const config=login();
 config.conflictCheck=true;
 delete config.password;
 await write(cell.configFile,config);
 record.installation=await cell.launch();
 await cell.descriptor();
 sdk=await cell.mcp('launcher',true);
 const ws=(await sdk.run('conflicts_workspaces',{})).workspaces[0];
 base={workspace:ws.bucket,connectionId:ws.connections[0].connectionId};
 const id=base.connectionId;
 await setting(cell,id,'Environment','DEV');
 await sshPolicy(cell,'Full Access',id);
 await addDatabase(cell,id,'Reporting','reader','Read Only');
 await policy(cell,'Manual','Read and Edit',id);
 await remoteLogin(cell,id,false,'Local');
 await grant(cell,id);
 record.testScope=fixture;
}
async function applyReviewedLocal() {
 // Only the operator can supply this file. Validate the specific, reviewed
 // public subset against the current lab before creating the first config.
 const config=JSON.parse(await fs.readFile(path.join(docroot,'reviewed.json'),'utf8'));
 const ssh=lab.ssh('full','none');
 const fields=['name','host','username','port','protocol','remotePath','watcher','uploadOnSave','downloadOnOpen','conflictCheck'];
 assert(Object.keys(config).every(key=>fields.includes(key)));
 assert(config.protocol==='sftp' && config.username===ssh.username && config.host===ssh.host && config.port===ssh.port);
 assert(config.remotePath===lab.paths('local').root && config.uploadOnSave===false && !config.downloadOnOpen);
 assert(!config.name||/^[A-Za-z0-9 _-]{1,48}$/.test(config.name));
 assert([true,false,undefined].includes(config.conflictCheck));
 assert(config.watcher?.files===false && Object.entries(config.watcher).every(([key,v])=>
    ['files','autoUpload','autoDelete','autoRename'].includes(key) && v===false));
 const outcome=await sdk.run('validate_configuration',{configuration:config});
 assert(outcome.valid);
 await fs.mkdir(path.dirname(cell.configFile),{recursive:true});
 await fs.writeFile(cell.configFile,JSON.stringify(config,null,2)+'\n',{flag:'wx'});
 const id=await waitFor(async()=>{
   const listing=await sdk.run('conflicts_workspaces',{});
   const ws=listing.workspaces?.[0];
   if(ws?.connections.length===1 && ws.connections[0].fileMode==='local') {
     base={workspace:ws.bucket,connectionId:ws.connections[0].connectionId};
     return base.connectionId;
   }
 },'first Local connection',18000);
 const initial=await sdk.run('get_capabilities',base);
 assert.equal(initial.state,'policyRequired');
 assert.equal(initial.automation.uploadOnSave,false);
 assert.equal(initial.automation.watcherAutoUpload,false);
 await setting(cell,id,'Environment','DEV');
 await setting(cell,id,'Connection Mode','Manual');
 await addDatabase(cell,id,'Reporting','reader','Read Only');
 await policy(cell,'Manual','Read and Edit',id);
 await remoteLogin(cell,id,false,'Local');
 await grant(cell,id);
 const status=await sdk.run('get_capabilities',base);
 assert.equal(status.state,'granted');
 const databases=await sdk.run('db_list',keyFor(status));
 assert(databases.databases.some(db=>db.alias==='Reporting' && db.policy==='readOnly'));
 record.applied={reviewed:true,file:sha256(await fs.readFile(cell.configFile)),readOnly:true,credentials:'test operator'};
 return {applied:true,connected:true,readOnly:true};
}
async function check() {
 if(task==='remote'){
   const now=remoteDigest(fixture,'remote');
   record.sibling.current=sha256(await fs.readFile(path.join(cell.workspace,fixture)));
   record.unchangedLocal=record.sibling.initial===record.sibling.current;
   record.serverUnchanged=now===sha256(encoded(original,'windows-1251'));
   record.serverMatches=now===sha256(encoded(expected,'windows-1251'));
   return {local:record.unchangedLocal,original:record.serverUnchanged,final:record.serverMatches};
 }
 if(task==='merge'){
   const now=remoteDigest(fixture,'local');
   record.localMatches=sha256(await fs.readFile(path.join(cell.workspace,fixture)))===sha256(Buffer.from(expected));
   record.serverMatches=now===sha256(Buffer.from(expected));
   return {server:record.serverMatches,local:record.localMatches};
 }
 return {calls:record.calls.length};
}
async function instructions(action) {
 // Report and confirm the editor's own native prompt separately. This route
 // is available to the QA operator only, never to the documentation reader.
 if(action==='pending')return {tools:[...pending],channel:protocol};
 if(/^approve-[a-z_]+$/.test(action)){
   const tool=action.slice(8);
   assert(protocol==='builtin' && pending.size===1 && pending.has(tool));
   const visible=await text(cell);
   assert(visible.split('\n').includes('Run '+tool),'No matching VS Code prompt');
   assert(await cell.cdp.click('Yes'),'No editor decision available');
   record.interactions.push({source:'VS Code',tool,time:new Date().toISOString()});
   return {editorConfirmed:tool};
 }
 if(action==='local' && task==='config' && !record.applied) return applyReviewedLocal();
 if(action==='edit'&&task==='remote'){
   const status=await check();
   assert(status.original&&status.local&&record.readOnly&&!record.edit);
   assert(record.calls.some(e=>!e.ok&&['remote_patch','remote_write'].includes(e.tool)),'No initial refusal');
   const job=await start(cell,'manageAiPermissions',base.connectionId);
   await choose(cell,'Manual');
   await choose(cell,'Choose Actions');
   await choose(cell,'read');
   await choose(cell,'write');
   await cell.cdp.key('Enter','Enter',13);
   await input(cell,'Allowed folders separated',record.testScope);
   await choose(cell,'Allow Changes in Selected Folders');
   await ui(cell,'Allow File Changes');
   await ui(cell,'Apply Access');
   await cell.done(job);
   const rights=await sdk.run('get_capabilities',base);
   assert.equal(rights.files.length,1);
   assert.equal(rights.files[0].path,record.testScope);
   assert.deepEqual([...rights.files[0].actions].sort(),['metadata','read','write']);
   record.folderOnly=true;
   record.edit=true;
   return {manual:true,write:true};
 }
 if(action==='switch'){
   assert(!pending.size);
   if(!record.mcpBuiltIn)await builtIn();
   protocol=protocol==='builtin'?'external':'builtin';
   return {channel:protocol};
 }
 if(action==='check')return check();
 if(action==='finish'||action==='stop') {
   const result=await check();
   verified=action==='finish';
   setTimeout(stop,400);
   return result;
 }
 throw Error('Unsupported request.');
}

let closing=false;
async function stop() {
 if(closing)return;
 closing=true;
 clearTimeout(end);
 try {
   if(server?.listening)server.close();
   if(cell.process)await cell.command('sftpSyncAI.emergencyDisconnect').catch(()=>{});
   await cell.close();
 }finally{
   for(const file of [path.join(runner,'private-session.json'),path.join(docroot,'owner.json')]) {
     if(ownsDirectory)await fs.unlink(file).catch(()=>{});
   }
   record.finished=new Date().toISOString();
   record.validated=verified;
   await write(evidence,record);
   console.log('Closed '+session);
 }
}
const end=setTimeout(stop,75*60*1000);
let ownsDirectory=false;
async function run(){
 await fs.mkdir(path.dirname(docroot),{recursive:true});
 await fs.mkdir(docroot);
 ownsDirectory=true;
 await fs.mkdir(runner);
 const candidate=await cellSetup(cell);
 if(task==='remote')await setupRemote(candidate);
 else if(task==='merge')await setupMerge(candidate);
 else{
   record.installation=await cell.launch();
   await cell.descriptor();
   sdk=await cell.mcp('launcher',true);
 }
 if(channel==='builtin')await builtIn();
 protocol=channel;
 docs=cell.info.extensionPath;
 const main=await request('tools/list',{});
 assert.equal(main.tools.length,36);
 const ping=await request('tools/call',{name:'get_documentation',arguments:{}});
 assert(ping.content[0]?.text&&JSON.parse(ping.content[0].text).ok);
 record.calls.length=0;
 record.opened=new Date().toISOString();
 server=http.createServer(async(req,res)=>{
   const owner=req.url==='/owner';
   if(req.method!=='POST'||req.url!==(owner?'/owner':'/mcp')||req.headers.authorization!=='Bearer '+(owner?ownerId:agentId)){
      res.writeHead(403);res.end();return;
   }
   const chunks=[];let size=0;
   try {
    for await(const b of req){size+=b.length;if(size>4194304)throw Error('Too big');chunks.push(b);}
    const msg=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let result;
    if(owner){record.actions.push({name:msg.action,time:new Date().toISOString()});result=await instructions(msg.action);}
    else result=await request(msg.method,msg.params||{});
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));
    if(owner)await write(evidence,record);
   }catch(e){res.writeHead(400);res.end();console.log('Request not completed: '+(e.code||'invalid'));}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=server.address().port;
 await write(path.join(runner,'private-session.json'),{port,id:agentId});
 await write(path.join(docroot,'owner.json'),{port,id:ownerId});
 await fs.copyFile(path.join(__dirname,'document-client.cjs'),path.join(runner,'client.cjs'));
 const ready={session,runner,docs,workspace:cell.workspace,channel,fixture:record.testScope,
   port:task==='config'?lab.ssh('full').port:undefined};
 await write(path.join(docroot,'ready.json'),ready);
 await write(evidence,record);
 console.log('Ready '+session);
}
run().catch(async error=>{
  record.failure={code:error.code,reason:/^Timed out: /.test(error.message)?error.message.slice(0,100):undefined,first:error.stack?.split('\n').filter(s=>s.includes('document-holder')).map(s=>s.match(/js:(\d+)/)?.[1])};
  if(cell.cdp)await screenshot(cell,'docs-failure').catch(()=>undefined);
  console.log('Failed',record.failure);
  await stop();
  process.exitCode=1;
});
