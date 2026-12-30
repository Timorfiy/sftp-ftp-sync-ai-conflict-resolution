'use strict';
// Same relative file at two independently managed sites. Verify the server
// hashes through the test station. All writes use the installed extension.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {record,report,cellSetup,waitFor,sleep,write,start,ui,choose,waitText,sha256,screenshot}=require('./stage-run');
const {execute,policy,keyFor}=require('./installed-mcp');
const {setRemote,remoteLogin,setting,openFile,remoteDigest,saveKey}=require('./installed-remote');
const {addDatabase}=require('./installed-db');
const {seedFiles}=require('./installed-b');
const {journal}=require('./installed-history');
const hash=text=>sha256(Buffer.from(text));

async function run(cell){
  record.case='T25 T39 T48 two Remote connections, metadata, closed drafts and offline save';
  const pkg=await cellSetup(cell);
  record.installation=await cell.launch();
  await cell.descriptor();
  assert.equal(record.installation.sha256,pkg.sha);
  const name='two-'+randomUUID().slice(-10)+'.txt';
  const physical=(site,body)=>assert.equal(remoteDigest(name,site),hash(body),'Unexpected server bytes on '+site);
  const prepare=async(site,label,behavior,initial)=>{
    const entry=await setRemote(cell,site,label);
    const id=entry.base.connectionId,client=entry.client;
    const caps=()=>client.run('get_capabilities',entry.base);
    await remoteLogin(cell,id);
    await setting(cell,id,'Private Staging Directory',entry.paths.private,'Confirm Private Directory');
    if(behavior==='server')await setting(cell,id,'Ctrl+S','Save to server');
    await policy(cell,'On Connect','Read and Edit',id,true);
    const configuration=await caps();
    assert.equal(configuration.saveBehavior,behavior);
    assert.equal(configuration.state,'granted');
    const key=keyFor(configuration);
    const created=await client.run('remote_write',{...key,path:name,requestId:randomUUID(),mode:'create',content:initial});
    assert.equal(created.result?.status,'created','Unique file creation failed');
    physical(site,initial);
    return {site,id,client,caps,key,initial};
  };
  const doc=()=>cell.probe({op:'remoteState'});
  const edit=(before,after)=>cell.probe({op:'remoteEdit',before,after});
  const localSave=()=>waitFor(async()=>!(await doc()).dirty,'editor finished the local save',10000);
  const focus=()=>cell.command('workbench.action.focusActiveEditorGroup');
  const open=async(row,expected)=>{
    const result=await openFile(cell,row.id,name);
    assert.equal(result.normalizedHash,hash(expected),'Wrong working copy');
    await focus();
  };
  const first=await prepare('remote','Private notes','local','Notes original');
  const second=await prepare('local','Public schedule','server','Schedule original');
  assert.notEqual(first.id,second.id);
  assert.equal((await first.caps()).saveBehavior,'local');
  await report('Two installed connections with different save policies');
  await open(first,first.initial);
  const page=await first.client.run('remote_read',{...first.key,path:name,maxBytes:3});
  assert.equal(page.result?.content,'Not');
  await edit('original','save all');
  await cell.command('workbench.action.files.saveAll');
  await localSave();
  physical(first.site,first.initial);
  await edit('save all','local draft');
  await saveKey(cell);await localSave();
  physical(first.site,first.initial);
  physical(second.site,second.initial);
  await open(second,second.initial);
  await edit('original','Save All');
  await cell.command('workbench.action.files.saveAll');
  await localSave();
  physical(second.site,second.initial);
  await cell.probe({op:'autoSave',mode:'afterDelay'});
  await edit('Save All','auto');
  await localSave();
  physical(second.site,second.initial);
  await focus();await saveKey(cell);
  await waitFor(()=>remoteDigest(name,second.site)===hash('Schedule auto'),'publish the saved second version',12000);
  physical(first.site,first.initial);
  await cell.probe({op:'autoSave',mode:'off'});
  await edit('auto','programmatic');
  await cell.probe({op:'remoteSave'});
  physical(second.site,'Schedule auto');
  const publications=async row=>(await journal(cell,row.id)).filter(r=>r.action==='uploadRemoteDocument'&&r.status==='completed').length;
  assert.equal(await publications(first),0);
  assert.equal(await publications(second),1);
  // Only this test editor's user keybindings are modified.
  const keyFile=path.join(cell.data,'User','keybindings.json');
  assert.equal(await fs.stat(keyFile).then(()=>true,e=>e.code==='ENOENT'?false:Promise.reject(e)),false);
  await write(keyFile,[{key:'ctrl+s',command:'workbench.action.files.save',when:'resourceScheme == sftp-sync-remote && editorTextFocus'}]);
  await sleep(1450);await focus();
  await edit('programmatic','remapped');
  await saveKey(cell);await localSave();await sleep(600);
  physical(second.site,'Schedule auto');
  assert.equal(await publications(second),1);
  await cell.command('sftpSyncAI.saveToServer');
  physical(second.site,'Schedule remapped');
  assert.equal(await publications(second),2);
  await write(keyFile,[]);
  await sleep(1500);
  record.intent={distinctTargets:true,saveAllLocal:true,autoSaveLocal:true,programmaticLocal:true,
    defaultLocal:true,serverOnce:true,remappedLocal:true,explicitAfterRemap:true};
  await report('Only explicit publication and the original shortcut reached the selected site');

  // A separate isolated participant publishes an updated copy to the first
  // site. Its previous revision and the saved draft must remain distinct.
  record.participant=await seedFiles(cell,pkg,[[name,Buffer.from('Notes independent')]],first.site);
  const activate=async row=>{
    const pick=await start(cell,'unpublishedChanges',row.id);
    await waitText(cell,name);
    await choose(cell,name);await choose(cell,'Open Working Copy');await cell.done(pick);
    await focus();
  };
  await activate(first);
  assert.equal((await doc()).normalizedHash,hash('Notes local draft'));
  const conflict=await start(cell,'saveToServer');
  await waitText(cell,'The server version changed');
  await cell.command('notifications.clearAll');
  await cell.done(conflict);
  physical(first.site,'Notes independent');
  const conflicts=await first.client.run('conflicts_list',first.key);
  const conflictId=conflicts.conflicts?.find(c=>c.path===name)?.conflictId;
  assert(conflictId,'Missing conflict for the first site');
  await addDatabase(cell,first.id,'Reporting','reader','Read Only');
  await policy(cell,'On Connect','Metadata Only',first.id,true);
  const scoped=keyFor(await first.caps());
  const call=(tool,args)=>first.client.run(tool,{...scoped,...args});
  const info=await call('remote_stat',{path:name});
  assert.equal(info.result.type,'file');
  assert(!info.result.sha256&&!info.result.revision);
  record.denials=[];
  for(const [tool,args] of [
    ['remote_stat',{path:name,hash:true}],['remote_read',{path:name}],['remote_search',{path:'.',query:'Notes'}],
    ['remote_read',{path:name,expectedRevision:page.result.revision,offset:page.result.nextOffset}],
    ['conflicts_diff',{conflictId}],['conflicts_read',{side:'remote',conflictId}],['conflicts_read',{side:'local',conflictId}],
  ]){
    const value=await call(tool,args);
    assert(!value.ok,'Expected metadata refusal '+tool);
    const visible=JSON.stringify(value);
    for(const text of ['Notes original','Notes independent','Notes local draft'])assert(!visible.includes(text)&&!visible.includes(hash(text)));
    record.denials.push({tool,code:value.error?.code});
  }
  const database=(await call('db_list',{})).databases.find(row=>row.alias==='Reporting');
  assert.equal(database.policy,'readOnly');
  const select=await call('db_query',{databaseId:database.databaseId,requestId:randomUUID(),sql:'SELECT 6*7'});
  assert.equal(Number(select.result.rows[0][0]),42);
  await focus();
  await edit('local draft','owner draft');
  await cell.probe({op:'remoteSave'});
  assert.equal((await doc()).normalizedHash,hash('Notes owner draft'));
  physical(first.site,'Notes independent');
  record.metadata={userEdit:true,databaseAnswer:42,unpublishedProtected:true,hashWithheld:true};
  await report('Metadata-only file access, personal editing, SQL and old conflict checks');

  await open(second,'Schedule remapped');
  await cell.command('sftpSyncAI.emergencyDisconnect');
  await waitFor(async()=>!(await second.caps()).sessionId,'offline projects');
  await edit('remapped','offline');
  await saveKey(cell);await localSave();
  physical(second.site,'Schedule remapped');
  await edit('offline','button');
  const publish=await start(cell,'saveToServer');
  await waitText(cell,'Connect and use Save to Server separately');
  await localSave();
  await screenshot(cell,'offline-manual-offer');
  await cell.command('notifications.clearAll');
  await cell.done(publish);
  assert.equal((await doc()).normalizedHash,hash('Schedule button'));
  physical(second.site,'Schedule remapped');
  await cell.command('workbench.action.closeAllEditors');
  const openTabs=await cell.probe({op:'tabs'});
  assert(!openTabs.some(item=>item.uri?.startsWith('sftp-sync-remote:')));
  await sleep(1200);await cell.closeEditor();await sleep(1000);
  record.restart=await cell.launch();await cell.descriptor();
  assert(!(await first.caps()).sessionId&&!(await second.caps()).sessionId);
  for(const [row,expected] of [[first,'Notes owner draft'],[second,'Schedule button']]){
    await activate(row);
    assert.equal((await doc()).normalizedHash,hash(expected));
    assert(!(await row.caps()).sessionId);
    await screenshot(cell,'closed-draft-'+row.site);
  }
  physical(first.site,'Notes independent');physical(second.site,'Schedule remapped');
  assert.deepEqual(await fs.readdir(cell.workspace),[]);
  record.offline={offeredLogin:true,tabsClosed:true,distinctDrafts:2,restoredWithoutLogin:true};
  const clear=await start(cell,'clearEmergencyBlock');
  await ui(cell,'Clear Block');
  await cell.done(clear);
  assert(!(await second.caps()).sessionId);
  const connect=await start(cell,'connectProject',second.id);
  await ui(cell,'Connect');
  await cell.done(connect);
  await waitFor(async()=>!!(await second.caps()).sessionId,'owner reconnected the second site');
  await sleep(1750);
  assert(!(await first.caps()).sessionId);
  assert.equal((await doc()).normalizedHash,hash('Schedule button'));
  physical(first.site,'Notes independent');physical(second.site,'Schedule remapped');
  assert.equal(await publications(second),2);
  record.offline.noQueuedPublish=true;
  await cell.command('sftpSyncAI.emergencyDisconnect');
  record.completed=new Date().toISOString();
  await report('Both previously closed drafts recovered offline without a mirror');
}
void execute(run);
