'use strict';
// Capture only real, unpacked workbench and Quick Pick surfaces in this lab.
// The synthetic site is seeded and edited through the installed VSIX.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {record,report,cellSetup,waitFor,sleep,write,lab,start,ui,choose,waitText,sha256,Installed,dir,editor,evidence}=require('./stage-run');
const {policy,login,keyFor,sshPolicy}=require('./installed-mcp');
const {setRemote,remoteLogin,setting,openFile,escape,saveKey,remoteDigest}=require('./installed-remote');
const {seedFiles,grant}=require('./installed-b');
const {journal}=require('./installed-history');
assert.equal(editor,'vscode');
const cell=new Installed(editor,dir,{settings:{
  'chat.disableAIFeatures':true,
  'workbench.colorTheme':'Default Light Modern',
  'workbench.startupEditor':'none',
  'workbench.editor.enablePreview':false,
  'workbench.secondarySideBar.defaultVisibility':'hidden',
  'php.validate.enable':false,'editor.fontSize':16,'editor.minimap.enabled':false,
  'editor.stickyScroll.enabled':false,
  'editor.renderWhitespace':'none',
  'files.autoSave':'off',
  'window.title':'Harbor Books'
}});
const file='opening-hours.php', site='public';
const before=[
  '<?php',
  '',
  '$hours = [',
  "    'Mon - Fri' => '09:00 - 18:00',",
  "    'Saturday'  => '10:00 - 16:00',",
  "    'Sunday'    => 'Closed',",
  '];',
  '',
  'foreach ($hours as $day => $time) {',
  '    echo "<p>$day · $time</p>";',
  '}', ''
].join('\n');
const after=before.replace('10:00 - 16:00','10:00 - 17:00');
async function snapshot(name,selector) {
  await cell.cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:3,y:3});
  await sleep(600);
  const clip=selector?await cell.cdp.evaluate("(()=>{const n=document.querySelector("+JSON.stringify(selector)+");if(!n?.offsetWidth) return null;const b=n.getBoundingClientRect();return {x:Math.floor(b.left),y:Math.floor(b.top),width:Math.ceil(b.width),height:Math.ceil(b.height),scale:1}})()"):undefined;
  if(selector)assert(clip);
  const png=await cell.cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,clip});
  const data=Buffer.from(png.data,'base64');
  const out=path.join(dir,name+'.png');
  await fs.writeFile(out,data,{flag:'wx'});
  record.screens.push({name,bytes:data.length,sha256:sha256(data)});
  await report(name);
}
async function size(width,height) {
  await cell.cdp.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  await sleep(350);
}
async function expandSidebar() {
  const box=await cell.cdp.evaluate("(()=>{const r=document.querySelector('.part.sidebar').getBoundingClientRect();return {x:Math.round(r.right),y:Math.round(r.y+r.height/2)}})()");
  const move=(type,x,buttons)=>cell.cdp.send('Input.dispatchMouseEvent',{type,x,y:box.y,buttons,button:'left',clickCount:1});
  await move('mouseMoved',box.x,0);
  await move('mousePressed',box.x,1);
  for(let x=box.x+10;x<505;x+=10)await move('mouseMoved',x,1);
  await move('mouseReleased',500,0);
  await sleep(480);
}
async function run(){
  record.scenario='Tour and Activity cancellation';
  record.screens=[];
  const candidate=await cellSetup(cell);
  record.seed=await seedFiles(cell,candidate,[[file,Buffer.from(before)]],site);
  const local=login('full','local');
  local.name='Website';
  delete local.password;
  local.privateKeyPath=lab.file('client');
  await fs.mkdir(path.dirname(cell.configFile));
  await write(cell.configFile,local);
  record.installation=await cell.launch();
  await cell.descriptor();
  await cell.command('workbench.action.closeAuxiliaryBar').catch(()=>undefined);
  await size(1210,630);
  const {client,base,paths}=await setRemote(cell,site,'Harbor Books');
  const id=base.connectionId;
  const discover=()=>client.run('get_capabilities',base);
  const localId=(await client.run('conflicts_workspaces',{})).workspaces[0].connections.find(c=>c.name==='Website').connectionId;
  await setting(cell,localId,'Environment','DEV');
  await policy(cell,'Disabled','No Files',localId);
  await setting(cell,id,'Environment','DEV');
  await setting(cell,id,'Private Staging Directory',paths.private,'Confirm Private Directory');
  await policy(cell,'Manual','Read and Search',id,true);
  await remoteLogin(cell,id);
  await grant(cell,id);
  await cell.command('workbench.view.extension.sftp');
  await cell.command('notifications.clearAll');
  await expandSidebar();
  await openFile(cell,id,file);
  const state=await discover();
  assert.equal(state.state,'granted');
  const changed=await cell.probe({op:'remoteEdit',before:'10:00 - 16:00',after:'10:00 - 17:00'});
  assert(changed.dirty);
  await saveKey(cell);
  assert.equal(remoteDigest(file,site),sha256(Buffer.from(before)));
  await waitFor(async()=>!(await cell.probe({op:'remoteState'})).dirty,'clean document');
  await snapshot('remote-draft');
  await cell.command('sftpSyncAI.compareWithServer');
  await snapshot('remote-compare');
  await cell.command('workbench.action.closeActiveEditor');
  await size(1210,1020);
  const card=await start(cell,'projectAccess',id);
  await waitText(cell,'Revoke AI Access');
  await snapshot('project-access','.quick-input-widget');
  await escape(cell); await cell.done(card);
  const list=await start(cell,'unpublishedChanges',id);
  await waitText(cell,'Unpublished Changes');
  await snapshot('unpublished','.quick-input-widget');
  await escape(cell); await cell.done(list);
  await size(1210,630);
  await cell.command('sftpSyncAI.saveToServer');
  await waitFor(()=>remoteDigest(file,site)===sha256(Buffer.from(after)),'confirmed publication');
  await cell.command('notifications.clearAll');
  await snapshot('remote-published');
  await sshPolicy(cell,'Full Access',id);
  const current=keyFor(await discover());
  const requestId=randomUUID();
  const task=await client.run('ssh_exec',{...current,command:'sleep 25',requestId,timeoutSeconds:1});
  assert.equal(task.terminal,false);
  const cancellation=await start(cell,'activity.history',id);
  await waitText(cell,'Activity History');
  await cell.cdp.send('Input.insertText',{text:requestId});
  await waitText(cell,task.operationId);
  await sleep(300);
  await cell.cdp.key('Enter','Enter',13);
  await choose(cell,'Request Cancellation');
  await ui(cell,'Stop Operation');
  await cell.done(cancellation);
  const result=await client.run('ssh_wait',{...current,operationId:task.operationId,timeoutSeconds:8});
  assert(result.terminal&&['unknown','cancelled'].includes(result.status));
  const history=await journal(cell,id);
  const entries=history.filter(row=>row.requestId===requestId);
  assert.equal(entries.length,1);
  assert.equal(entries[0].status,result.status);
  const repeat=await client.run('ssh_exec',{...current,command:'sleep 25',requestId,timeoutSeconds:1});
  assert.equal(repeat.operationId,task.operationId);
  assert.equal(repeat.status,result.status);
  assert.equal((await discover()).state,'granted');
  record.cancel={status:result.status,receipt:entries.length,replayed:false,otherAccess:true};
  await cell.command('sftpSyncAI.revokeAiAccess',[id]);
  const stale=await client.run('ssh_wait',{...current,operationId:task.operationId,timeoutSeconds:1});
  assert.equal(stale.error.code,'session_revoked');
  await cell.command('sftpSyncAI.disconnectProject',[id]);
  record.completed=new Date().toISOString();
  await report('Owner cancellation verified');
}
run().catch(error=>{
  record.error={kind:error.name,code:error.code,reason:error.message.slice(0,110),line:error.stack?.match(/installed-tour.js:\d+/)?.[0]};
  console.log(record.error);
  process.exitCode=1;
}).finally(async()=>{await write(evidence,record);await cell.close();});
