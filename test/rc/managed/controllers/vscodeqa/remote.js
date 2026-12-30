'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {sleep,waitFor,waitText,sha256,ui,start,choose}=require('../stage-run');
const {remoteLogin,setting,input}=require('../installed-remote');
const {sshPolicy,keyFor}=require('../installed-mcp');
const {resizePane}=require('../installed-manual-ui');
const {journal}=require('../installed-history');
const observe=require('./notices');

module.exports=async function remoteChecks(ctx,{file,original,digest,remote,checkpoint,status}){
 const {cell,view,record,base,cap,client}=ctx;
 const id=base.connectionId;
 await setting(cell,id,'Private Staging Directory',ctx.paths.private,'Confirm Private Directory');
 record.login=await remoteLogin(cell,id,false);
 assert(record.login.known&&record.login.answered);
 assert.equal((await cap()).state,'awaitingGrant');
 await cell.command('workbench.view.extension.sftp');
 await view.theme(1,'vs','Default Light Modern');
 await view.size(1100,970);
 record.sidebarWidth=await resizePane(ctx,206);
 assert(record.sidebarWidth>=150&&record.sidebarWidth<=220);
 await status('light-awaiting','PROD · Remote · Connected · AI Manual · Awaiting grant');
 const menu=await view.context(remote,'light-remote-menu');
 assert(menu.includes('Grant AI Access')&&menu.includes('Unpublished Changes'));
 record.awaitingGrantActions={grantAndRevoke:menu.includes('Revoke AI Access')};
 if(record.awaitingGrantActions.grantAndRevoke)record.findings.push('Both Grant and Revoke shown while awaiting a grant');
 await view.selectMenu('Grant AI Access');
 await waitText(cell,'Grant Access');
 await view.shot('light-grant');await ui(cell,'Grant Access');
 const core=await cap();
 assert(core.sessionId&&core.state==='granted');
 const target=keyFor(core);
 await sleep(500);
 const granted=await view.context(remote,'light-active-menu');
 if(!granted.includes('Revoke AI Access')||granted.includes('Grant AI Access'))record.findings.push('Incorrect active AI menu');
 await view.escape();
 const commands=await view.context(file,'light-file-menu');
 assert(commands.includes('Download As')&&commands.includes('Replace from Local File')&&!commands.includes('Edit in Local'));
 await view.selectMenu('Open Remote File');
 const doc=await waitFor(async()=>{const r=await cell.probe({op:'remoteState'});return r.found&&r;},'opened selected Remote file');
 assert.equal(doc.normalizedHash,sha256(Buffer.from(original)));assert.equal(doc.lang,'php');
 await status('light-published','PROD · Remote · Connected · AI Manual · Active','Published · Ctrl+S local');
 const card=await start(cell,'projectAccess',id);await waitText(cell,'Revoke AI Access');
 await view.keyboardCheck('light-remote-card','Orchid Books');
 await view.fileOptions('Remote',['Ctrl+S','Save locally','utf-8'],'light-remote-options');
 await view.escape();await cell.done(card);
 await checkpoint('light theme, 206px split, manual grant, file menu and active editor');
 const prior=(await journal(cell,id)).length;
 const pages=await observe(ctx,'pages',async()=>{
   let offset=0,revision,content='',count=0;
   while(offset!=null){
      assert(count<100);
      const response=await client.run('remote_read',{...target,path:file,maxBytes:181,offset,
        ...(revision?{expectedRevision:revision}:{})});
      assert(response.ok&&response.result.revision);
      const page=response.result;
      if(revision)assert.equal(page.revision,revision);
      revision=page.revision;content+=page.content;count++;
      if(page.nextOffset!=null)assert(page.nextOffset>offset);
      offset=page.nextOffset;
   }
   assert.equal(content,original);assert(count>20);
   record.pages={count,bytes:Buffer.byteLength(content),singleRevision:true,hash:sha256(Buffer.from(content))};
 });
 observe.quiet(pages);
 assert.equal((await journal(cell,id)).length,prior);
 await checkpoint('one remote revision across quiet MCP pages');
 await view.theme(3,'hc-black','Default High Contrast');
 await cell.probe({op:'autoSave',mode:'afterDelay'});
 const initial=sha256(Buffer.from(original));
 let content=original;
 const saves=await observe(ctx,'autosaves',async()=>{
   for(let i=1;i<=5;i++){
      const before='EDIT-0'+(i-1),after='EDIT-0'+i;
      content=content.replace(before,after);
      const edit=await cell.probe({op:'remoteEdit',before,after});
      assert(edit.dirty);
      await waitFor(async()=>{const r=await cell.probe({op:'remoteState',match:after});return r.found&&!r.dirty&&r.matches;},'real automatic save',8000);
      assert.equal(digest(),initial);
   }
 });
 observe.quiet(saves);
 assert.equal((await journal(cell,id)).length,prior);
 await cell.probe({op:'autoSave',mode:'off'});
 record.autoSave={events:5,serverUnchanged:true,activityGrowth:0};
 await status('contrast-draft','PROD · Remote · Connected · AI Manual · Active','Local changes · Ctrl+S local');
 async function manage(action,screen){
   // The document binds Save to Server, but a palette command must not
   // silently pick that site to manage permissions or revoke access.
   await view.palette(action);
   await waitText(cell,'Choose a connection and profile');
   const choices=await view.picker();
   assert(choices.title.includes('Choose a connection and profile'));
   assert(choices.rows.some(row=>row.label.includes('Orchid Books')));
   assert(choices.rows.some(row=>row.label.includes('Ledger Press')));
   assert.equal((await cap()).state,'granted');
   await view.shot(screen);
   await choose(cell,'Orchid Books');
 }
 await manage('Project Access','contrast-target-selector');
 await waitText(cell,'Manage AI Permissions');
 const active=await view.picker();
 assert(active.title.includes('Orchid Books')&&!active.title.includes('Choose a connection and profile'));
 await view.keyboardCheck('contrast-access','Unpublished Changes');
 await view.escape();
 await checkpoint('contrast theme, silent local autosaves and focused Remote card');
 await view.palette('Save to Server','contrast-publish-command');
 await waitFor(()=>digest()===sha256(Buffer.from(content)),'explicit publication via palette',17000);
 await status('contrast-published','PROD · Remote · Connected · AI Manual · Active','Published · Ctrl+S local');
 const history=await journal(cell,id);
 record.published={digest:digest(),groups:history.slice(prior).map(v=>({status:v.status,source:v.source,action:v.action}))};
 assert.equal(history.length,prior+1);
 await checkpoint('explicit publication from active document without reselecting a project');
 await sshPolicy(cell,'Ask Every Time',id);
 const exact=keyFor(await cap());
 const action={...exact,requestId:randomUUID(),command:"printf '%s' 'synthetic-t59'",reason:'Synthetic interface review'};
 const a=await client.run('ssh_exec',action);
 const b=await client.run('ssh_exec',action);
 assert(a.status==='awaitingApproval'&&a.operationId===b.operationId);
 const tabs=async()=>(await cell.probe({op:'tabs'})).filter(t=>t.label.includes('Review Action')).length;
 await waitFor(async()=>await tabs()===1,'one review tab');
 // A webview tab may already exist while its isolated renderer is still blank.
 // Wait for painted content inside the editor area, excluding tabs and tree.
 const clip=await view.call(()=>{
    const r=document.querySelector('.part.editor').getBoundingClientRect();
    return {x:Math.ceil(r.left+15),y:Math.ceil(r.top+50),width:500,height:270,scale:1};
 });
 const paintedBytes=await waitFor(async()=>{
    const {data}=await cell.cdp.send('Page.captureScreenshot',{format:'png',clip,captureBeyondViewport:false});
    const bytes=Buffer.byteLength(data,'base64');
    return bytes>6000&&bytes;
 },'painted consent content',10000);
 await sleep(520);await view.shot('contrast-consent');
 record.consent={deduplicated:true,tabs:await tabs(),paintedBytes};
 assert.equal(record.consent.tabs,1);
 const cancel=await client.run('ssh_cancel',{...exact,operationId:a.operationId});
 assert.equal(cancel.status,'cancelRequested');
 const stopped=await client.run('ssh_wait',{...exact,operationId:a.operationId,timeoutSeconds:4});
 assert(stopped.terminal&&stopped.status==='cancelled');
 await waitFor(async()=>!(await tabs()),'review closed');
 const replay=await client.run('ssh_exec',action);
 assert(replay.operationId===a.operationId&&replay.status==='cancelled'&&!await tabs());
 const current=await journal(cell,id);
 const entry=current.find(r=>r.operationId===a.operationId);
 assert(entry&&entry.items.length===0&&entry.source==='AI'&&entry.status==='cancelled'&&!JSON.stringify(entry).includes('synthetic-t59'));
 Object.assign(record.consent,{cancelled:true,noDispatch:true,noRepeatAfterCancellation:true});
 await checkpoint('one consent and no SSH dispatch for cancelled duplicate');
 await cell.command('workbench.action.closeAllEditors');
 assert.equal((await cell.probe({op:'tabs'})).length,0);
 await status('contrast-closed-active','PROD · Remote · Connected · AI Manual · Active');
 assert.equal((await cap()).state,'granted');
 await view.context(file,'reopen-published-file');
 await view.selectMenu('Open Remote File');
 await waitFor(async()=>(await cell.probe({op:'remoteState'})).normalizedHash===record.published.digest,'reopen published file');
 await checkpoint('active access remains visible with no tabs open');
 await cell.command('notifications.clearAll');
 const missing=await start(cell,'openRemoteFile',id);
 await input(cell,'File path relative',file+'.missing');
 await cell.done(missing);
 const error=await waitFor(()=>view.call(()=>{
    const n=Array.from(document.querySelectorAll('.notification-toast')).find(t=>t.innerText.includes('SFTP'));
    if(!n)return;
    const message=n.querySelector('.notification-list-item-message')?.innerText||'';
    const actions=Array.from(n.querySelectorAll('.monaco-button')).map(b=>b.innerText.trim()).filter(Boolean);
    return actions.length?{named:message.includes('Orchid Books'),environment:message.includes('PROD'),actions}:null;
 }), 'actionable missing-file message',7000);
 record.errorAction=error;
 if(!error.named||!error.environment)record.findings.push('Missing-file notification omits the site or environment');
 await view.shot('contrast-missing');
 await cell.command('notifications.clearAll');
 await manage('Revoke AI Access','contrast-revoke-selector');
 await waitFor(async()=>(await cap()).state==='revoked','live rights revoked from palette',8000);
 const old=await client.run('remote_read',{...exact,path:file,maxBytes:64});
 assert.equal(old.error?.code,'session_revoked');
 const revoked=await cap();
 assert(revoked.transports.ssh==='connected'&&!revoked.sessionId);
 record.revoked={code:old.error.code,personalConnection:revoked.transports.ssh};
 await status('contrast-revoked','PROD · Remote · Connected · AI Manual · Revoked');
 const disabled=await view.context(remote,'contrast-revoked-menu');
 if(!disabled.includes('Grant AI Access')||disabled.includes('Revoke AI Access'))record.findings.push('Incorrect revoked AI menu');
 await view.escape();
 await checkpoint('error action and revoke with personal transport retained');
};
