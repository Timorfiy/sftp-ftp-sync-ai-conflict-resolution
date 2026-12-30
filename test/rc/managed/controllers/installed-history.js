'use strict';
const {record,report,cellSetup,waitFor,sleep,write,lab,start,screenshot,ui,choose,waitText,sha256}=require('./stage-run');
const {execute,policy,map,sshPolicy,keyFor,login}=require('./installed-mcp');
const {setting,escape}=require('./installed-remote');
const {signIn}=require('./installed-duration');
const {seedFiles}=require('./installed-b');
const {guide}=require('./guide-run');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');

async function journal(cell,id) {
 const directory=path.join(cell.storage,'access-v1','activity',id);
 const names=(await fs.readdir(directory).catch(()=>[])).filter(n=>n.endsWith('.record'));
 return Promise.all(names.map(async n=>{
   const body=await fs.readFile(path.join(directory,n),'utf8');
   assert.equal(sha256(Buffer.from(body.slice(65))),body.slice(0,64));
   return JSON.parse(body.slice(65));
 })).then(rows=>rows.sort((a,b)=>a.time-b.time));
}
async function inspectUi(cell,id,key,tag){
 const pick=await start(cell,'activity.history',id);
 await waitText(cell,'Activity History');
 await cell.cdp.send('Input.insertText',{text:key.requestId});
 await waitText(cell,key.operationId);
 await sleep(350);
 await screenshot(cell,tag);
 await escape(cell); await cell.done(pick);
}
async function ready(cell,id,env){
 await setting(cell,id,'Environment',env);
 await setting(cell,id,'Connection Mode','Manual');
 await map(cell,id);
 await policy(cell,'On Connect','Read and Edit',id);
 await sshPolicy(cell,'Full Access',id);
 await signIn(cell,id);
}
async function run(cell){
 assert.equal(cell.editor,'vscode');
 record.scenario='T59';
 const candidate=await cellSetup(cell);
 const file='undecided-'+randomUUID().slice(-9)+'.txt';
 record.seed=await seedFiles(cell,candidate,[[file,Buffer.from('Server fixture with independent changes\n')]],'prod');
 await fs.mkdir(path.dirname(cell.configFile));
 const first=login('full','dev'),second=login('full','local');
 Object.assign(first,{name:'Service history',context:'one',conflictCheck:true,defaultProfile:'DEV',
  profiles:{DEV:{remotePath:lab.paths('dev').root},PROD:{remotePath:lab.paths('prod').root,ssh:{workingDirectory:lab.paths('prod').root}}}});
 Object.assign(second,{name:'Neighbour',context:'two'});
 const marker=randomUUID();
 const fileMarker=randomUUID();
 await fs.mkdir(path.join(cell.workspace,'one'));
 await fs.mkdir(path.join(cell.workspace,'two'));
 await fs.writeFile(path.join(cell.workspace,'one',file),fileMarker);
 await write(cell.configFile,[first,second]);
 record.installation=await cell.launch();
 await cell.descriptor();
 const sdk=await guide(cell,await cell.mcp('launcher',true));
 const ws=(await sdk.run('conflicts_workspaces',{})).workspaces[0];
 const get=name=>({workspace:ws.bucket,connectionId:ws.connections.find(c=>c.name===name).connectionId});
 const a=get(first.name),b=get(second.name);
 const aid=a.connectionId,bid=b.connectionId;
 const cap=base=>sdk.run('get_capabilities',base);
 const listA=()=>journal(cell,aid),listB=()=>journal(cell,bid);
 const single=async key=>{
   const req=randomUUID();
   const out=await sdk.run('ssh_exec',{...key,requestId:req,command:"printf '"+marker+"'"});
   assert(out.ok&&out.result.exitCode===0&&out.result.stdoutBytes===marker.length);
   return {requestId:req,operationId:out.operationId};
 };
 await ready(cell,bid,'DEV');
 const bk=keyFor(await cap(b));
 for(let i=0;i<3;i++)await single(bk);
 assert.equal((await listB()).length,3);
 await ready(cell,aid,'DEV');
 const firstKey=keyFor(await cap(a));
 const expected=[];
 for(let i=0;i<51;i++)expected.push(await single(firstKey));
 await report('51 in DEV and 3 in the neighbour');
 const change=await start(cell,'setProfile',aid);
 await choose(cell,'PROD');
 await cell.done(change);
 await ready(cell,aid,'PROD');
 const current=keyFor(await cap(a));
 assert.notEqual(current.sessionId,firstKey.sessionId);
 for(let i=0;i<50;i++)expected.push(await single(current));
 const completed=await listA();
 assert.equal(completed.length,100);
 assert(completed.every(r=>r.status==='completed'&&!JSON.stringify(r).includes(marker)));
 assert.equal(completed.filter(r=>r.profile==='DEV').length,50);
 assert.equal(completed.filter(r=>r.profile==='PROD').length,50);
 assert.deepEqual(completed.map(r=>r.operationId),expected.slice(1).map(r=>r.operationId));
 record.completedRetention={made:101,kept:100,profiles:[50,50],order:true,neighbour:3};
 await report('101 → 100 completed in the original order');
 const requestId=randomUUID();
 const conflict=await sdk.run('upload_files',{...current,requestId,paths:['one/'+file],timeoutSeconds:2});
 assert.equal(conflict.files[0]?.status,'conflict');
 const startSlow=async()=> {
   const requestId=randomUUID();
   // Two independent, harmless delayed commands. Do not rely on the client
   // having a result. The application journal is the source of recovery IDs.
   const response=sdk.run('ssh_exec',{...current,requestId,command:"sleep 15; printf '"+marker+"'",timeoutSeconds:20},
     {mayFail:true}).then(data=>({terminal:data.terminal,error:data.error?.code}),()=>({exchangeClosed:true}));
   return {requestId,response};
 };
 const slow=await Promise.all([startSlow(),startSlow()]);
 const pending=await waitFor(async()=>{
   const entries=await listA();
   const hits=entries.filter(row=>slow.some(s=>s.requestId===row.requestId)&&row.items?.some(i=>i.state==='sending'));
   return hits.length===2&&hits;
 },'durable operation pairs before replies',12000);
 assert.notEqual(pending[0].operationId,pending[1].operationId);
 record.beforeRestart={inFlight:pending.length,conflict:1,groups:(await listA()).length};
 await report('Persisted two in-flight receipts and an active file conflict');
 await cell.closeEditor();
 await Promise.all(slow.map(s=>s.response));
 await sleep(1200);
 record.restarted=await cell.launch();
 await cell.descriptor();
 const after=await listA();
 const other=await listB();
 const status=await cap(a);
 assert.equal(status.state,'disconnected');
 assert(!status.sessionId);
 const old=await sdk.run('ssh_wait',{...current,operationId:pending[0].operationId},{mayFail:true});
 assert.equal(old.error.code,'session_revoked');
 const live=after.filter(row=>pending.some(i=>i.operationId===row.operationId&&i.requestId===row.requestId));
 const fileEntry=after.find(row=>row.requestId===requestId);
 record.afterRestart={count:after.length,others:other.length,confirmed:after.filter(e=>e.status==='completed').length,
   unresolved:live.map(row=>[row.status,row.items[0]?.state]),conflict:fileEntry?.status,actualConflictItems:fileEntry?.items.map(i=>i.state),
   disconnected:status.state,old:old.error.code};
 assert(![marker,fileMarker,lab.ssh().password].some(m=>JSON.stringify([...after,...other]).includes(m)),'Sensitive Activity value');
 assert.equal(live.length,2);
 assert(live.every(row=>row.status==='unknown'));
 await report(record.afterRestart);
 for(const [index,row] of live.entries())await inspectUi(cell,aid,row,'unconfirmed-'+index);
 await cell.command('workbench.view.extension.sftp');
 await sleep(550);
 await screenshot(cell,'activity-by-day');
 const clear=await start(cell,'transferQueue.clear',aid);
 await ui(cell,'Clear Completed');
 await cell.done(clear);
 const remain=await listA();
 assert.deepEqual((await listB()).map(r=>r.operationId),other.map(r=>r.operationId));
 assert(remain.every(row=>['conflict','unknown'].includes(row.status)));
 await cell.closeEditor();
 await sleep(1200);
 record.afterClear=await cell.launch();
 await cell.descriptor();
 const recovered=await listA();
 assert.deepEqual(recovered.map(r=>r.operationId),remain.map(r=>r.operationId));
 assert.deepEqual((await listB()).map(r=>r.operationId),other.map(r=>r.operationId));
 for(const item of live)assert(recovered.some(row=>row.operationId===item.operationId&&row.requestId===item.requestId));
 record.afterCleanup={retained:recovered.length,others:(await listB()).length,idsPreserved:true};
 assert.equal(after.filter(r=>r.status==='completed').length,100);
 assert.equal(fileEntry?.status,'conflict');
 assert.equal(recovered.length,3);
 record.completed=new Date().toISOString();
 await report('Completed history and restart');
}
if(require.main===module)void execute(run);
module.exports={journal,inspectUi};
