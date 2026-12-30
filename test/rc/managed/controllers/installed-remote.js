const {waitFor,sleep,sha256,record,report,cellSetup,ui,text,waitText,choose,enter,start,screenshot,lab}=require('./stage-run');
const {execute,policy,keyFor}=require('./installed-mcp');
const fs=require('node:fs/promises');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const escape=async cell=>cell.cdp ? cell.cdp.key('Escape','Escape',27) : cell.native('key','escape');
async function input(cell,expected,value,secret=false){
  if(cell.cdp) {
    await waitFor(async()=>{
      const hint=await cell.cdp.evaluate("(()=>{const q=document.querySelector('.quick-input-widget'); return q?.offsetWidth ? q.innerText+' '+q.querySelector('input')?.getAttribute('aria-label'):'';})()");
      return hint&&hint.includes(expected);
    },'prompt '+expected,13000);
    await sleep(220);
    await enter(cell,value);
  }else{
    await waitText(cell,expected);
    const run=async()=>{try{return await cell.native('enter',value,{secret,expected});}catch(e){if(!/missing_or_ambiguous|not_focused|changing_foreground|unexpected_prompt/.test(e.message))throw e;}};
    await waitFor(run,'Input '+expected,12000);
    await sleep(640);
    if((await text(cell)).includes(expected)&&(await cell.native()).some(n=>n.type==='ControlType.Edit'&&n.focused)){
      await cell.native('key','enter');await sleep(450);
    }
  }
}
async function setRemote(cell,site='remote',name='Winter Studio',autoPolicy=false) {
 const ssh=lab.ssh('full'),paths=lab.paths(site);
 const job=await start(cell,'setUpProjectAccess');
 await choose(cell,'New Remote Connection');
 await input(cell,'Connection name',name);
 await input(cell,'SSH server name',ssh.host);
 await input(cell,'TCP port',String(ssh.port));
 await input(cell,'SSH username',ssh.username);
 await choose(cell,'Password');
 await choose(cell,'Direct SSH');
 await input(cell,'Absolute SFTP root',paths.root);
 await input(cell,'Absolute shell directory',paths.root);
 await choose(cell,'Local');
 await ui(cell,'Save Connection');
 const card=await waitFor(async()=>{
   if((await text(cell)).includes('Manage AI Permissions'))return 'shown';
   const state=await cell.probe({op:'job',id:job.id});
   if(state.status==='pending')return;
   assert.equal(state.status,'done','Remote setup did not finish');
   return 'closed';
 },'project card or clean completion of setup',14000);
 if(card==='shown'){
   await screenshot(cell,'remote-card');
   await escape(cell);
   await cell.done(job);
 }
 const client=await cell.mcp('launcher',true);
 const list=await client.run('conflicts_workspaces',{});
 const match=list.workspaces[0].connections.find(p=>p.name===name);
 assert(match,'Missing Remote connection');
 if(card==='closed'){
   const review=await start(cell,'projectAccess',match.connectionId);
   await waitText(cell,'Manage AI Permissions',12000);
   await screenshot(cell,'remote-card');
   await escape(cell);
   await cell.done(review);
   record.reopenedSetupCards=(record.reopenedSetupCards||0)+1;
 }
 const base={workspace:list.workspaces[0].bucket,connectionId:match.connectionId};
 const initial=await client.run('get_capabilities',base);
 assert.equal(initial.state,'policyRequired');
 assert.equal(initial.fileMode,'remote');
 assert.equal(initial.connectionMode,'manual');
 if(autoPolicy)await policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',base.connectionId,true);
 return {client,base,paths,ssh};
}
async function remoteLogin(cell,id,save=true,mode='Remote'){
 const ssh=lab.ssh('full');
 const job=await start(cell,'connectProject',id);
 await ui(cell,'Connect');
 let known=false,answered=false;
 await waitFor(async()=>{
   const page=await text(cell);
   if(!known&&page.includes('SHA-256')&&page.includes('Accept')){
     assert(page.includes(lab.fingerprint())||page.includes(lab.fingerprint().replace('SHA256:','')),'Unexpected host');
     if(cell.cdp){known=await cell.cdp.click('Accept');if(known){await sleep(300);return false;}}
     else if((await cell.native()).some(n=>n.type==='ControlType.Button'&&n.name==='Accept')){await ui(cell,'Accept');known=true;return false;}
   }
   if(!answered&&/password/i.test(page)&&!page.includes('Use Once')){
     if(cell.cdp){
       const secure=await cell.cdp.evaluate("!!document.querySelector('.quick-input-widget input[type=password]')");
       if(!secure)return false;
       await enter(cell,ssh.password);
     }else{
       const nodes=await cell.native();
       if(!nodes.some(n=>n.protected))return false;
       await cell.native('enter',ssh.password,{secret:true});await sleep(600);
     }
     answered=true;return false;
   }
   if(page.includes('Use Once')){
     await choose(cell,save?'Save in Secret Storage':'Use Once');return false;
   }
   const state=await cell.probe({op:'job',id:job.id});
   if(state.status==='pending')return false;
   assert.equal(state.status,'done','Remote sign-in did not finish');
   return true;
 },'interactive Remote sign-in',22000);
 await waitText(cell,mode+' · Connected');
 return {known,answered};
}
async function setting(cell,id,field,value,button){
 const job=await start(cell,'projectSettings',id);
 await choose(cell,field);
 if(field==='Private Staging Directory')await input(cell,'Existing private absolute path',value);
 else await choose(cell,value);
 if(button)await ui(cell,button);
 await cell.done(job);
}
async function openFile(cell,id,name){
 const job=await start(cell,'openRemoteFile',id);
 await input(cell,'File path relative',name);
 await cell.done(job);
 return waitFor(async()=>{const doc=await cell.probe({op:'remoteState'});return doc.found&&doc;},'opened working document');
}
async function saveKey(cell) {
 if(cell.cdp){
   await cell.cdp.key('s','KeyS',83,2);
 } else await cell.native('key','ctrl+s');
 await sleep(700);
}
function remoteDigest(name,site='remote'){
 const file=lab.paths(site).root+'/'+name;
 return lab.docker('exec',lab.read().id+'-ssh','sha256sum',file).split(' ')[0];
}
function encoded(value,codec) {
 if(codec!=='windows-1251')return Buffer.concat([codec==='bom'?Buffer.from([239,187,191]):Buffer.alloc(0),Buffer.from(value)]);
 const result=[];for(const c of value){
   const code=c.charCodeAt(0);assert(code<128||(code>=0x410&&code<=0x44f));result.push(code<128?code:code-0x410+192);
 }
 return Buffer.from(result);
}
async function run(cell){
 await cellSetup(cell);
 record.installation=await cell.launch();
 await cell.descriptor();
 const {client,base,paths}=await setRemote(cell);
 const id=base.connectionId;
 record.remoteOnly=(await fs.readdir(cell.workspace)).length===0;
 assert(record.remoteOnly);
 const caps=()=>client.run('get_capabilities',base);
 record.beforeLogin=(await caps()).state;
 await report('setup');
 record.auth=await remoteLogin(cell,id);
 const closed=await caps();
 assert.equal(closed.state,'policyRequired');
 await screenshot(cell,'connected');
 await policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',id,true);
 const ready=await caps();
 assert.equal(ready.state,'granted');
 const target=keyFor(ready);
 const call=(name,input)=>client.run(name,{...target,...input});
 const mutate=(name,input)=>call(name,{requestId:randomUUID(),...input});
 const name='remote-'+randomUUID()+'.php';
 let content='<?php\r\n// Первая\n// Вторая\r\necho 12;';
 const file={path:name};
 const body=encoded(content,'utf-8');
 const created=await mutate('remote_write',{...file,mode:'create',content});
 record.created={ok:created.ok,status:created.result?.status,error:created.error?.code};
 await report(record.created);
 assert(created.ok);
 assert.equal(remoteDigest(name),sha256(body));
 const preview=await mutate('remote_patch',{...file,dryRun:true,expectedRevision:created.result.revision,edits:[{oldText:'12',newText:'15'}]});
 record.noPrivateLocation=preview.error?.code;
 assert.equal(record.noPrivateLocation,'safe_commit_unsupported');
 await setting(cell,id,'Private Staging Directory',paths.private,'Confirm Private Directory');
 const pages=await call('remote_list',{path:'.',limit:1});
 record.listed=!!pages.ok;
 const opened=await openFile(cell,id,name);
 assert.equal(opened.lang,'php');
 assert.equal(opened.normalizedHash,sha256(Buffer.from(content.replace(/\r\n/g,'\n'))));
 await cell.probe({op:'remoteEdit',before:'12',after:'13'});
 assert((await cell.probe({op:'remoteState'})).dirty);
 await saveKey(cell);
 await waitFor(async()=>!(await cell.probe({op:'remoteState'})).dirty,'local save',5000);
 assert.equal(remoteDigest(name),sha256(body));
 record.localOnly=true;
 const latest=await call('remote_read',{...file,maxBytes:8});
 const blocked=await mutate('remote_patch',{...file,expectedRevision:latest.result.revision,edits:[{oldText:'12',newText:'16'}]});
 record.dirty=blocked.error?.code;
 assert.equal(record.dirty,'dirty_remote_buffer');
 await screenshot(cell,'unpublished');
 await cell.command('sftpSyncAI.saveToServer');
 content=content.replace('12','13');
 await waitFor(()=>remoteDigest(name)===sha256(Buffer.from(content)),'exact user publication',6000);
 record.manualPublication=true;
 await report('editor save');
 await setting(cell,id,'Ctrl+S','Save to server');
 await cell.probe({op:'autoSave',mode:'afterDelay'});
 await cell.probe({op:'remoteEdit',before:'13',after:'14'});
 await waitFor(async()=>!(await cell.probe({op:'remoteState'})).dirty,'auto save');
 assert.equal(remoteDigest(name),sha256(Buffer.from(content)));
 await saveKey(cell);
 content=content.replace('13','14');
 await waitFor(()=>remoteDigest(name)===sha256(Buffer.from(content)),'explicit Ctrl+S after Auto Save',6000);
 record.publishAfterAutoSave=true;
 const readResult=await call('remote_read',file);
 const patch=await mutate('remote_patch',{...file,expectedRevision:readResult.result.revision,edits:[{oldText:'14',newText:'16'}]});
 assert(patch.ok);
 content=content.replace('14','16');
 assert.equal(remoteDigest(name),sha256(Buffer.from(content)));
 await waitFor(async()=>(await cell.probe({op:'remoteState',match:'16;'})).matches,'clean document refresh');
 record.agentRefresh=true;
 await cell.probe({op:'remoteEdit',before:'16',after:'17'});
 await waitFor(async()=>!(await cell.probe({op:'remoteState'})).dirty,'last local save');
 await sleep(650);
 await cell.command('sftpSyncAI.emergencyDisconnect');
 await sleep(500);
 await screenshot(cell,'offline');
 assert.equal(remoteDigest(name),sha256(Buffer.from(content)));
 assert.deepEqual(await fs.readdir(cell.workspace),[]);
 await cell.closeEditor();
 await sleep(1000);
 record.restart=await cell.launch();
 await cell.descriptor();
 const after=await caps();
 record.afterRestart=after.state;
 assert.equal(after.state,'blocked');
 await cell.command('workbench.view.extension.sftp');
 const job=await start(cell,'unpublishedChanges',id);
 await waitText(cell,name);
 await screenshot(cell,'after-restart');
 await escape(cell);await cell.done(job);
 record.unpublishedSurvived=true;
 assert.equal(remoteDigest(name),sha256(Buffer.from(content)));
 assert.deepEqual(await fs.readdir(cell.workspace),[]);
 record.completed=new Date().toISOString();
 await report('complete');
}
if(require.main===module)void execute(run);
module.exports={setRemote,remoteLogin,setting,openFile,remoteDigest,saveKey,input,escape,encoded};
