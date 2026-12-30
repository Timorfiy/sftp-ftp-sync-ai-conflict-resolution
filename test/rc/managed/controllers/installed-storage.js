'use strict';
// Usage: node installed-storage.js rc vscode   (or cursor)
// Only the generated profile and unique bench subdirectories are observed.
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID,randomBytes}=require('node:crypto');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const assert=require('node:assert/strict');
const {stage,editor,lab,waitFor,sleep,write,ui,choose,start,text}=require('./stage-run');
const {StorageCell}=require('./storageqa/cell');
const {Monitor}=require('./storageqa/watch');
const {Site,Relay}=require('./storageqa/server');
const qa=require('./storageqa/workflow');
const {hash}=qa;
assert(/^[a-zA-Z0-9_-]+$/.test(stage)&&['vscode','cursor'].includes(editor));
const id='storageqa-'+stage+'-'+editor+'-'+randomUUID();
const dir=path.join(__dirname,'profiles',id);
const file=path.join(__dirname,'evidence',id+'.json');
const record={stage,editor,id,started:new Date().toISOString(),phases:[],snapshots:{},checks:{},hosts:[]};
const mark=async phase=>{
  record.phase=phase;record.phases.push({phase,utc:new Date().toISOString()});
  await write(file,record);console.log(new Date().toISOString(),phase);
};
const cell=new StorageCell(editor,dir);
const relay=new Relay(),site=new Site();
const marker=()=>randomBytes(18).toString('hex');
const values={opened:marker(),unopened:marker(),patch:marker(),siteLog:marker(),sql:marker(),draft:marker(),
  otherProfile:marker(),sshSecret:lab.ssh().password,dbSecret:lab.db('reader').password};
const original='<?php\n// '+values.opened+'\nreturn 1;\n';
const publication=original.replace('return 1;','return 2;');
const patch=publication.replace('return 2;','return 3; // '+values.patch);
const alternate='<?php\n// '+values.otherProfile+'\nreturn 88;\n';
let monitor,serverReady=false;
const snapshot=async label=>{record.snapshots[label]=await monitor.snapshot();};
const safeError=error=>({code:/^[a-zA-Z0-9_-]{1,60}$/.test(error?.code||'')?error.code:'check_failed',
  lines:(error.stack||'').split('\n').filter(line=>line.includes('.js:')).slice(-6).map(line=>line.match(/[\w-]+\.js:\d+/)?.[0]).filter(Boolean)});
const noHidden=()=>assert(!record.snapshots.afterOpen?.hits['cache.unopened']);
const checkRemote=async(expected)=>assert(site.digest(site.base,'review.php')===hash(expected));
const live=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function state() {return cell.probe({op:'remoteState'});}
async function hostAudit(){
  const data=await cell.probe({op:'storageAudit'});
  const descriptor=await cell.descriptor();
  data.publicDescriptor=Object.keys(descriptor).sort();
  data.verificationCount=await cell.verify();
  record.hosts.push(data);
}
async function inspectFailure() {
  if(cell.process&&cell.connection){
    await hostAudit().catch(()=>undefined);
    let status='';
    try {status=await text(cell);}catch{}
    record.safeHints=['Local save failed','Keep this editor','not configured','Save Connection','Password','Connection name','Retry',
      'Connect Project','Enter your password','Use Once','Manage AI Permissions','Choose a connection','Profile','SSH server',
      'File path relative','Clear Cache','Save Database','Storage Review','Unknown','Disconnected','Restricted Mode','Waiting for',
      'Confirm Local','Review Action','Success','No closed working','No unpublished','not supported','Failed to save','Unpublished Changes',
      'File is dirty','not available','Unable to open','View Instructions','Error','Local ·','Remote ·','Offline',
      'Database password','Read Only','AI Access Policy','Save Database','not saved','Quick Input','Review Data',
      'Full Access','Check Secret Storage','Choose an action','Review the current profile','Disable','Discard Local Changes'].filter(s=>status.includes(s));
  }
}
async function run(){
  await mark('prepare');
  await cell.prepareStage(stage);
  await relay.start();site.setup();serverReady=true;
  await qa.localSibling(cell,site);
  monitor=new Monitor(cell.root,values);monitor.watch();
  await snapshot('beforeLaunch');
  await mark('launch');
  record.install=await cell.startCapture(values);
  await snapshot('cleanLaunch');
  await mark('setup-remote');
  await qa.setupRemote(cell,relay.port,site.base);
  let link=await qa.discovery(cell);
  const remoteId=link.id;
  assert((await link.caps()).state==='policyRequired');
  await mark('login');
  record.interactive=await qa.login(cell,remoteId);
  await mark('policy');
  await qa.policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',remoteId,true);
  await qa.setting(cell,remoteId,'Private Staging Directory',site.private,'Confirm Private Directory');
  await mark('seed');
  let ops=await qa.actions(link);
  await ops.create('review.php',original);
  await ops.create('untouched.php','<?php\n// '+values.unopened+'\nreturn 32;\n');
  await ops.create('hidden/sibling.php','<?php\n// '+values.unopened+'\nreturn 42;\n');
  await ops.create('service.log','synthetic log '+values.siteLog+'\n');
  await mark('configure-logs');
  await qa.setLog(cell,remoteId,site.base+'/service.log');
  await qa.sshPolicy(cell,'Full Access',remoteId);
  await mark('configure-sql');
  await qa.database(cell,remoteId);
  ops=await qa.actions(link);
  await mark('server-observer');
  await sleep(1000);
  const reads=await site.observe(site.base,site.base+'/hidden');
  await snapshot('beforeOpen');
  assert.equal((await cell.cache()).length,0);
  await reads();
  await mark('open-one');
  const opened=await qa.openFile(cell,remoteId,'review.php');
  assert(opened.found&&opened.normalizedHash===hash(original));
  await sleep(750);
  record.openReads=await reads();
  assert(record.openReads['opened.reads']>0);
  assert(!record.openReads.overflow&&!record.openReads['directory.reads']&&!record.openReads['unopened.open']&&!record.openReads['nested.open']&&!record.openReads['siteLog.open']);
  const initial=await cell.cache();
  assert(initial.length===1&&initial[0].name==='review.php'&&initial[0].local.equals(Buffer.from(original)));
  await snapshot('afterOpen');noHidden();
  record.checks.oneFileOpened=true;
  await mark('bounded-search');
  const search=await ops.request('remote_search',{path:'.',query:'return',limit:1});
  assert(search.ok&&search.result.matches.length===1&&search.result.partial);
  record.search={matches:search.result.matches.length,scanned:search.result.scanned,partial:search.result.partial,bytes:search.result.bytes};
  record.searchReads=await reads();
  assert((await cell.cache()).length===1);
  await mark('sql-and-log-results');
  const list=await ops.request('db_list');
  const db=list.databases.find(row=>row.alias==='Review Data');
  assert(db);
  const result=await ops.mutate('db_query',{databaseId:db.databaseId,sql:'SELECT ? AS probe',values:[values.sql]});
  assert(result.ok&&result.result.rows[0][0]===values.sql);
  const log=await ops.mutate('ssh_exec',{action:'project.errors',parameters:{lines:1}});
  assert(log.ok);
  const output=await ops.request('ssh_output',{operationId:log.operationId,stream:'stdout'});
  assert(output.ok&&output.result.content.includes(values.siteLog));
  record.checks.applicationResults=true;
  await snapshot('afterResults');
  await mark('edit-conflict');
  const remote=await ops.request('remote_read',{path:'review.php'});
  assert(remote.ok);
  await cell.probe({op:'remoteEdit',before:'return 1;',after:'return 2;'});
  const dirty=await state();
  assert(dirty.dirty&&dirty.normalizedHash===hash(publication));
  const denied=await ops.mutate('remote_patch',{path:'review.php',expectedRevision:remote.result.revision,
    edits:[{oldText:'return 1;',newText:'return 9;'}]});
  record.dirtyRejected=denied.error?.code;
  assert.equal(record.dirtyRejected,'dirty_remote_buffer');
  const saved=await cell.probe({op:'saveAttempt'});
  assert(saved.saved&&!saved.dirty&&saved.hash===hash(publication));
  await checkRemote(original);
  await mark('cancel-discard');
  const discard=await start(cell,'discardLocalChanges');
  await ui(cell,'Cancel');await cell.done(discard);
  assert((await state()).normalizedHash===hash(publication));
  await checkRemote(original);
  record.checks.discardCancelled=true;
  await mark('publish');
  await cell.command('sftpSyncAI.saveToServer');
  await checkRemote(publication);
  const prior=await ops.request('remote_read',{path:'review.php'});
  assert(prior.ok&&prior.result.content===publication);
  await mark('patch');
  const changed=await ops.mutate('remote_patch',{path:'review.php',expectedRevision:prior.result.revision,
    edits:[{oldText:'return 2;',newText:'return 3; // '+values.patch}]});
  if(!changed.ok)throw Object.assign(Error('Patch was refused'),{code:changed.error?.code});
  await waitFor(async()=>(await state()).normalizedHash===hash(patch),'clean editor refresh',10000);
  await checkRemote(patch);
  const copies=await cell.backups();
  assert(copies.includes(hash(original))&&copies.includes(hash(publication)));
  const retained=async()=>JSON.stringify(await cell.backups())===JSON.stringify(copies);
  record.checks.verifiedBackupCount=copies.length;
  await snapshot('afterPatch');
  await mark('quota-fault');
  record.noSpace=await qa.faultTest(cell,'ENOSPC','return 3;','return 4;',retained);
  await mark('permissions');
  record.permission=await qa.faultTest(cell,'OS','return 4;','return 5;',retained);
  let token='return 5;';
  if(!record.permission.denialObserved){
    record.simulatedPermission=await qa.faultTest(cell,'EACCES','return 5;','return 55;',retained);
    token='return 55;';
  }
  await checkRemote(patch);
  await mark('network-loss');
  const connects=relay.connections;
  await reads();
  relay.drop();
  await waitFor(async()=>(await link.caps()).transports.ssh==='disconnected','SSH loss',14000);
  const blocked=await ops.request('remote_read',{path:'review.php'});
  record.afterNetworkError=blocked.error?.code;
  assert(!blocked.ok);
  const offline=patch.replace('return 3;','return 6; // '+values.draft);
  await cell.probe({op:'remoteEdit',before:token,after:'return 6; // '+values.draft});
  const persisted=await cell.probe({op:'saveAttempt'});
  assert(persisted.saved&&!persisted.dirty&&persisted.hash===hash(offline));
  assert(relay.connections===connects);
  record.offlineReads=await reads();
  assert.equal(Object.keys(record.offlineReads).length,0);
  await checkRemote(patch);
  await mark('crash-draft');
  const dirtyVersion=offline.replace('return 6;','return 7;');
  await cell.probe({op:'remoteEdit',before:'return 6;',after:'return 7;'});
  await sleep(2500);
  assert((await state()).dirty);
  await snapshot('beforeCrash');
  await hostAudit();
  await mark('forced-restart');
  await cell.close();
  await sleep(1100);
  record.checks.firstHostExited=!live(record.install.extensionHostPid);
  assert(record.checks.firstHostExited);
  await snapshot('crashed');
  record.restart=await cell.startCapture(values);
  link=await qa.discovery(cell);
  assert(link.id===remoteId);
  await sleep(1800);
  const restarted=await link.caps();
  assert(restarted.transports.ssh==='disconnected'&&relay.connections===connects);
  await mark('offline-recovery');
  await cell.command('workbench.action.focusActiveEditorGroup');
  let restored=await state();
  const auto=restored.found;
  if(!auto)restored=await qa.reopen(cell,remoteId);
  record.recovery={auto,found:restored.found,dirty:restored.dirty,restoredHotEdit:restored.normalizedHash===hash(dirtyVersion),
    restoredSavedEdit:restored.normalizedHash===hash(offline),noAutoLogin:relay.connections===connects};
  assert(record.recovery.restoredHotEdit||record.recovery.restoredSavedEdit);
  if(restored.dirty){
    const recoverySave=await cell.probe({op:'saveAttempt'});
    assert(recoverySave.saved&&!recoverySave.dirty);
  }
  await qa.closeEditors(cell);
  const draft=(await cell.cache()).find(item=>item.name==='review.php'&&item.profile===null);
  assert(draft&&draft.status!=='clean'&&draft.local.includes(Buffer.from(values.draft)));
  await checkRemote(patch);
  await snapshot('offlineRecovery');
  await mark('second-profile');
  await qa.setupRemote(cell,relay.port,site.second,remoteId);
  await waitFor(async()=>(await link.caps()).profile==='SECOND','second profile enabled',10000);
  await mark('second-login');
  record.otherLogin=await qa.login(cell,remoteId);
  await qa.policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',remoteId,true);
  const other=await qa.actions(link);
  await other.create('review.php',alternate);
  await mark('second-profile-quota');
  await cell.probe({op:'storageFailure',kind:'ENOSPC'});
  const openedWithFault=await start(cell,'openRemoteFile',remoteId);
  await require('./installed-remote').input(cell,'File path relative','review.php');
  await cell.done(openedWithFault);
  await cell.probe({op:'storageFailure',kind:'off'});
  const deniedProfile=await cell.cache();
  assert(deniedProfile.length===1&&deniedProfile[0].hash===draft.hash&&await retained());
  assert.equal((await cell.probe({op:'storageAudit'})).partialWrites,1);
  record.checks.secondProfileQuotaProtected=true;
  await cell.command('notifications.clearAll').catch(()=>undefined);
  await mark('second-profile-open');
  const second=await qa.openFile(cell,remoteId,'review.php');
  assert(second.found&&second.normalizedHash===hash(alternate));
  const profiles=await cell.cache();
  assert(profiles.length===2&&new Set(profiles.map(item=>item.file)).size===2);
  assert(profiles.some(item=>item.profile==='SECOND'&&item.status==='clean'&&item.local.equals(Buffer.from(alternate))));
  assert(profiles.some(item=>item.profile===null&&item.hash===draft.hash));
  assert(await retained());
  record.checks.differentProfiles=true;
  await snapshot('sameNameSeparateProfiles');
  await mark('active-cleanup-protection');
  const firstClear=await start(cell,'clearRemoteCache',remoteId);
  await choose(cell,'Storage Review');
  await choose(cell,'Closed, Unchanged Files');
  await cell.done(firstClear);
  assert.equal((await cell.cache()).length,2);
  await qa.closeEditors(cell);
  await mark('closed-cleanup');
  await qa.clearClosedCache(cell,remoteId,false);
  assert.equal((await cell.cache()).length,2);
  record.unlinkDenied=await qa.closeDenied(cell,remoteId,profiles.find(item=>item.profile==='SECOND').file);
  assert(record.unlinkDenied&&await retained());
  assert.equal((await cell.cache()).length,2);
  await cell.command('notifications.clearAll').catch(()=>undefined);
  await qa.clearClosedCache(cell,remoteId,true);
  const remaining=await cell.cache();
  assert(remaining.length===1&&remaining[0].hash===draft.hash);
  assert(await retained());
  record.checks.activeAndDraftProtected=true;
  record.checks.onlyCleanClosedRemoved=true;
  record.checks.backupsAfterClear=(await cell.backups()).length;
  await snapshot('afterClear');
  await mark('watcher-sync');
  record.sibling=await qa.checkSibling(cell,site,link);
  const physical=(await fs.readdir(cell.workspace,{recursive:true})).map(n=>n.replaceAll('\\','/')).sort();
  record.checks.noMirror=physical.every(n=>['.vscode','.vscode/sftp.json','control.watch','sync-test','sync-test/sync.txt'].includes(n));
  assert(record.checks.noMirror);
  await checkRemote(patch);
  await hostAudit();
  await snapshot('complete');
  assert(record.sibling.watcher&&record.sibling.sync&&record.sibling.onlyControls);
  record.checks.finished=true;
}
(async()=>{
  try{await run();}
  catch(error){
    record.error=safeError(error);
    await inspectFailure().catch(()=>undefined);
    process.exitCode=1;
  }
  finally{
    try{
      await cell.close();
      await relay.close();
      await site.stop();
      if(monitor){record.events=await monitor.close();await snapshot('afterExit');}
      if(serverReady){
        await exec(process.execPath,[path.join(__dirname,'storageqa','cleanup.js'),site.id],
          {cwd:cell.root,env:cell.env,windowsHide:true,timeout:30000,maxBuffer:16384});
        record.checks.serverFixtureRemoved=true;
      }
    }catch(error){record.cleanupError=safeError(error);process.exitCode=1;}
    record.stopped=new Date().toISOString();
    record.isolation={opened:relay.connections,liveSockets:relay.clients.size,
      hostExited:record.hosts.every(row=>!live(row.pid)),controller:process.pid};
    record.issues={};
    for(const [key,row] of Object.entries(record.snapshots)){
      if(Object.keys(row.unexpected).length)record.issues[key]=row.unexpected;
    }
    for(const [index,row] of record.hosts.entries()){
      if(Object.keys(row.unexpected).length)record.issues['host'+index]=row.unexpected;
    }
    if(record.events&&Object.keys(record.events.unexpected).length)record.issues.observer=record.events.unexpected;
    record.ok=!!record.checks.finished&&!record.error&&!record.cleanupError&&!Object.keys(record.issues).length&&
      !!record.checks.serverFixtureRemoved&&record.isolation.liveSockets===0&&record.isolation.hostExited;
    const saved=JSON.stringify(record);
    assert(!Object.values(values).some(value=>saved.includes(value)));
    await write(file,record);
    console.log(JSON.stringify({id,phase:record.phase,ok:record.ok,error:record.error,cleanup:record.cleanupError,
      flags:record.safeHints,issues:record.issues}));
    if(!record.ok)process.exitCode=1;
  }
})();
