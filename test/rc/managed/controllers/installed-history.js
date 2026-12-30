'use strict';
const {record,report:saveReport,cellSetup,waitFor,sleep,write,lab,start,screenshot,ui,choose,waitText,sha256,
  Installed,editor,dir,evidence}=require('./stage-run');
const {policy,map,sshPolicy,keyFor,login}=require('./installed-mcp');
const {setting,escape}=require('./installed-remote');
const {signIn}=require('./installed-duration');
const {seedFiles}=require('./installed-b');
const {guide}=require('./guide-run');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {ErrorCode}=require('@modelcontextprotocol/sdk/types.js');
const {createReadStream}=require('node:fs');
const {isDeepStrictEqual}=require('node:util');
const uuid=/^[a-f0-9-]{36}$/;
const missing=error=>{if(error.code!=='ENOENT')throw error;return [];};
const report=async step=>{(record.checks??=[]).push(step);await saveReport(step);};

async function journal(cell,id) {
 assert(uuid.test(id));
 const directory=path.join(cell.storage,'access-v1','activity',id);
 const names=(await fs.readdir(directory).catch(missing)).filter(n=>n.endsWith('.record'));
 return Promise.all(names.map(async n=>{
   const body=await fs.readFile(path.join(directory,n),'utf8');
   assert(body[64]==='\n'&&sha256(Buffer.from(body.slice(65)))===body.slice(0,64),'Invalid journal checksum');
   const entry=JSON.parse(body.slice(65));
   assert(entry.connectionId===id&&entry.operationId+'.record'===n,'Wrong activity target');
   return entry;
 })).then(rows=>rows.sort((a,b)=>a.time-b.time));
}
async function findRow(cell,text,verify){
 if(cell.cdp)await cell.cdp.send('Input.insertText',{text});
 // Cursor exposes a Quick Pick as a focused list, not a writable InputBox.
 // Navigate only its visible rows. An exact accessible row is required below.
 const check={kind:uuid.test(text)?'receipt':'counter',moves:0};
 (record.visibleRows??=[]).push(check);
 await waitFor(async()=>{
   const rows=cell.cdp
     ? await cell.cdp.evaluate("Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row')).filter(r=>r.offsetWidth&&r.offsetHeight).map(r=>r.getAttribute('aria-label')||r.innerText)")
     : (await cell.native()).filter(r=>r.type==='ControlType.ListItem'&&r.className.includes('monaco-list-row')).map(r=>r.name);
   const matches=rows.filter(row=>row.includes(text));
   check.visible=rows.length;
   check.matching=matches.length;
   if(!cell.cdp&&!matches.length&&rows.length&&check.moves<18){
      check.moves++;
      await cell.native('key','down');
      await sleep(160);
   }
   return matches.length===1&&verify(matches[0]);
 },'one matching Activity row',cell.cdp?12000:45000);
 check.verified=true;
}
async function uiCount(cell,id,expected,phase){
 const job=await start(cell,'projectAccess',id);
 await waitText(cell,'Manage AI Permissions');
 await findRow(cell,'Activity History',row=>new RegExp('\\b'+expected+'\\b').test(row));
 await escape(cell);await cell.done(job);
 (record.visibleCounts??={})[phase]=expected;
}
async function inspectUi(cell,id,key,tag){
 const pick=await start(cell,'activity.history',id);
 await waitText(cell,'Activity History');
 await findRow(cell,key.requestId,row=>[key.operationId,key.status,key.action].every(v=>row.includes(v)));
 if(cell.cdp)await cell.cdp.key('Enter','Enter',13);
 else await cell.native('pick',key.requestId,{partial:true});
 await waitText(cell,'Check the actual server state',12000);
 await waitText(cell,'Mark Verification Reviewed');
 // Leave the receipt unresolved. Record only the successful owner lookup.
 (record.lookups??=[]).push({tag,paired:true,status:key.status,instructions:true,
   view:cell.cdp?'DOM':'UI Automation',method:cell.cdp?'request ID filter':'request ID in accessible list'});
 await escape(cell);await cell.done(pick);
}

function summary(entries,expected,neighbour=false){
 const done=entries.filter(row=>row.status==='completed');
 assert.equal(done.length,neighbour?3:100);
 assert(done.every((e,i)=>e.source==='AI'&&e.action==='ssh_exec'&&e.ended&&e.exitCode===0&&
   e.environment===(neighbour||i<50?'DEV':'PROD')&&e.profile===(neighbour?null:e.environment)&&
   e.requestId===expected[i].requestId&&e.operationId===expected[i].operationId),
   'Completed history changed order or assigned profile');
 return {count:done.length,dev:done.filter(e=>e.environment==='DEV').length,
   prod:done.filter(e=>e.environment==='PROD').length,orderVerified:true,
   digest:sha256(Buffer.from(JSON.stringify(done)))};
}

function checkRecovered(entries,slow,conflict){
 const pairs=slow.map(op=>entries.find(row=>row.requestId===op.requestId&&row.operationId===op.operationId));
 assert(pairs.every(row=>row?.status==='unknown'&&row.interrupted===true&&row.ended&&row.source==='AI'&&
   row.action==='ssh_exec'&&row.profile==='PROD'&&row.environment==='PROD'&&
   row.items.length===1&&row.items[0].state==='unknown'&&!row.reviewed),'Missing interrupted SSH work');
 const file=entries.find(row=>row.requestId===conflict.requestId&&row.operationId===conflict.operationId);
 assert(file?.status==='conflict'&&file.ended&&file.action==='upload_files'&&file.profile==='PROD'&&
   file.items.some(i=>i.state==='conflict')&&!file.reviewed,'Missing unresolved file');
 return pairs;
}

// Inspect only this synthetic profile. Separate private extension files, the
// two explicitly authorized recovery snapshots, and editor-owned containers.
async function auditStorage(cell,markers,phase,expectedRecords){
 const audit={privateFiles:0,privateBytes:0,activityRecords:0,descriptors:0,temporary:0,
   outputLogs:0,clientLogs:0,outputOrClientMatches:0,
   exactSnapshots:{local:0,remote:0},forbidden:0,editor:{files:0,bytes:0,matchingFiles:0,unreadable:0}};
 const patterns=Object.entries(markers).flatMap(([name,value])=>['utf8','utf16le'].map(encoding=>
    ({name,bytes:Buffer.from(value,encoding)})));
 const overlap=Math.max(...patterns.map(v=>v.bytes.length))-1;
 async function inspect(file,editorOwned){
    const dirent=await fs.lstat(file);
    assert(dirent.isFile()&&!dirent.isSymbolicLink());
    const found=new Set();
    let tail=Buffer.alloc(0);
    for await(const chunk of createReadStream(file)){
       const bytes=Buffer.concat([tail,chunk]);
       for(const item of patterns)if(bytes.includes(item.bytes))found.add(item.name);
       tail=bytes.subarray(Math.max(0,bytes.length-overlap));
    }
    if(editorOwned){
       const log=path.basename(file);
       if(/^\d+-sftp\.log$/i.test(log)||/^mcpServer\.timorfiy\.sftp-sync-ai/i.test(log)){
          if(log.startsWith('mcpServer.'))audit.clientLogs++;
          else audit.outputLogs++;
          audit.outputOrClientMatches+=found.size;
          return;
       }
       audit.editor.files++;audit.editor.bytes+=dirent.size;
       if(found.size)audit.editor.matchingFiles++;
       return;
    }
    audit.privateFiles++;audit.privateBytes+=dirent.size;
    const relative=path.relative(cell.storage,file).split(path.sep).join('/');
    if(relative.endsWith('.record')){
       audit.activityRecords++;
       const body=await fs.readFile(file,'utf8');
       if(/"(?:command|reason|parameters|stdout|stderr|content|values|sql|password|passphrase|token|sessionId)"\s*:/i.test(body))
          audit.forbidden++;
    }
    if(relative.startsWith('external-mcp/')&&relative.endsWith('.json'))audit.descriptors++;
    if(relative.endsWith('.tmp'))audit.temporary++;
    const snapshot=/^access-v1\/conflict-state-v2\/workspaces\/[a-f0-9]{64}\/[a-f0-9-]{36}\/(remote|local-recovery-[a-f0-9-]{36})\.txt$/.exec(relative);
    if(snapshot){
       const kind=snapshot[1]==='remote'?'remote':'local';
       const meta=JSON.parse(await fs.readFile(path.join(path.dirname(file),'conflict.json'),'utf8'));
       const bytes=await fs.readFile(file);
       const expected=path.resolve(meta[kind+'Snapshot']);
       assert(path.relative(expected,file)===''&&await fs.realpath(expected)===await fs.realpath(file)&&
         bytes.equals(Buffer.from(markers[kind])),
         'Unexpected conflict recovery payload');
       audit.exactSnapshots[kind]++;
       found.delete(kind);
    }
    audit.forbidden+=found.size;
 }
 async function scan(folder,editorOwned=false){
   for(const e of await fs.readdir(folder,{withFileTypes:true}).catch(missing)){
     const file=path.join(folder,e.name);
     if(e.isDirectory())await scan(file,editorOwned);
     else if(e.isFile()){
       try {await inspect(file,editorOwned);}
       catch(error){
         if(error.code==='ENOENT'&&e.name.endsWith('.tmp'))continue;
         if(!editorOwned)throw error;
         audit.editor.unreadable++;
       }
     }else assert(editorOwned,'Aliased private file');
   }
 }
 await scan(cell.storage);
 const user=path.join(cell.data,'User'),workspace=path.join(user,'workspaceStorage');
 const dirs=[path.join(user,'globalStorage')];
 for(const item of await fs.readdir(workspace,{withFileTypes:true}).catch(missing))if(item.isDirectory()){
   const folder=path.join(workspace,item.name);
   await scan(path.join(folder,path.basename(cell.storage)));
   dirs.push(folder);
 }
 // These databases may include unrelated editor state and are never assigned
 // to this extension based only on a byte match.
 for(const folder of dirs){
   for(const e of await fs.readdir(folder,{withFileTypes:true}).catch(missing)){
     if(!e.isFile()||!e.name.startsWith('state.vscdb'))continue;
     try {await inspect(path.join(folder,e.name),true);}catch{audit.editor.unreadable++;}
   }
 }
 await scan(path.join(cell.data,'logs'),true);
 await scan(path.join(user,'History'),true);
 (record.storage??={})[phase]=audit;
 assert.equal(audit.forbidden,0,'Unexpected marker or protected field in extension state');
 assert.equal(audit.outputOrClientMatches,0,'Unexpected marker in extension output or SDK logs');
 assert(audit.descriptors>=1,'No live descriptor inspected');
 assert.equal(audit.activityRecords,expectedRecords);
 assert.deepEqual(audit.exactSnapshots,{local:1,remote:1});
}

async function forceClose(cell,phase){
 const child=cell.process;
 assert(child?.exitCode===null&&child.spawnargs.includes(cell.data)&&child.spawnargs.includes(cell.extensions));
 await cell.closeEditor();
 await waitFor(()=>child.exitCode!==null||child.signalCode!==null,'owned editor tree exited');
 (record.closures??=[]).push({phase,method:'Windows taskkill /T /F by owned editor PID',forced:true,exited:true});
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
 assert(['vscode','cursor'].includes(cell.editor));
 record.scenario='T56/T59';
 const candidate=await cellSetup(cell);
 const file='undecided-'+randomUUID()+'.txt';
 const fileMarker='draft-'+randomUUID(),remoteMarker='server-'+randomUUID();
 record.seed=await seedFiles(cell,candidate,[[file,Buffer.from(remoteMarker)]],'prod');
 await fs.mkdir(path.dirname(cell.configFile));
 const first=login('full','dev'),second=login('full','local');
 Object.assign(first,{name:'Service history',context:'one',conflictCheck:true,defaultProfile:'DEV',
  profiles:{DEV:{remotePath:lab.paths('dev').root},PROD:{remotePath:lab.paths('prod').root,ssh:{workingDirectory:lab.paths('prod').root}}}});
 Object.assign(second,{name:'Neighbour',context:'two'});
 const output=randomUUID();
 // The result marker never occurs verbatim in the command. Neither value
 // appears in a process argument or in the test report.
 const command="printf '%s%s' '"+output.slice(0,18)+"' '"+output.slice(18)+"'";
 const comment=randomUUID();
 const markers={command,output,comment,local:fileMarker,remote:remoteMarker,credential:lab.ssh().password};
 await fs.mkdir(path.join(cell.workspace,'one'));
 await fs.mkdir(path.join(cell.workspace,'two'));
 await fs.writeFile(path.join(cell.workspace,'one',file),fileMarker);
 await write(cell.configFile,[first,second]);
 assert((await fs.readFile(cell.configFile,'utf8')).includes(markers.credential),'Missing configuration control');
 record.installation=await cell.launch();
 assert(record.installation.trust&&record.installation.trustEnabled&&record.installation.isolated&&
        record.installation.storageIsolated&&record.seed.hash===record.installation.sha256);
 await cell.descriptor();
 await report('isolated '+cell.editor+' installation');
 const sdk=await guide(cell,await cell.mcp('launcher',true));
 const ws=(await sdk.run('conflicts_workspaces',{})).workspaces[0];
 const get=name=>({workspace:ws.bucket,connectionId:ws.connections.find(c=>c.name===name).connectionId});
 const a=get(first.name),b=get(second.name);
 const aid=a.connectionId,bid=b.connectionId;
 const cap=base=>sdk.run('get_capabilities',base);
 const listA=()=>journal(cell,aid),listB=()=>journal(cell,bid);
 const single=async key=>{
   const requestId=randomUUID();
   const first=await sdk.run('ssh_exec',{...key,requestId,command,reason:comment});
   const out=first.terminal?first:await sdk.run('ssh_wait',{...key,operationId:first.operationId,timeoutSeconds:10});
   assert(out.terminal&&out.operationId===first.operationId);
   assert(out.ok&&out.result.exitCode===0&&out.result.stdoutBytes===output.length);
   return {requestId,operationId:out.operationId};
 };
 await ready(cell,bid,'DEV');
 const bk=keyFor(await cap(b));
 const neighbour=[];
 for(let i=0;i<3;i++)neighbour.push(await single(bk));
 const initialNeighbour=summary(await listB(),neighbour,true);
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
 assert(current.sessionId!==firstKey.sessionId);
 Object.assign(markers,{dev:firstKey.sessionId,prod:current.sessionId,neighbour:bk.sessionId});
 assert(Object.values(markers).every(m=>typeof m==='string'&&m.length>15));
 for(let i=0;i<50;i++)expected.push(await single(current));
 const completed=await listA();
 assert.equal(completed.length,100);
 const retained=expected.slice(1);
 const initialA=summary(completed,retained);
 const last=expected.at(-1).operationId;
 const polled=await sdk.run('ssh_wait',{...current,operationId:last,timeoutSeconds:2});
 assert(polled.ok&&polled.terminal&&polled.operationId===last&&polled.result.exitCode===0);
 assert(isDeepStrictEqual(await listA(),completed),'Polling changed history');
 let captured='',pages=0;
 while(captured.length<output.length){
   const page=await sdk.run('ssh_output',{...current,operationId:last,
     stream:'stdout',offset:captured.length,maxBytes:8});
   assert(page.ok&&page.result.content.length>0&&page.result.offset===captured.length);
   captured+=page.result.content;
   pages++;
   assert(page.result.nextOffset===(captured.length===output.length?null:captured.length));
 }
 assert(captured===output&&pages===5,'Synthetic output control failed');
 assert(isDeepStrictEqual(await listA(),completed),'Output pages changed history');
 record.completedRetention={made:101,kept:100,profiles:[50,50],order:true,neighbour:3,
    checked:initialA,independent:initialNeighbour,outputControl:true,pages,polls:1};
 await report('101 → 100 completed in the original order');
 const requestId=randomUUID();
 const conflict=await sdk.run('upload_files',{...current,requestId,paths:['one/'+file],timeoutSeconds:2});
 assert.equal(conflict.files[0]?.status,'conflict');
 assert(uuid.test(conflict.operationId));
 const filePair={requestId,operationId:conflict.operationId};
 await auditStorage(cell,markers,'conflict',104);
 await report('conflict snapshots and extension-private files checked');

 // The extension runs each command once on this disposable SSH fixture.
 // Create an empty, uniquely named directory outside the site before sleeping.
 // A duplicate invocation would produce a second directory for the same ID.
 const sdkLimit=2500;
 const startSlow=()=>{
   const requestId=randomUUID();
   const call={requestId,settled:false};
   const started=performance.now();
   const effect='mktemp -d /tmp/history-'+requestId+'-XXXXXXXX >/dev/null && sleep 15 && '+command;
   call.response=sdk.run('ssh_exec',{...current,requestId,command:effect,reason:comment,timeoutSeconds:20},
     {mayFail:true,client:{timeout:sdkLimit}}).then(
        ()=>({received:true,clientTimeout:false}),
        error=>({received:false,clientTimeout:error.code===ErrorCode.RequestTimeout})
     ).then(status=>{call.settled=true;return {...status,ms:Math.round(performance.now()-started)};});
   return call;
 };
 const slow=[startSlow(),startSlow()];
 const checkEffects=phase=>{
   const folders=lab.docker('exec',lab.read().id+'-ssh','find','/tmp','-maxdepth','1','-type','d','-name','history-*').split('\n');
   const counts=slow.map(op=>folders.filter(f=>f.startsWith('/tmp/history-'+op.requestId+'-')).length);
   assert.deepEqual(counts,[1,1],'Expected one independent server effect per request');
   (record.observedEffects??={})[phase]=counts;
 };
 const sending=entries=>entries.filter(row=>slow.some(s=>s.requestId===row.requestId)&&
    row.status==='pending'&&!row.ended&&row.items?.some(i=>i.state==='sending'));
 const pending=await waitFor(async()=>{
   const hits=sending(await listA());
   return hits.length===2&&hits;
 },'durable operation pairs before replies',sdkLimit);
 assert(slow.every(s=>!s.settled)&&new Set(pending.map(r=>r.requestId)).size===2&&
   new Set(pending.map(r=>r.operationId)).size===2&&pending.every(r=>r.targetId===pending[0].targetId));
 const replies=await Promise.all(slow.map(s=>s.response));
 record.firstResponses={clientTimeoutMs:sdkLimit,serverWaitMs:20000,delayMs:15000,sendingBeforeTimeout:2,replies};
 assert(replies.every(r=>r.clientTimeout&&!r.received),'A command replied before the intended crash');
 checkEffects('beforeExit');
 const beforeCrash=await listA(),stillPending=sending(beforeCrash);
 assert.equal(beforeCrash.length,103);
 assert.equal(stillPending.length,2);
 assert(pending.every(a=>stillPending.some(b=>a.operationId===b.operationId&&a.requestId===b.requestId)));
 assert(isDeepStrictEqual(summary(beforeCrash,retained),initialA));
 record.beforeRestart={inFlight:stillPending.length,conflict:1,groups:beforeCrash.length};
 await forceClose(cell,'pending confirmations');
 // Compare the stopped profile with its pre-crash image. This proves an
 // interruption directly even for receipts without a separate interrupt flag.
 const stopped=await listA();
 assert(isDeepStrictEqual(stopped,beforeCrash),'Receipts advanced during shutdown');
 record.beforeRestart.durableSendingAfterExit=sending(stopped).length;
 await report('Two SDK deadlines elapsed with both receipts still sending at forced shutdown');
 await sleep(1200);
 const disconnected=await sdk.run('conflicts_workspaces',{}, {mayFail:true});
 assert(!disconnected.ok&&!disconnected.workspaces?.length);
 const restart=async()=>{
   const result=await cell.launch();await cell.descriptor();
   assert(result.sha256===record.installation.sha256&&result.trust&&result.trustEnabled&&result.isolated&&result.storageIsolated);
   for(const base of [a,b]){
     const status=await cap(base);
     assert(status.state==='disconnected'&&!status.sessionId&&status.transports.ssh==='disconnected'&&
            status.transports.sftp==='disconnected');
   }
   for(const {operationId} of pending)for(const name of ['ssh_wait','ssh_output']){
     const reply=await sdk.run(name,{...current,operationId,...(name==='ssh_output'?{stream:'stdout'}:{})},{mayFail:true});
     assert(reply.error?.code==='session_revoked'&&!reply.result&&!reply.operationId,'Stale exchange still usable');
   }
   return result;
 };
 record.restarted=await restart();
 checkEffects('afterRestart');
 const after=await listA(),other=await listB();
 assert.equal(after.length,103);
 const restoredA=summary(after,retained),restoredB=summary(other,neighbour,true);
 assert(other.length===3&&isDeepStrictEqual(restoredA,initialA)&&isDeepStrictEqual(restoredB,initialNeighbour));
 const live=checkRecovered(after,pending,filePair);
 const unresolved=after.filter(row=>row.status!=='completed');
 record.afterRestart={count:after.length,others:other.length,confirmed:restoredA.count,
   interruptFlags:live.filter(row=>row.interrupted).length,
   unresolved:live.map(row=>[row.status,row.items[0]?.state]),conflict:'conflict',
   disconnected:'disconnected',old:'session_revoked',checked:restoredA,independent:restoredB};
 await auditStorage(cell,markers,'restart',106);
 await report('first restart recovered all completed and interrupted groups');
 await uiCount(cell,aid,103,'restart');
 await uiCount(cell,bid,3,'neighbour');
 for(const [index,row] of live.entries())await inspectUi(cell,aid,row,'unconfirmed-'+index);
 await cell.command('workbench.view.extension.sftp');
 await sleep(550);
 await screenshot(cell,'activity-by-day');
 const clear=await start(cell,'transferQueue.clear',aid);
 await ui(cell,'Clear Completed');
 await cell.done(clear);

 const verifyCleared=async phase=>{
   const remain=await listA(),others=await listB();
   const matched=checkRecovered(remain,pending,filePair);
   assert(remain.length===3&&isDeepStrictEqual(remain,unresolved),'Unresolved history changed');
   assert(others.length===3&&isDeepStrictEqual(summary(others,neighbour,true),initialNeighbour),'Neighbour changed');
   assert(!remain.some(r=>r.status==='completed'));
   record[phase]={completed:0,retained:remain.length,unknown:matched.length,conflicts:1,others:others.length,
     idsPreserved:true,orderVerified:true,independent:initialNeighbour,digest:sha256(Buffer.from(JSON.stringify(remain)))};
   await auditStorage(cell,markers,phase,6);
   return matched;
 };
 await verifyCleared('afterClearBeforeRestart');
 await report('cleared only completed groups for the first connection');
 await forceClose(cell,'after checked manual cleanup');
 await sleep(1200);
 record.afterClear=await restart();
 const recovered=await verifyCleared('afterCleanup');
 await uiCount(cell,aid,3,'cleanup');
 await uiCount(cell,bid,3,'neighbourAfterCleanup');
 for(const [index,row] of recovered.entries())await inspectUi(cell,aid,row,'after-cleanup-'+index);
 assert.equal(record.lookups.length,4);
 checkEffects('afterCleanup');
 record.complete=true;
 record.completed=new Date().toISOString();
 await report('Both request pairs located before and after cleanup and restart');
}
async function main(){
 const cell=new Installed(editor,dir);
 console.log(path.basename(evidence));
 try{await run(cell);}
 catch(error){
   record.failure={step:record.checks?.at(-1),code:typeof error.code==='number'?error.code:undefined,
     kind:error.name,at:error.stack?.match(/installed-history\.js:(\d+)/)?.[1]};
   console.log('History check failed',record.failure);process.exitCode=1;
 }finally{
   await cell.close();
   record.closed=!cell.process;
   await write(evidence,record);
 }
}
if(require.main===module)void main();
module.exports={journal,inspectUi};
