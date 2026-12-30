'use strict';
const fs=require('node:fs/promises');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {waitFor,sleep,ui,choose,start}=require('../stage-run');
const {policy}=require('../installed-mcp');
const {folderState,setFolders,route,key,active}=require('./shared');
module.exports=async function multi(ctx){
 const {cell,saved,initial,fixtures,note,listed,save,upload,file,client,names,changed,read,expect,metrics,configFile}=ctx;
 const scopes={};
 const command=(target,name='old.txt')=>client.run('upload_files',{...target,requestId:randomUUID(),paths:[name]});
 async function allow(roots,slot){
   await policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',key(roots[slot]).connectionId);
   const actual=await active(ctx,roots,slot);
   assert(actual.sessionId);
   return actual;
 }
 async function throughSdk(target,alias,name){
   const reply=await command(target,name);
   assert(reply.ok&&reply.uploaded===1);
   await expect(alias,name,await fs.readFile(file(alias,name),'utf8'));
 }
 async function verifyRejection(what,target,expected){
   const rejected=await command(target,'blocked.txt');
   (saved.rejections??={})[what]={code:rejected.error?.code,accepted:!!rejected.operationId};
   assert(!rejected.ok&&!rejected.operationId&&expected.includes(rejected.error?.code));
 }
 async function oldUri(slot,label){
   const old=await upload(slot,'blocked.txt');
   const result=await waitFor(async()=>{
     const current=await cell.probe({op:'job',id:old.id});
     return current.status!=='pending'&&current.status;
   },'stale command '+label,8500);
   await fs.writeFile(file(slot,label+'.watch'),'inactive watch');
   await sleep(900);
   for(const alias of Object.keys(fixtures)){
     assert.equal(await read(alias,'blocked.txt'),undefined);
     assert.equal(await read(alias,label+'.watch'),undefined);
   }
   (saved.oldUri??={})[label]={result,noUpload:true};
 }
 async function observed(name){
    const r=await listed();
    const expected=r.workspaces?.flatMap(w=>w.connections.map(c=>c.name)).sort();
    const items=cell.cdp?await cell.cdp.evaluate("Array.from(document.querySelectorAll('[role=treeitem]')).filter(n=>n.offsetWidth&&n.offsetHeight).map(n=>n.getAttribute('aria-label')||n.innerText||'')"):
      (await cell.native()).filter(n=>n.type==='ControlType.TreeItem').map(n=>n.name);
    const projects=items.filter(n=>n.includes('Local · ')||n.includes('Remote · '));
    const seen=Object.values(names).filter(n=>projects.some(label=>label.includes(n))).sort();
    (saved.tree??={})[name]={expected,seen};
    await cell.shot(name);
    assert.deepEqual(seen,expected);
 }
 assert(initial.trusted&&initial.trustEnabled);
 await cell.command('workbench.view.extension.sftp');
 const pinned=await cell.mcp('launcher',true);
 const initialRoots=await route(ctx,['A']);
 await save('A','file.txt','first save');
 await expect('A','file.txt','first save');
 saved.initialRoute={discovery:(await pinned.run('conflicts_workspaces',{})).workspaces?.length};
 await note('verified first Local transfer');
 await setFolders(ctx,['A','B'],'added-second');
 const two=await route(ctx,['A','B']);
 assert.equal(initialRoots.A.bucket,two.A.bucket);
 saved.secondRoute={pinned:(await pinned.run('conflicts_workspaces',{})).workspaces?.length};
 await save('B','file.txt','sibling');
 await expect('B','file.txt','sibling');
 assert.equal(await read('A','file.txt'),'first save');
 await note('independent second transfer');
 await cell.command('workbench.view.extension.sftp');await sleep(600);
 await observed('two-roots');
 scopes.A=await allow(two,'A');
 await throughSdk(scopes.A,'A','old.txt');
 scopes.B=await allow(two,'B');
 await throughSdk(scopes.B,'B','old.txt');
 await note('separate active owner grants and SDK uploads');
 await setFolders(ctx,['A','B','C'],'added-third');
 const three=await route(ctx,['A','B','C']);
 await fs.writeFile(file('C','new.watch'),'added root');
 await expect('C','new.watch','added root');
 await note('watcher on added root');
 await setFolders(ctx,['A','C','B'],'reordered');
 const reordered=await route(ctx,['A','B','C']);
 saved.reorder={};
 for(const name of ['A','B','C']){
    assert.deepEqual(key(three[name]),key(reordered[name]));
    const owner=await active(ctx,reordered,name);
    if(scopes[name])assert.equal(owner.sessionId,scopes[name].sessionId);
    saved.reorder[name]={sameTarget:true,sameSession:!!scopes[name]};
 }
 await throughSdk(scopes.A,'A','ready.txt');
 await throughSdk(scopes.B,'B','ready.txt');
 await observed('three-roots');
 await note('verified reorder');
 await fs.writeFile(configFile('B'),'{"name":"incomplete",\n');
 await route(ctx,['A','B','C'],{invalid:['B']});
 await waitFor(async()=>!(fixtures.B.activeConnections)&&(await cell.state()).diagnostics.B>0,'close invalid root');
 await cell.capture('broken');
 await verifyRejection('broken',scopes.B,['wrong_connection','session_revoked','connection_required']);
 await oldUri('B','broken');
 await throughSdk(scopes.A,'A','test.txt');
 await fs.writeFile(file('C','independent.watch'),'independent');
 await expect('C','independent.watch','independent');
 await observed('bad-config');
 await note('broken JSON isolated');
 await changed('B');
 const repaired=await route(ctx,['A','B','C']);
 const restored=await active(ctx,repaired,'B');
 assert(restored.sessionId&&restored.sessionId!==scopes.B.sessionId);
 await verifyRejection('repaired',scopes.B,['session_revoked']);
 scopes.B=restored;
 await throughSdk(scopes.B,'B','test.txt');
 assert.equal((await cell.capture('repaired')).diagnostics.B,0);
 await note('new session after repair');
 await changed('C','D');
 await waitFor(async()=>!fixtures.C.activeConnections&&
      (await client.run('get_capabilities',key(three.C))).state==='blocked','changed endpoint blocked');
 await fs.writeFile(file('C','before.watch'),'must not replay');
 await save('C','file.txt','unconfirmed target');
 await sleep(800);
 assert(!fixtures.D.sandbox.connectionCount&&!await read('C','before.watch'));
 const confirm=await start(cell,'projectAccess',key(three.C).connectionId);
 await choose(cell,'Confirm Destination');
 await ui(cell,'Confirm Destination');
 await cell.done(confirm);
 await sleep(500);
 assert(!fixtures.D.sandbox.connectionCount);
 await fs.writeFile(file('C','after.watch'),'confirmed target');
 await expect('D','after.watch','confirmed target');
 assert(!await read('C','after.watch')&&!await read('D','before.watch')&&!await read('D','file.txt'));
 saved.rebound={oldSocketClosed:!fixtures.C.activeConnections,oldWatchSkipped:true,newWatchOnNewPort:true};
 await note('external port changes require owner review');
 await setFolders(ctx,['A','B'],'removed-third');
 await route(ctx,['A','B']);
 await waitFor(()=>!fixtures.D.activeConnections,'retired transport');
 await verifyRejection('removed',key(three.C),['wrong_workspace']);
 await oldUri('C','retired');
 await save('B','ready.txt','before first-root removal');
 await expect('B','ready.txt','before first-root removal');
 await note('old URI after removal refused');
 await setFolders(ctx,['B'],'removed-first');
 const onlyB=await route(ctx,['B']);
 await waitFor(()=>!fixtures.A.activeConnections&&!fixtures.B.activeConnections,'host cleanup');
 assert(saved.changes['removed-first'].hostsChanged);
 const wrong=await pinned.run('conflicts_workspaces',{});
 saved.pinnedAfterRemoval={error:wrong.error?.code,listed:wrong.workspaces?.length||0};
 assert(!wrong.ok&&saved.pinnedAfterRemoval.listed===0);
 await verifyRejection('first',scopes.A,['wrong_workspace']);
 await verifyRejection('survivor',scopes.B,['session_revoked']);
 await oldUri('A','removed');
 const surviving=await active(ctx,onlyB,'B');
 assert(surviving.connectionId===scopes.B.connectionId&&surviving.sessionId!==scopes.B.sessionId);
 await save('B','ready.txt','after first-root removal');
 await expect('B','ready.txt','after first-root removal');
 await note('verified first-root removal');
 const prior=await cell.state();
 await cell.start('workbench.action.restartExtensionHost',[]).catch(()=>undefined);
 await folderState(ctx,['B'],'restarted',{newHost:true,before:prior,trust:true});
 await route(ctx,['B']);
 await verifyRejection('explicitRestart',surviving,['session_revoked']);
 await fs.writeFile(file('B','restarted.watch'),'new host');
 await expect('B','restarted.watch','new host');
 await note('explicit host restart');
 const trusted=await cell.state();
 await cell.probe({op:'rootChange',roots:['B','E']});
 await folderState(ctx,['B','E'],'trust-denied',{before:trusted,trust:false,deny:true});
 await waitFor(()=>!fixtures.B.activeConnections,'loss of trust closed B');
 const denied=await listed();
 await fs.writeFile(file('E','denied.watch'),'new denied');
 await fs.writeFile(file('B','denied.watch'),'old denied');
 await sleep(850);
 assert(!denied.ok&&!(await read('B','denied.watch'))&&!fixtures.E.sandbox.connectionCount);
 saved.trustDenied={code:denied.error?.code,connections:metrics()};
 await cell.shot('restricted-roots');
 await note('transition to untrusted workspace');
};
