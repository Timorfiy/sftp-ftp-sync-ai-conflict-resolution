'use strict';
// A real editor and two SDK processes. "day" is fixed at over eight hours.
// "pilot" exercises control flow only and must never be scored as endurance.
const {record,report,cellSetup,waitFor,sleep,write,lab,start,screenshot,ui,text,choose}=require('./stage-run');
const {execute,policy,map,sshPolicy,keyFor,login}=require('./installed-mcp');
const {setRemote,remoteLogin,setting}=require('./installed-remote');
const {addDatabase,startTunnel,deniedPort}=require('./installed-db');
const {openThroughTunnel}=require('./dbclient/client.cjs');
const {workingSet,summary}=require('./baseline-run');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const net=require('node:net');
const mysql=require('mysql2/promise');
const {performance}=require('node:perf_hooks');
const mode=process.argv[4]||'pilot';
const operation=(client,name,context,extra)=>client.run(name,{...context,requestId:randomUUID(),...extra});
const caps=(client,base)=>client.run('get_capabilities',base);
const terminal=(cell,id)=>cell.command('sftpSyncAI.openConnectInTerminal',[id]);
const clientName='Office access';
async function sample(ctx,point) {
  const {cell,user,other}=ctx;
  if(!ctx.worker) {
    const parent=Number(user.transport.pid);
    assert(Number.isSafeInteger(parent)&&parent>0);
    const child=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      'Get-CimInstance Win32_Process -Filter "ParentProcessId = '+parent+'" | Where-Object { $_.Name -eq "node.exe" } | Select-Object -ExpandProperty ProcessId'],{windowsHide:true});
    const pids=child.stdout.trim().split(/\s+/).map(Number);
    assert(pids.length===1&&pids[0]>0,'Missing launcher child');
    ctx.worker=pids[0];
    record.memoryProcesses=['Extension Host','launcher child stdio','standalone stdio','launcher parent'];
  }
  const pids=[cell.info.pid,ctx.worker,other.transport.pid,user.transport.pid];
  assert(pids.every(n=>Number.isSafeInteger(n)&&n>0));
  const memory=await workingSet(pids);
  const counters=await cell.probe({op:'counts'});
  const osCounters=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '$p=Get-Process -Id '+pids[0]+'; "$($p.HandleCount) $($p.Threads.Count)"'],{windowsHide:true});
  const [handles,threads]=osCounters.stdout.trim().split(' ').map(Number);
  const row={point,utc:new Date().toISOString(),host:memory[0],stdio:memory.slice(1),handles,threads,...counters};
  record.samples.push(row);
  return row;
}
async function listeners(ctx,phase){
  const pid=ctx.cell.info.pid;
  assert(Number.isInteger(pid)&&pid>0);
  const out=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '$p=Get-NetTCPConnection -OwningProcess '+pid+' -ErrorAction SilentlyContinue; $s=@($p | Where-Object {$_.State -eq "Listen"}); '+
    '$open=@($p | Where-Object {$_.State -eq "Established"}); $bad=@($s|Where-Object {$_.LocalAddress -notin @("::1","127.0.0.1")}); "$($s.Count) $($open.Count) $($bad.Count)"'],{windowsHide:true});
  const [listening,established,publicListeners]=out.stdout.trim().split(' ').map(Number);
  assert.equal(publicListeners,0,'unexpected exposed listener');
  record.sockets.push({phase,listening,established,publicListeners});
}
async function signIn(cell,id) {
 const job=await start(cell,'connectProject',id);
 await ui(cell,'Connect');
 let accepted=false;
 await waitFor(async()=>{
   const status=await cell.probe({op:'job',id:job.id});
   if(status.status!=='pending'){assert.equal(status.status,'done');return true;}
   const page=await text(cell);
   if(!accepted&&page.includes('SHA-256')){
     assert(page.includes(lab.fingerprint())||page.includes(lab.fingerprint().replace('SHA256:','')),'Unexpected host');
     await ui(cell,'Accept');accepted=true;
   }
   return false;
 },'explicit activation',14000);
}
async function disconnect(cell,id,busy) {
 const job=await start(cell,'disconnectProject',id);
 if(busy)await ui(cell,'Disconnect');
 await cell.done(job);
}
async function prepare(cell){
  record.mode=mode;record.samples=[];record.sockets=[];
  record.budget={host:128*1024*1024,perStdio:64*1024*1024};
  await cellSetup(cell);
  const local=login('full','local');
  local.profiles={DEV:{remotePath:lab.paths('local').root},QA:{remotePath:lab.paths('dev').root}};
  local.defaultProfile='DEV';
  await fs.mkdir(path.dirname(cell.configFile));
  await write(cell.configFile,local);
  record.installation=await cell.launch();
  await cell.descriptor();
  await report('Installed for '+mode);
  const other=await cell.mcp('external');
  const ws=(await other.run('conflicts_workspaces',{})).workspaces[0];
  const localBase={workspace:ws.bucket,connectionId:ws.connections[0].connectionId};
  assert.equal(ws.connections[0].fileMode,'local');
  assert.equal(ws.connections[0].profile,'DEV');
  await setting(cell,localBase.connectionId,'Environment','DEV');
  await policy(cell,'On Connect','Read and Search',localBase.connectionId);
  await map(cell,localBase.connectionId);
  await sshPolicy(cell,'Full Access',localBase.connectionId);
  const {client:user,base,paths}=await setRemote(cell,'remote','Observatory');
  const id=base.connectionId;
  assert.notEqual(id,localBase.connectionId);
  await setting(cell,id,'Environment','PROD');
  await map(cell,id);
  await sshPolicy(cell,'Full Access',id);
  await addDatabase(cell,id);
  await policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',id,true);
  const before=await caps(user,base);
  assert.equal(before.state,'disconnected');
  assert(!before.sessionId);
  const ctx={cell,user,other,base,id,paths,localBase,localId:localBase.connectionId};
  await listeners(ctx,'baseline');
  await remoteLogin(cell,id);
  await signIn(cell,ctx.localId);
  const c=await caps(user,base);
  assert.equal(c.fileMode,'remote');assert.equal(c.environment,'PROD');
  assert.equal(c.aiAccess,'onConnect');assert.equal(c.state,'granted');
  const otherCaps=await caps(other,base);assert.equal(c.sessionId,otherCaps.sessionId);
  ctx.key=keyFor(c);
  ctx.localKey=keyFor(await caps(other,localBase));
  assert(ctx.localKey.sessionId);
  const profile=(await user.run('db_list',ctx.key)).databases.find(row=>row.alias==='Inventory');
  assert(profile&&profile.policy==='fullAccess');
  ctx.db=profile.databaseId;
  ctx.file='scope-'+randomUUID()+'.txt';
  ctx.content='Unpublished site sample '+randomUUID()+'\n';
  const create=await operation(user,'remote_write',ctx.key,{path:ctx.file,content:ctx.content,mode:'create'});
  assert(create.ok,'Remote create failed '+create.error?.code);
  await checkAccess(ctx);
  await checkPair(ctx);
  await sample(ctx,'connected_without_tunnel');
  await report('Two services and two exchanges, live transactions without listeners');
  return ctx;
}
async function checkPair(ctx) {
  const {user,other,key,db}=ctx;
  const begin=await operation(user,'db_transaction',key,{databaseId:db,action:'begin'});
  assert(begin.ok&&begin.result.transactionState==='active');
  const {transactionId}=begin.result;
  const refused=await operation(other,'db_transaction',key,{databaseId:db,transactionId,action:'commit'});
  assert(!refused.ok);
  const ok=await operation(user,'db_transaction',key,{databaseId:db,transactionId,action:'rollback'});
  assert.equal(ok.result.transactionState,'rolledBack');
  record.isolatedTransaction=refused.error.code;
}
async function checkAccess(ctx) {
 const {cell,user,other,key,db,localKey}=ctx;
 const start=performance.now();
 const read=await user.run('remote_read',{...key,path:ctx.file});
 assert(read.ok&&read.result.content===ctx.content,'Remote read '+read.error?.code);
 const a=await Promise.all([
   operation(user,'ssh_exec',key,{command:'pwd'}),
   operation(other,'db_query',key,{sql:'SELECT 6 * 7',databaseId:db}),
   operation(other,'ssh_exec',localKey,{command:'pwd'}),
 ]);
 assert(a[0].ok&&a[0].result.exitCode===0,'SSH '+a[0].error?.code);
 assert(a[1].ok&&Number(a[1].result.rows[0][0])===42,'MySQL '+a[1].error?.code);
 assert(a[2].ok&&a[2].result.exitCode===0,'Local SSH '+a[2].error?.code);
 for(const [client,k,res,expected] of [[user,key,a[0],ctx.paths.root],[other,localKey,a[2],lab.paths('local').root]]){
   const data=await client.run('ssh_output',{...k,operationId:res.operationId,stream:'stdout'});
   assert.equal(data.result.content.trim(),expected);
 }
 const b=await Promise.all([
   operation(other,'ssh_exec',key,{action:'php.version'}),
   operation(user,'db_query',key,{sql:'SELECT 7 * ?',values:[6],databaseId:db}),
 ]);
 assert(b[0].ok&&b[0].result.exitCode===0,'Named SSH '+b[0].error?.code);
 assert(b[1].ok&&Number(b[1].result.rows[0][0])===42,'Bound MySQL '+b[1].error?.code);
 if(ctx.port){
   const live=await cell.probe({op:'info'});
   const own=live.terminals.find(n=>n.includes('Observatory'));
   assert(own&&live.terminals.length>=1);
   await cell.probe({op:'syntheticPty',name:own,input:'printf "heartbeat\\n"'});
 }
 if(ctx.dbeaver)assert.equal(await ctx.dbeaver.select(),42);
 if(ctx.connection){
   const [rows]=await ctx.connection.query('SELECT 42 AS ok');
   assert.equal(rows[0].ok,42);
 }
 record.passes=(record.passes||0)+1;
 const ms=performance.now()-start;
 record.slowest=Math.max(record.slowest||0,ms);
 return ms;
}
async function startPersonal(ctx,saved=false,useExternal=true){
 const {cell,id}=ctx;
 await cell.command('notifications.clearAll');
 await terminal(cell,id);
 if(!saved)await terminal(cell,ctx.localId);
 await waitFor(async()=> (await cell.probe({op:'info'})).terminals.length===2,'two active terminals');
 ctx.port=await startTunnel(cell,id,clientName,!saved,saved);
 if(useExternal)ctx.dbeaver=await openThroughTunnel(ctx.port);
 else {
   const stream=net.createConnection({host:'127.0.0.1',port:ctx.port});
   stream.once('error',()=>{});
   ctx.connection=await mysql.createConnection({...lab.db('reader'),stream});
   ctx.connection.on('error',()=>{});
 }
}
async function closePersonal(ctx) {
 if(ctx.connection){ctx.connection.destroy();ctx.connection=undefined;}
 if(ctx.dbeaver){await ctx.dbeaver.terminate();ctx.dbeaver=undefined;}
}
async function endRound(ctx) {
 const {cell,id,key,port,other,base}=ctx;
 await disconnect(cell,id,true);
 assert(await deniedPort(port),'listener after disconnect');
 await waitFor(async()=> (await cell.probe({op:'counts'})).terminals===1,'drop only this project');
 const old=await other.run('remote_read',{...key,path:ctx.file});
 assert(!old.ok);
 const now=await caps(other,base);
 assert.equal(now.state,'blocked');
 const local=await caps(other,ctx.localBase);
 assert.equal(local.sessionId,ctx.localKey.sessionId);
 ctx.port=undefined;
 await closePersonal(ctx);
}
async function lastRound(ctx){
 const {cell,id,base,user}=ctx;
 await signIn(cell,id);
 ctx.key=keyFor(await caps(user,base));
 assert(ctx.key.sessionId);
}

async function revokeAndSwitch(ctx) {
  const {cell,user,other,base,key,id,localId,localBase,db}=ctx;
  await cell.command('sftpSyncAI.revokeAiAccess',[id]);
  const after=await caps(other,base);
  assert.equal(after.state,'revoked');
  assert(!after.sessionId);
  for(const client of [user,other]) {
    const refused=await operation(client,'db_query',key,{sql:'SELECT 1',databaseId:db});
    assert.equal(refused.error.code,'session_revoked');
    const denied=await operation(client,'ssh_exec',key,{command:'pwd'});
    assert.equal(denied.error.code,'session_revoked');
    const blocked=await client.run('remote_read',{...key,path:ctx.file});
    assert.equal(blocked.error.code,'session_revoked');
  }
  assert.equal(await ctx.dbeaver.select(),42);
  assert.equal((await cell.probe({op:'counts'})).terminals,2);
  assert.equal((await caps(user,base)).state,'revoked');
  const grant=await start(cell,'grantAiAccess',id);
  await ui(cell,'Grant Access');
  await cell.done(grant);
  ctx.key=keyFor(await caps(user,base));
  assert(ctx.key.sessionId&&ctx.key.sessionId!==key.sessionId);
  await checkAccess(ctx);
  const localJob=await start(cell,'setProfile',localId);
  await choose(cell,'QA');
  await choose(cell,'Finish and Switch');
  await cell.done(localJob);
  assert.equal((await caps(other,localBase)).profile,'QA');
  assert.equal((await caps(user,base)).sessionId,ctx.key.sessionId);
  assert.equal(await ctx.dbeaver.select(),42);
  assert.equal((await cell.probe({op:'counts'})).terminals,1);
  const back=await start(cell,'setProfile',localId);
  await choose(cell,'DEV');
  await cell.done(back);
  await signIn(cell,localId);
  ctx.localKey=keyFor(await caps(user,localBase));
  assert(ctx.localKey.sessionId);
  await terminal(cell,localId);
  await checkAccess(ctx);
  record.independentSwitch=true;
  record.revokeAndGrant=true;
}
function costs(){
  const stable=record.samples.filter(s=>s.point.startsWith('active-'));
  const series=[stable.map(x=>x.host[0]),...([0,1,2].map(i=>stable.map(x=>x.stdio[i][0])))];
  record.memory=series.map((values,i)=>{
    const from=Math.min(5,Math.floor(values.length/5));
    const warm=values.slice(from);
    const start=summary(warm.slice(0,5)).median,finish=summary(warm.slice(-5)).median;
    const growth=finish-start;
    const budget=i===0?record.budget.host:record.budget.perStdio;
    return {start,finish,growth,afterWarmup:summary(warm),within:growth<=budget};
  });
}
async function repeated(ctx,n){
  for(let i=0;i<n;++i){
    if(i)await lastRound(ctx);
    await startPersonal(ctx,i>0,false);
    const ms=await checkAccess(ctx);
    await sample(ctx,'active-'+i);
    await endRound(ctx);
    await sleep(350);
    const ended=await sample(ctx,'closed-'+i);
    assert.equal(ended.terminals,1);
    record.cycles=i+1;
    await report('Cycle '+(i+1)+' · '+ms.toFixed(1)+' ms');
  }
}
async function day(ctx,pilot=false){
  await startPersonal(ctx);
  await checkAccess(ctx);
  await listeners(ctx,'active');
  await screenshot(ctx.cell,'endurance-active');
  // T15: leave a real directory page unused beyond its ten-minute limit.
  // The client, grant and SFTP session remain active throughout the wait.
  const list=cursor=>ctx.user.run('remote_list',{...ctx.key,path:'.',limit:1,...(cursor?{cursor}:{})});
  const first=await list();
  assert(first.ok&&first.result.entries.length===1&&first.result.cursor,'Expected an open directory page');
  const continuation=first.result.cursor;
  record.dayStart=new Date().toISOString();
  const start=performance.now();
  const duration=pilot?5000:(8*60*60+90)*1000;
  const interval=pilot?1200:120000;
  record.expectedMs=duration;
  let index=0,previous=start;
  for(;;){
    const t=performance.now();
    record.longestGapMs=Math.max(record.longestGapMs||0,t-previous);
    previous=t;
    const elapsed=t-start;
    const ms=await checkAccess(ctx);
    if(!record.directoryPage && (pilot||elapsed>=660000)){
      const current=await caps(ctx.user,ctx.base);
      assert.equal(current.sessionId,ctx.key.sessionId);
      const page=await list(continuation);
      record.directoryPage={ageMs:Math.round(performance.now()-start),
        sameSession:true,accepted:page.ok,reason:page.error?.code};
      if(pilot)assert(page.ok);
      else {
        assert(!page.ok&&page.error.code==='cursor_expired');
        assert.equal(page.result?.entries,undefined);
      }
    }
    const row=await sample(ctx,'active-'+index);
    assert.equal(row.terminals,2);
    row.elapsedMs=Math.round(elapsed);
    row.workMs=Math.round(ms);
    ++index;
    record.elapsedMs=row.elapsedMs;
    record.lastHeartbeat=row.utc;
    await report('Heartbeat '+index+' · '+Math.floor(elapsed/1000)+' s');
    if(elapsed>=duration)break;
    await sleep(Math.max(0,Math.min(index*interval,duration)-(performance.now()-start)));
  }
  record.dayEnd=new Date().toISOString();
  if(!pilot){
    assert(performance.now()-start>=8*60*60*1000);
    assert(Date.parse(record.dayEnd)-Date.parse(record.dayStart)>=8*60*60*1000);
    assert(index>=240);
    assert(record.longestGapMs<interval*2);
    assert(record.directoryPage.ageMs>=600000);
  }
  await checkPair(ctx);
  await revokeAndSwitch(ctx);
  await ctx.dbeaver.quit();
  ctx.dbeaver=undefined;
  await endRound(ctx);
}
async function run(cell){
  assert(['cycles','pilot','day','cycle-pilot'].includes(mode));
  assert.equal(cell.editor,'vscode');
  const ctx=await prepare(cell);
  try{
    if(mode==='cycles'||mode==='cycle-pilot')await repeated(ctx,mode==='cycles'?50:3);
    else await day(ctx,mode==='pilot');
    const local=await operation(ctx.other,'ssh_exec',ctx.localKey,{command:'pwd'});
    assert.equal(local.result.exitCode,0);
    record.localSurvived=true;
    await disconnect(cell,ctx.localId,true);
    await sleep(2000);
    const last=await sample(ctx,'clean');
    assert.equal(last.terminals,0);
    await listeners(ctx,'afterDisconnect');
    assert.equal(record.sockets.at(-1).listening,record.sockets[0].listening);
    costs();
    assert(record.memory.every(m=>m.within),'Memory growth over budget');
    const logs=path.join(cell.data,'logs');
    const paths=(await fs.readdir(logs,{recursive:true})).filter(s=>s.endsWith('exthost.log'));
    let errors=0;
    for(const log of paths){
      const data=await fs.readFile(path.join(logs,log),'utf8');
      errors+=data.split(/\r?\n/).filter(s=>/unhandled (?:promise|rejection)|uncaught exception|MaxListenersExceededWarning/i.test(s)).length;
    }
    record.hostLogs=paths.length;
    record.unhandled=errors;
    assert.equal(errors,0);
    record.completed=new Date().toISOString();
    await report('Complete · '+mode);
  }finally{await closePersonal(ctx);}
}
if(require.main===module)void execute(run);
module.exports={prepare,checkAccess,signIn,disconnect,sample,terminal,checkPair};
