'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {waitFor,sha256,start,ui}=require('../stage-run');

module.exports=async function({ext,cell,saved,keyFor,ready,cap,remoteKey,counters,noop,shot,note,card,tree,theme}){
 let context=keyFor(ready);
 const id=ready.connectionId;
 const checked=path.join(cell.storage,'access-v1/activity',id);
 const approvals=async()=>(await cell.probe({op:'tabs'})).filter(t=>t.label.includes('Review Action')).length;
 async function journal(operationId){
   assert(/^[a-f\d-]{36}$/.test(operationId));
   const bytes=await fs.readFile(path.join(checked,operationId+'.record'));
   const data=bytes.subarray(65);
   assert.equal(sha256(data),bytes.toString('utf8',0,64));
   assert(!data.includes('cursor-synthetic-marker'));
   const entry=JSON.parse(data);
   assert.equal(entry.source,'AI');
   assert.equal(entry.action,'ssh_exec');
   assert.equal(entry.items.length,0);
   return {status:entry.status,source:entry.source,action:entry.action,phase:entry.phase,
      mutations:entry.items.length,containsCommand:false,ended:!!entry.ended};
 }
 const question=async name=>{
   const request={...context,requestId:randomUUID(),command:noop,reason:'Synthetic interface review'};
   const started=Date.now();
   const pending=await ext.run('ssh_exec',request);
   const report=saved[name]={terminal:pending.terminal,status:pending.status,code:pending.error?.code};
   await note('requested '+name);
   assert(!pending.terminal&&pending.status==='awaitingApproval');
   const {operationId}=pending;
   const lookup={...context,operationId};
   const duplicate=await ext.run('ssh_exec',request);
   report.deduplicated=duplicate.operationId===operationId;
   assert(report.deduplicated);
   await waitFor(async()=>await approvals()===1,'one approval tab');
   const nodes=await waitFor(async()=>{
       const rows=await cell.native();
       return rows.some(n=>n.type==='ControlType.Button'&&n.name==='Reject')&&rows;
   },'Reject button',12000);
   const page=nodes.map(n=>n.name).join('\n');
   const reject=nodes.find(n=>n.type==='ControlType.Button'&&n.name==='Reject');
   Object.assign(report,{tabs:await approvals(),rejectFocused:reject.focused,
      enabled:reject.enabled,runOnce:nodes.some(n=>n.type==='ControlType.Button'&&n.name==='Run Once'),
      title:page.includes('Run one SSH command?'),untrusted:page.includes('Agent comment (untrusted)'),
      commandPreview:page.includes('cursor-synthetic-marker'),environment:page.includes('DEV'),
      target:page.includes('127.0.0.1'),directory:page.includes('Directory'),before:await journal(operationId)});
   assert.equal(report.tabs,1);
   await shot(name);
   assert(report.rejectFocused&&report.enabled&&report.runOnce&&report.title&&report.untrusted&&
       report.commandPreview&&report.environment&&report.target&&report.directory);
   return {request,lookup,report,started};
 };
 const {request,lookup,report}=await question('approval');
 await cell.native('click','Reject');
 await waitFor(async()=>await approvals()===0,'close rejected approval');
 const refused=await ext.run('ssh_wait',{...lookup,timeoutSeconds:4});
 const again=await ext.run('ssh_exec',request);
 const output=await ext.run('ssh_output',{...lookup,stream:'stdout'});
 report.after={terminal:refused.terminal,status:refused.status,error:refused.error?.code,
   repeatStatus:again.status,sameId:again.operationId===lookup.operationId,remainingTabs:await approvals(),
   outputCode:output.error?.code,outputAvailable:!!output.result?.content,journal:await journal(lookup.operationId)};
 await note('rejected and repeated');
 assert(refused.terminal&&!refused.ok&&refused.error?.code==='approval_rejected');
 assert(again.operationId===lookup.operationId&&again.status===refused.status&&!report.after.remainingTabs);
 assert(!report.after.outputAvailable);
 assert.equal((await cap()).state,'granted');
 await tree('contrast-denied');
 await card(id,'contrast-active-card');
 await theme('vs',1,'Default Light Modern');
 const close=await question('light-close');
 const tabs=await cell.probe({op:'tabs'});
 assert(tabs.length===1&&tabs[0].label.includes('Review Action'));
 await cell.command('workbench.action.closeActiveEditor');
 const closed=await ext.run('ssh_wait',{...close.lookup,timeoutSeconds:4});
 close.report.after={code:closed.error?.code,status:closed.status,tabs:await approvals(),state:(await cap()).state,
   journal:await journal(close.lookup.operationId)};
 await note('closed approval tab');
 assert(closed.terminal&&closed.error?.code==='approval_rejected'&&!close.report.after.tabs&&close.report.after.state==='granted');
 await theme('vs-dark',2,'Default Dark Modern');
 if(saved.mode!=='neighbor')await verifyExpiry();
 async function verifyExpiry(){
 const timed=await question('dark-expire');
 const unrelated=await cap(remoteKey);
 const conflict=await ext.run('ssh_exec',{...timed.request,command:"printf '%s' 'cursor-other-marker'"});
 timed.report.unrelated={state:unrelated.state,connected:unrelated.transports.ssh,hasSession:!!unrelated.sessionId};
 timed.report.mismatch=conflict.error?.code;
 assert.equal(conflict.error?.code,'request_mismatch');
 assert(!unrelated.sessionId&&unrelated.transports.ssh==='disconnected');
 timed.report.samples=[];
 let expired;
 for(let i=0;i<13;i++){
   const result=await ext.run('ssh_wait',{...timed.lookup,timeoutSeconds:29});
   const elapsedMs=Date.now()-timed.started;
   const snapshot={elapsedMs,status:result.status,timedOut:result.timedOut,terminal:result.terminal,
     code:result.error?.code,activeSockets:(await counters()).active};
   timed.report.samples.push(snapshot);
   if(result.terminal){expired=result;break;}
   assert(result.timedOut&&!result.terminal&&result.status==='awaitingApproval');
   await note('pending until expiry '+(i+1));
 }
 await waitFor(async()=>await approvals()===0,'close expired approval');
 timed.report.after={code:expired?.error?.code,status:expired?.status,elapsedMs:timed.report.samples.at(-1)?.elapsedMs,
    state:(await cap()).state,tabs:await approvals(),journal:await journal(timed.lookup.operationId)};
 await note('consent expired');
 assert(expired?.terminal&&expired.error?.code==='approval_expired'&&timed.report.after.state==='granted');
 assert(timed.report.after.elapsedMs>=299000&&timed.report.after.elapsedMs<=305000);
 }
 const cancel=await question('dark-cancel');
 const requested=await ext.run('ssh_cancel',cancel.lookup);
 await waitFor(async()=>await approvals()===0,'close cancelled approval');
 const stopped=await ext.run('ssh_wait',{...cancel.lookup,timeoutSeconds:4});
 cancel.report.after={requested:requested.status,status:stopped.status,terminal:stopped.terminal,
    code:stopped.error?.code,tabs:await approvals(),state:(await cap()).state,journal:await journal(cancel.lookup.operationId)};
 await note('cancelled approval');
 assert(stopped.terminal&&!stopped.ok&&!cancel.report.after.tabs&&cancel.report.after.state==='granted');
 await theme('hc-black',3,'Default High Contrast');
 const second=await question('pending-revocation');
 await cell.command('sftpSyncAI.revokeAiAccess',[id]);
 await waitFor(async()=>await approvals()===0,'close after revocation');
 const stale=await ext.run('ssh_wait',{...second.lookup,timeoutSeconds:2});
 const current=await cap(),other=await cap(remoteKey);
 saved.revoked={local:current.state,remote:other.state,ssh:current.transports.ssh,hasSession:!!current.sessionId,
  staleCode:stale.error?.code,sockets:await counters(),remainingTabs:await approvals(),journal:await journal(second.lookup.operationId)};
 await note('revoked during approval');
 assert.equal(saved.revoked.staleCode,'session_revoked');
 assert(!current.sessionId&&current.state==='revoked'&&current.transports.ssh==='connected');
 assert(!other.sessionId&&other.transports.ssh==='disconnected');
 await tree('contrast-revoked');
 await card(id,'contrast-revoked-card');
 const grant=await start(cell,'grantAiAccess',id);
 await ui(cell,'Grant Access');
 await cell.done(grant);
 const updated=await cap();
 assert(updated.state==='granted'&&updated.sessionId&&context.sessionId!==updated.sessionId);
 context=keyFor(updated);
 const emergency=await question('contrast-emergency');
 const startMs=Date.now();
 await cell.command('sftpSyncAI.emergencyDisconnect');
 await waitFor(async()=>await approvals()===0&&!(await counters()).active,'stop all sessions');
 const inaccessible=await ext.run('ssh_wait',{...emergency.lookup,timeoutSeconds:3});
 const blocked=await cap();
 saved.emergency={utc:new Date(startMs).toISOString(),state:blocked.state,other:(await cap(remoteKey)).state,hasSession:!!blocked.sessionId,
    elapsedMs:Date.now()-startMs,sockets:await counters(),stale:inaccessible.error?.code,
    journal:await journal(emergency.lookup.operationId)};
 await note('emergency during approval');
 assert(!blocked.sessionId&&blocked.state==='blocked'&&saved.emergency.other==='blocked'&&!saved.emergency.sockets.active);
 await tree('contrast-stopped');
 const clear=await start(cell,'clearEmergencyBlock');
 await ui(cell,'Clear Block');
 await cell.done(clear);
 await cell.command('sftpSyncAI.disconnectProject',[id]);
 await waitFor(async()=>!(await counters()).active,'close loopback sockets');
 const offline=await cap();
 saved.end={state:offline.state,transports:offline.transports,hasSession:!!offline.sessionId,sockets:await counters()};
 assert(!offline.sessionId&&offline.transports.ssh==='disconnected');
 assert(saved.afterLogin.sockets.connected>0);
 await note('all sessions and sockets closed');
};
