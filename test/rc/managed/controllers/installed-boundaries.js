'use strict';
// Run from a prepared copy with node installed-boundaries.js rc vscode
// and node installed-boundaries.js rc cursor. Each service has a dedicated
// loopback server. Only the installed extension may send the file bytes.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const {Installed,root,editor,dir,record,evidence,report,cellSetup,write,waitFor,sleep,
  choose,start,ui,sha256}=require('./stage-run');
const {policy}=require('./installed-mcp');
const {setting}=require('./installed-remote');
const startFTP=require(path.join(root,'test/fixtures/ftpServer'));
const cell=new Installed(editor,dir);
const sites=new Map();
const local=file=>path.join(cell.workspace,file);
const target=file=>'/site/'+file;
const quietMs=1850; // Beyond both the 550 ms debounce and its 1.5 s maximum.
const connection=name=>sites.get(name);
const ops=(name,verb,file)=>connection(name).server.sandbox.operations.filter(row=>
  row.operation===verb && (!file||row.target===file)).length;
const bytes=async(name,file)=>{
  const box=connection(name).server.sandbox;
  return await box.exists(file)?box.read(file):undefined;
};
const exact=async(name,file,content)=>(await bytes(name,file))?.equals(Buffer.from(content))===true;
const stored=(name,file,content)=>waitFor(()=>exact(name,file,content),'server bytes '+name+' '+file,12000);
const counters=name=>{
  const {server}=connection(name);
  return {connections:server.sandbox.connectionCount,active:server.activeConnections,
    stores:ops(name,'STOR'),deletes:ops(name,'DELE'),mkdir:ops(name,'MKD')};
};
const save=(file,content)=>cell.probe({op:'save',file,content});
const upload=file=>cell.command('sftpSyncAI.upload.file',[{file}]);
const writeLocal=async(file,content)=>{
  await fs.mkdir(path.dirname(local(file)),{recursive:true});
  await fs.writeFile(local(file),content);
};
const definitions=()=>[...sites.values()].map(item=>item.config);
const config=()=>write(cell.configFile,definitions());
async function serverEvidence() {
  const result={};
  for(const [name,{server}] of sites) {
    const box=server.sandbox;
    const files=(await box.snapshot()).filter(item=>item.type==='file'&&item.path!=='/sample.txt');
    const mutations=box.operations.filter(row=>['STOR','DELE','RNTO','RMD'].includes(row.operation));
    result[name]={...counters(name),mutations,files:files.map(item=>{
      const data=Buffer.from(item.content,'base64');
      return {path:item.path,size:data.length,sha256:sha256(data)};
    })};
  }
  return result;
}
const labels={};
let client,bucket;
const caps=name=>client.run('get_capabilities',{workspace:bucket,connectionId:labels[name]});
const discovery=async()=> (await client.run('conflicts_workspaces',{})).workspaces[0];
async function signIn(name) {
  const job=await start(cell,'connectProject',labels[name]);
  await ui(cell,'Connect');
  await cell.done(job);
  await waitFor(()=>connection(name).server.activeConnections===1,'manual sign-in '+name);
}
async function add(name,context,extra={}) {
  const server=await startFTP();
  const cfg={name:'Fixture '+name,context,protocol:'ftp',host:'127.0.0.1',port:server.port,
    ...server.sandbox.credentials,remotePath:'/site',uploadOnSave:false,conflictCheck:false,
    watcher:{files:false},backup:{enabled:false},...extra};
  sites.set(name,{server,config:cfg});
  await server.sandbox.mkdir('/site');
  await fs.mkdir(local(context),{recursive:true});
}
async function prepare() {
  const candidate=await cellSetup(cell);
  await fs.mkdir(path.dirname(cell.configFile));
  for (const [name,autoUpload] of [['both',true],['remove',false]]) {
    await add(name,name,{watcher:{files:'**/*.txt',autoUpload,autoDelete:true,autoRename:false}});
    for(const mode of ['disabled','onConnect'])for(const role of ['replace','gone']){
      const file=name+'/'+mode+'-'+role+'.txt';
      await writeLocal(file,'original '+file);
    }
  }
  await add('parent','outer');
  await add('child','outer/review/child');
  await add('manual','outer/review/manual',{uploadOnSave:true});
  await add('invalid','outer/review/invalid',{ignoreFile:'not-present.ignore'});
  await add('rules','rules',{uploadOnSave:true,ignoreFile:'changes.ignore'});
  await add('peer','peer',{uploadOnSave:true});
  await add('profile','profile',{uploadOnSave:true,remotePath:'/base',
    profiles:{ONLY:{remotePath:'/named'}},defaultProfile:'ONLY'});
  for(const name of ['/base','/named'])await connection('profile').server.sandbox.mkdir(name);
  for(const file of ['outer/review/own.txt','outer/review/child/own.txt','outer/review/manual/own.txt',
    'outer/review/invalid/own.txt','rules/excluded.txt','rules/allowed.txt','peer/value.txt','profile/current.txt']) {
    await writeLocal(file,'initial '+file);
  }
  await writeLocal('changes.ignore','previous-name.txt\n');
  await config();
  record.installation=await cell.launch();
  const audit=record.installation;
  assert(audit.isolated && audit.storageIsolated && audit.trust && audit.trustEnabled);
  assert.equal(audit.sha256,candidate.sha);
  await cell.descriptor();
  client=await cell.mcp('launcher',true);
  const scope=await discovery();
  bucket=scope.bucket;
  for(const [name,site] of sites) {
    const row=scope.connections.find(item=>item.name===site.config.name);
    if(name==='invalid')assert(!row);
    else {assert(row,'Missing '+name);labels[name]=row.connectionId;}
    assert.equal(site.server.sandbox.connectionCount,0,'Unexpected login '+name);
  }
  assert.equal(scope.connections.length,sites.size-1);
  await cell.command('notifications.clearAll');
  await report('Isolated editor, working connections and rejected nested configuration verified');
}
async function watcher(name,mode) {
  const enabled=name==='both';
  const replace=mode+'-replace.txt',gone=mode+'-gone.txt';
  const localFile=name+'/'+replace,goneFile=name+'/'+gone;
  const previous='original '+localFile,next='new content '+localFile+'\n';
  await policy(cell,mode==='disabled'?'Disabled':'On Connect','No Files',labels[name]);
  const access=await caps(name);
  assert.equal(access.aiAccess,mode);
  assert.equal(access.connectionMode,'automatic');
  assert.equal(access.automation.watcherAutoDelete,true);
  assert.equal(access.automation.watcherAutoUpload,enabled);
  for(const file of [localFile,goneFile])await upload(file);
  await stored(name,target(replace),previous);
  await stored(name,target(gone),'original '+goneFile);
  await sleep(350);
  const before=counters(name);
  await fs.unlink(local(localFile));
  const began=performance.now();
  await sleep(110);
  await fs.writeFile(local(localFile),next,{flag:'wx'});
  const replacementMs=performance.now()-began;
  assert(replacementMs<550,'Missed watcher replacement window');
  if(enabled)await stored(name,target(replace),next);
  await sleep(quietMs);
  const after=counters(name),value=await bytes(name,target(replace));
  const row={mode,autoUpload:enabled,replacementMs,removed:after.deletes-before.deletes,
    uploaded:after.stores-before.stores,expectedHash:sha256(Buffer.from(enabled?next:previous)),
    observedHash:value&&sha256(value)};
  record.watcher.push(row);
  await report({name,...row});
  assert.equal(row.removed,0);
  assert.equal(row.uploaded,enabled?1:0);
  assert.equal(row.observedHash,row.expectedHash);
  await fs.unlink(local(goneFile));
  await waitFor(async()=>ops(name,'DELE',target(gone))===1 &&
    !await connection(name).server.sandbox.exists(target(gone)),'real deletion '+name,12000);
  await sleep(quietMs);
  row.positiveDeletes=ops(name,'DELE',target(gone));
  row.finalReplaceDeletes=ops(name,'DELE',target(replace));
  row.finalReplaceStores=ops(name,'STOR',target(replace));
  assert.equal(row.positiveDeletes,1);
  assert.equal(row.finalReplaceDeletes,0);
  assert.equal(row.finalReplaceStores,enabled?2:1);
  assert(await exact(name,target(replace),enabled?next:previous));
}
async function nested() {
  await setting(cell,labels.manual,'Connection Mode','Manual');
  const inactive=await caps('manual');
  assert.equal(inactive.connectionMode,'manual');
  assert.equal(inactive.transports.ftp,'disconnected');
  const own='outer/review/own.txt';
  await cell.command('sftpSyncAI.upload.folder',[{file:'outer/review'}]);
  await stored('parent','/site/review/own.txt','initial '+own);
  await sleep(quietMs);
  const parent=connection('parent').server.sandbox;
  const unexpected=parent.operations.filter(row=>/^\/site\/review\/(manual|invalid|child)(\/|$)/.test(row.target));
  record.nested={parent:counters('parent'),unexpected:unexpected.map(row=>row.operation),
    children:Object.fromEntries(['child','manual','invalid'].map(name=>[name,counters(name)]))};
  await report(record.nested);
  assert.equal(record.nested.parent.stores,1);
  assert.equal(unexpected.length,0);
  for (const name of ['child','manual','invalid']) {
    assert.equal(counters(name).connections,0);
    assert.equal(await parent.exists('/site/review/'+name),false);
  }
  const child='outer/review/child/own.txt';
  await upload(child);
  await stored('child','/site/own.txt','initial '+child);
  assert.equal(counters('child').stores,1);
  assert.equal(counters('parent').stores,1);
  record.nested.ownRoute=true;
}
async function ignoreFile() {
  await policy(cell,'On Connect','No Files',labels.peer);
  const old='first permitted value';
  await save('rules/excluded.txt',old);
  await stored('rules','/site/excluded.txt',old);
  await save('peer/value.txt','peer before');
  await stored('peer','/site/value.txt','peer before');
  await sleep(750);
  const peer=await caps('peer'),baseline=counters('peer'),initial=counters('rules');
  assert(peer.sessionId && baseline.active===1 && initial.active===1);
  await fs.writeFile(local('changes.ignore'),'excluded.txt\n');
  await waitFor(()=>!counters('rules').active,'changed dependency closed its service',10000);
  await sleep(650);
  const after=await caps('peer');
  const changed=counters('peer');
  record.dependency={sameSession:after.sessionId===peer.sessionId,before:baseline,after:changed,affected:initial};
  await report(record.dependency);
  assert(record.dependency.sameSession);
  assert.deepEqual(changed,baseline);
  await save('rules/excluded.txt','must stay local');
  await save('rules/allowed.txt','permitted after reload');
  await save('peer/value.txt','peer still active');
  await stored('rules','/site/allowed.txt','permitted after reload');
  await stored('peer','/site/value.txt','peer still active');
  await sleep(quietMs);
  assert(await exact('rules','/site/excluded.txt',old));
  assert.equal(ops('rules','STOR','/site/excluded.txt'),1);
  assert.equal(counters('peer').connections,baseline.connections);
  assert.equal((await caps('peer')).sessionId,peer.sessionId);
  record.dependency.afterSaves=counters('peer');
  record.dependency.excludedStores=ops('rules','STOR','/site/excluded.txt');
}
async function renamed() {
  const name='manual',file='outer/review/manual/own.txt';
  await signIn(name);
  await save(file,'authorized manual save');
  await stored(name,'/site/own.txt','authorized manual save');
  await sleep(800);
  await cell.command('sftpSyncAI.disconnectProject',[labels.manual]);
  await waitFor(()=>!counters(name).active,'manual disconnect');
  assert.equal((await caps(name)).state,'blocked');
  const before=counters(name);
  const renamed='Renamed private fixture';
  connection(name).config.name=renamed;
  await config();
  const updated=await waitFor(async()=>(await discovery()).connections.find(row=>row.name===renamed),'updated label',12000);
  const sameId=updated.connectionId===labels.manual;
  const current=await caps(name);
  record.renamed={sameId,state:current.state,mode:current.connectionMode,before};
  await report(record.renamed);
  assert(sameId);
  assert.equal(current.connectionMode,'manual');
  assert.equal(current.state,'blocked');
  assert.equal(current.automation.uploadOnSave,true);
  await save(file,'changed while blocked');
  await sleep(quietMs);
  assert.deepEqual(counters(name),before);
  assert(await exact(name,'/site/own.txt','authorized manual save'));
  assert.equal(counters('parent').stores,1);
  record.renamed.afterBlockedSave=counters(name);
  await signIn(name);
  await sleep(quietMs);
  assert.equal(counters(name).stores,before.stores);
  await save(file,'new explicit session');
  await stored(name,'/site/own.txt','new explicit session');
  assert.equal(counters(name).stores,before.stores+1);
  record.renamed.afterFreshSave=counters(name);
}
async function missingProfile() {
  const site=connection('profile');
  assert.equal((await caps('profile')).profile,'ONLY');
  await save('profile/current.txt','named target');
  await stored('profile','/named/current.txt','named target');
  await sleep(750);
  delete site.config.profiles;
  delete site.config.defaultProfile;
  await config();
  await waitFor(async()=>{
    const state=await caps('profile');
    return state.profile===null && state.state==='blocked' && !counters('profile').active;
  },'missing profile blocked',12000);
  const before=counters('profile');
  await save('profile/current.txt','unconfirmed base');
  await sleep(quietMs);
  assert.deepEqual(counters('profile'),before);
  assert.equal(await site.server.sandbox.exists('/base/current.txt'),false);
  record.profile={before,blocked:true};
  await report('Removed profile blocked a silent fallback');
  const job=await start(cell,'setProfile',labels.profile);
  await choose(cell,'Base connection');
  await cell.done(job);
  await sleep(quietMs);
  const selected=await caps('profile');
  assert(selected.ok);
  assert.equal(selected.profile,null);
  assert.notEqual(selected.state,'blocked');
  assert.equal(counters('profile').stores,before.stores);
  assert.equal(await site.server.sandbox.exists('/base/current.txt'),false);
  await save('profile/current.txt','explicit base');
  await stored('profile','/base/current.txt','explicit base');
  await sleep(quietMs);
  assert(await exact('profile','/named/current.txt','named target'));
  assert.equal(ops('profile','STOR','/base/current.txt'),1);
  assert.equal(ops('profile','STOR','/named/current.txt'),1);
  record.profile.after=counters('profile');
  record.profile.selectedBase=true;
}
async function main() {
  record.case='T42, T43, T57 watcher replacement, nested ownership and isolated reloads';
  record.watcher=[];
  try {
    await prepare();
    for (const name of ['both','remove'])for(const access of ['disabled','onConnect'])await watcher(name,access);
    await nested();
    await ignoreFile();
    await renamed();
    await missingProfile();
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>[...sites.values()].every(item=>!item.server.activeConnections),'all connections released',10000);
    record.final=await serverEvidence();
    const commands=Object.values(record.final).flatMap(site=>site.mutations);
    assert.equal(commands.filter(row=>row.operation==='STOR').length,20);
    assert.equal(commands.filter(row=>row.operation==='DELE').length,4);
    assert.equal(commands.length,24);
    record.completed=new Date().toISOString();
    await report('All boundary checks passed');
  } finally {
    try {await cell.close();}
    finally {await Promise.all([...sites.values()].map(site=>site.server.close()));}
    record.closed=!cell.process;
    await write(evidence,record);
  }
}
console.log(record.session);
main().catch(async error=>{
  record.failure={code:error.code||error.name,location:error.stack?.match(/installed-boundaries\.js:\d+/)?.[0],
    message:String(error.message).slice(0,160)};
  await write(evidence,record);
  console.error(record.failure);
  process.exitCode=1;
});
