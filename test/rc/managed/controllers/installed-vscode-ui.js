'use strict';
// Run from the prepared Windows suite with node installed-vscode-ui.js rc vscode.
// Only the two installed VSIX instances seed or change the isolated sites.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {Installed,root,write,waitFor,sleep,sha256,stage,editor,cellSetup,lab,ui,choose,waitText}=require('./stage-run');
const {setRemote,setting,remoteDigest}=require('./installed-remote');
const {policy,inputDefault}=require('./installed-mcp');
const {seedFiles}=require('./installed-b');
const {journal}=require('./installed-history');
const startFTP=require(path.join(root,'test/fixtures/ftpServer'));
const surface=require('./vscodeqa/surface');
const observe=require('./vscodeqa/notices');
assert.equal(editor,'vscode');
const site='stage4',id=randomUUID(),session='vscode-ui-'+stage+'-'+id;
const output=path.join(__dirname,'evidence',session+'.json');
const profile=path.join(__dirname,'profiles',session);
const title='Isolated workbench '+id.slice(0,8);
const file='0-visual-'+id+'.php';
const local='Ledger Press · Editorial subscriptions and print archive · Подготовка локальных материалов';
const remote='Orchid Books · International storefront and warehouse catalog · Основная витрина изданий';
const record={stage,session,started:new Date().toISOString(),checks:[],focus:{},menus:{},palette:[],themes:[],
    screens:[],notices:{},surfaces:{},findings:[]};
const cell=new Installed(editor,profile,{external:true,settings:{
  'window.title':title,'window.titleBarStyle':'custom','window.menuStyle':'custom',
  'workbench.editor.enablePreview':false,'workbench.secondarySideBar.defaultVisibility':'hidden',
  'chat.disableAIFeatures':true,'window.autoDetectColorScheme':false,'files.autoSave':'off',
  'editor.minimap.enabled':false,'editor.accessibilitySupport':'on','php.validate.enable':false,
  'sftp.notifications.showSuccess':true,'window.zoomLevel':0,
}});
const checkpoint=async name=>{record.checks.push(name);await write(output,record);console.log(name);};
const original=["<?php", "echo 'Opening hours · EDIT-00';", "echo 'Список филиалов';",
   ...Array.from({length:94},(_,n)=>'// Store '+n+' · public hours and directions for visitors.'),''].join('\n');
const digest=()=>remoteDigest(file,site);
const localDir=path.join(cell.workspace,'editorial');
let ftp,view;
async function setup(){
 assert.equal(lab.ssh('full','none').host,'127.0.0.1');
 assert.equal(lab.paths(site).root,'/home/lab/stage4/public');
 const candidate=await cellSetup(cell);
 record.sha256=candidate.sha;
 record.seed=await seedFiles(cell,candidate,[[file,Buffer.from(original)]],site);
 assert.equal(record.seed.hash,record.sha256);
 assert.equal(digest(),sha256(Buffer.from(original)));
 ftp=await startFTP();
 await fs.mkdir(path.dirname(cell.configFile));
 const rows=[];
 for(let i=0;i<6;i++){
   const name=i?'Reference '+i+' · Editorial archive and print planning · Office '+i:local;
   const context=i?'archive-'+i:'editorial';
   await fs.mkdir(path.join(cell.workspace,context));await ftp.sandbox.mkdir('/'+context);
   rows.push({name,context,protocol:'ftp',host:'127.0.0.1',port:ftp.port,username:'test',password:'test',
    remotePath:'/'+context,uploadOnSave:i===0,downloadOnOpen:false,conflictCheck:false,
    watcher:i?{files:false}:{files:'**/*.watch',autoUpload:true,autoDelete:false,autoRename:false}});
 }
 await write(cell.configFile,rows);
 record.installation=await cell.launch();
 assert(record.installation.trust&&record.installation.trustEnabled&&record.installation.isolated&&record.installation.storageIsolated);
 record.process={editor:cell.process.pid,host:cell.info.pid};
 view=surface(cell,record);
 await cell.command('workbench.action.closeAuxiliaryBar').catch(()=>undefined);
 await view.size(1300,940);
 await cell.command('workbench.view.extension.sftp');
 await waitFor(async()=>(await view.roots()).length===rows.length,'local connection list');
 record.initialSummary=await view.status();
 assert(record.initialSummary.some(i=>i.text==='6 projects · 0 connected'&&!i.clipped));
 assert.equal(ftp.sandbox.connectionCount,0);
 await view.shot('initial-summary');
 await checkpoint('isolated window, six offline local sites');
 const {client,base,paths}=await setRemote(cell,site,remote);
 assert.equal(paths.root,lab.paths(site).root);
 const list=(await client.run('conflicts_workspaces',{})).workspaces;
 assert.equal(list.length,1);const all=list[0].connections;
 assert.equal(all.length,7);
 const localBase={workspace:base.workspace,connectionId:all.find(p=>p.name===local).connectionId};
 const cap=(key=base)=>client.run('get_capabilities',key);
 const initial=await cap();
 assert(!initial.sessionId&&initial.state==='policyRequired'&&initial.transports.ssh==='disconnected');
 await setting(cell,localBase.connectionId,'Environment','DEV');
 await setting(cell,base.connectionId,'Environment','PROD');
 await policy(cell,'Disabled','No Files',localBase.connectionId);
 await cell.command('workbench.view.extension.sftp');
 await sleep(650);
 return {cell,view,record,base,localBase,client,cap,paths};
}
async function status(name,expected,document){
 const bar=await waitFor(async()=>{
   const entries=await view.status();
   return entries.some(s=>s.text.includes(expected))&&(!document||entries.some(s=>s.text.includes(document)))&&entries;
 },'status '+name,8000);
 const roots=await view.roots();
 const title=expected.includes('Remote')?'Orchid Books':'Ledger Press';
 const required=[expected,title,...(document?[document,'utf-8']:[])];
 const visibility=Object.fromEntries(await Promise.all(required.map(async text=>[text,await view.visibleInBar(text)])));
 record.surfaces[name]={bar,roots,visibility};
 await view.shot(name);
 assert(Object.values(visibility).every(Boolean));
 const press=roots.find(r=>r.label.includes(local)),books=roots.find(r=>r.label.includes(remote));
 assert(press?.label.includes('DEV')&&press.label.includes('Local')&&press.label.includes('AI'));
 assert(books?.label.includes('PROD')&&books.label.includes('Remote')&&books.label.includes('AI'));
 assert(press.text.includes('DEV')&&books.text.includes('PROD'));
 if(name==='dark-offline')assert(roots.length===7&&roots.some(r=>r.text.includes('unknown')));
}
async function dark(ctx){
 const {client,base,cap}=ctx;
 await view.theme(2,'vs-dark','Default Dark Modern');
 await view.palette('Project Access','dark-palette');
 await waitText(cell,'Choose a connection and profile');
 await view.keyboardCheck('dark-target-selector','Choose a connection and profile');
 await choose(cell,'Ledger Press');
 await waitText(cell,'Manage AI Permissions');
 const card=await view.picker();
 assert(card.title.includes('Ledger Press')&&card.title.includes('DEV'));
 await view.keyboardCheck('dark-local-card','Manage AI Permissions');
 await view.fileOptions('Local',['Upload on save on','Watcher on','Legacy MCP off'],'dark-local-options');
 await view.escape();
 await status('dark-offline','DEV · Local · Offline');
 const menu=await view.context(local,'dark-local-menu');
 assert(menu.includes('Upload Folder')&&menu.includes('Download Folder')&&!menu.includes('Unpublished Changes')&&
    menu.includes('Test Connection')&&menu.includes('Manage AI Permissions'));
 record.offlineFtpActions={additionalServices:record.menus['dark-local-menu'].items.filter(n=>/SSH|Database/.test(n)),
   grant:menu.includes('Grant AI Access'),revoke:menu.includes('Revoke AI Access'),disconnect:menu.includes('Disconnect Project')};
 if(record.offlineFtpActions.additionalServices.length||record.offlineFtpActions.grant||record.offlineFtpActions.revoke||
    record.offlineFtpActions.disconnect)record.findings.push('Offline FTP offers actions for missing services or inactive access');
 await view.selectMenu('Manage AI Permissions');await waitText(cell,'AI Access');
 assert((await view.picker()).title.includes('Ledger Press'));
 await view.escape();
 await checkpoint('dark theme, command palette, keyboard and Local target');
 const counts=await observe(ctx,'policy',async()=>{
   for(let i=0;i<6;i++){
     const reply=await client.run('remote_read',{...base,path:file,maxBytes:128});
     assert.equal(reply.error?.code,'ai_policy_required');assert(!reply.operationId);
   }
   await waitText(cell,'Choose AI access to allow project tools');
   await view.shot('dark-single-policy-notice');
 });
 assert.equal(counts.hints,1);assert.equal(counts.hintActions,1);
 assert.equal(ftp.sandbox.connectionCount,0);
 assert(!(await cap()).sessionId);
 await ui(cell,'Manage AI Permissions');
 await waitText(cell,'AI Access');
 assert((await view.picker()).title.includes('Orchid Books'));
 await choose(cell,'Manual');await choose(cell,'Read and Search');
 await inputDefault(cell);await ui(cell,'Apply Access');
 await waitFor(async()=>(await cap()).state==='disconnected','manual access applied');
 await checkpoint('six policy refusals, one owner notification and action');
}
async function manualNotice(ctx,enabled){
 const settings=path.join(path.dirname(cell.configFile),'settings.json');
 await write(settings,{'sftp.notifications.showSuccess':enabled});
 await sleep(900);
 const name=enabled?'review-on.txt':'review-off.txt',content='One explicit transfer '+enabled;
 await fs.writeFile(path.join(localDir,name),content);
 const notice=await observe(ctx,enabled?'manualOn':'manualOff',async()=>{
   await cell.command('sftpSyncAI.upload.file',[{file:'editorial/'+name}]);
   await waitFor(async()=>String(await ftp.sandbox.read('/editorial/'+name).catch(()=>''))===content,
      'explicit Local transfer',11000);
   if(enabled)await waitText(cell,'Open Activity',7000);
   else await sleep(650);
   await view.shot(enabled?'local-manual-notice':'local-manual-quiet');
 });
 if(enabled)assert(notice.product===1&&notice.actionable===1);
 else observe.quiet(notice);
}
async function renderedHistory(ctx,count){
 await sleep(500);
 const entries=await journal(cell,ctx.localBase.connectionId);
 assert.equal(entries.length,count);
 const history=await view.call(()=>{
   const all=Array.from(document.querySelectorAll('.monaco-list-row[role=treeitem]')).filter(n=>n.offsetWidth&&n.offsetHeight);
   const dated=all.find(n=>/\d+\s+operations?\b/i.test(n.innerText));
   const root=dated?.closest('.monaco-list')||dated?.closest('[role=tree]');
   const rows=all.filter(n=>root?.contains(n)).map(n=>({level:Number(n.getAttribute('aria-level')),
     label:n.innerText.replace(/\s+/g,' ').slice(0,200),
     count:Array.from(n.querySelectorAll('span,div')).map(s=>s.innerText.trim()).find(s=>/^\d+\s+operations?$/.test(s))}));
   const dates=rows.filter(n=>n.count);
   return {dates:dates.map(n=>Number.parseInt(n.count,10)),
     sourceCounts:Object.fromEntries(['Watcher','Save','User'].map(s=>[s,rows.filter(n=>n.label.includes('· '+s+' ·')).length])),
     extraSuccessfulRows:rows.filter(n=>n.level===1&&/upload|download/i.test(n.label)).length,
     rendered:rows.length};
 });
 (record.history??={})[count]=history;
 await view.shot('local-history-'+count);
 if(history.extraSuccessfulRows)record.findings.push('Successful transfers repeated above the dated history after '+count+' operations');
 if(history.dates.reduce((a,b)=>a+b,0)!==count||history.sourceCounts.Save!==3||history.sourceCounts.Watcher!==3||
    history.sourceCounts.User!==count-6)record.findings.push('Activity tree counts differ from the journal after '+count+' operations');
}
async function localChanges(ctx){
 const {localBase,cap}=ctx;
 const stores=()=>ftp.sandbox.operations.filter(o=>o.operation==='STOR').length;
 const confirmed=async(name,value)=>waitFor(async()=>
   String(await ftp.sandbox.read('/editorial/'+name).catch(()=>''))===value,'Local fixture confirmation',14000);
 const before=await journal(cell,localBase.connectionId);
 const counts=await observe(ctx,'local',async()=>{
   for(let i=1;i<=3;i++){
     const filename='event-'+i+'.txt',content='Editorial notes '+i+'\n';
     await fs.writeFile(path.join(localDir,filename),'before');
     await cell.probe({op:'save',file:'editorial/'+filename,content});
     const saved=await fs.readFile(path.join(localDir,filename),'utf8');
     assert.equal(saved.replace(/\r\n/g,'\n'),content);
     await confirmed(filename,saved);
     const event='event-'+i+'.watch';
     await fs.writeFile(path.join(localDir,event),content);await confirmed(event,content);
   }
   await sleep(1100);
 });
 const entries=await journal(cell,localBase.connectionId);
 const events=entries.slice(before.length);
 record.local={uploads:stores(),groups:events.map(row=>({source:row.source,status:row.status,action:row.action}))};
 assert.equal(stores(),6);
 assert.equal(events.filter(n=>n.source==='Save').length,3);
 assert.equal(events.filter(n=>n.source==='Watcher').length,3);
 assert(events.every(n=>n.status==='completed'));
 observe.quiet(counts);
 assert.equal((await cap(localBase)).state,'disabled');
 await status('local-automatic','DEV · Local · Connected · AI Disabled');
 await renderedHistory(ctx,6);
 await manualNotice(ctx,true);
 await manualNotice(ctx,false);
 assert.equal(stores(),8);
 await renderedHistory(ctx,8);
 await write(path.join(path.dirname(cell.configFile),'settings.json'),{'sftp.notifications.showSuccess':true});
 await checkpoint('one manual success with notifications enabled, none with notifications disabled');
 const mixed=await view.context(remote,'remote-menu-with-local-editor');
 assert(mixed.includes('Upload Files')&&mixed.includes('Clear Remote Cache')&&mixed.includes('Unpublished Changes')&&!mixed.includes('Upload Folder'));
 await view.selectMenu('Manage AI Permissions');await waitText(cell,'AI Access');
 assert((await view.picker()).title.includes('Orchid Books'));
 await view.shot('remote-selection-over-local');await view.escape();
 await cell.command('workbench.action.closeAllEditors');
 await checkpoint('six quiet Local transfers and selected Remote menu from a Local tab');
}
async function run(){
 console.log(session);
 try{
   const ctx=await setup();
   await dark(ctx);
   await localChanges(ctx);
   await require('./vscodeqa/remote')(ctx,{file,original,digest,remote,local,checkpoint,status});
   await cell.command('sftpSyncAI.emergencyDisconnect');
   await waitFor(()=>!ftp.activeConnections,'owned FTP socket cleanup');
   record.stopped={local:(await ctx.cap(ctx.localBase)).state,remote:(await ctx.cap()).state,activeFTP:ftp.activeConnections};
   assert.equal(record.stopped.local,'blocked');assert.equal(record.stopped.remote,'blocked');
   await view.shot('emergency');
   record.complete=true;await checkpoint('isolated managed sessions stopped');
 }catch(error){
   if(view){
     record.lastStatus=await view.status().catch(()=>[]);
     record.lastRoots=await view.roots().catch(()=>[]);
     await view.shot('interrupted').catch(()=>{});
   }
   record.issue={code:error.code,reason:/^Timed out: [a-zA-Z0-9 ._-]+$/.test(error.message)?error.message:'check failed',
      location:error.stack?.match(/(installed-vscode-ui|surface|notices|remote|stage-run|cdp)\.js:(\d+)/)?.[0]};
   console.log(record.issue);process.exitCode=1;
 }finally{
   const stopped=await Promise.allSettled([cell.close(),ftp?.close()]);
   record.closed=stopped.every(s=>s.status==='fulfilled')&&!cell.process;
   record.finished=new Date().toISOString();await write(output,record);
   if(!record.closed||record.findings.length)process.exitCode=2;
 }
}
run().catch(e=>{console.error(e.code||e.name);process.exitCode=1;});
