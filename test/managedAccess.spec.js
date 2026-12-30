const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID}=require('node:crypto');

const mockWorkspace = {isTrusted:true, textDocuments:[], getConfiguration:()=>({get:(key,def)=>key==='enabled'?true:def})};
jest.mock('vscode',()=>({
  workspace:mockWorkspace,
  CancellationTokenSource:class { cancel(){} dispose(){} },
  EventEmitter:class { fire(){} event(){} },
  window:{createOutputChannel:()=>({appendLine(){}}),createStatusBarItem:()=>({show(){},hide(){}})},
  StatusBarAlignment:{Left:1},TreeItemCollapsibleState:{None:0},
  commands:{executeCommand:()=>Promise.resolve()},Uri:{file:file=>({fsPath:file,scheme:'file'})},
}));
const {FolderStore,newConnection,defaultPolicy,localIdentity}=require('../src/access/state');
const {trusted,inScope,fileRight,validRelative,protectedPath,localProgramSignature}=require('../src/access/guards');
const {reservePaths}=require('../src/access/locks');
const {Project}=require('../src/access/project');
const {Trace,Journal,beforeChange,changeConfirmed,changeRejected,withTrace}=require('../src/access/trace');
const FileService=require('../src/core/fileService').default;
const startFTP=require('./fixtures/ftpServer');
const {readPrivate}=require('../src/access/storage');

let dir, store, markers, services, markerStore;
const projectHost={changed:jest.fn(),legacyCredential:()=>false,canUse:()=>true,secrets:{get:async()=>undefined}};
beforeEach(async()=>{
  dir=await fs.mkdtemp(path.join(os.tmpdir(),'sftp-access-'));
  markers=new Map();
  markerStore={get:key=>markers.get(key),update:async(k,v)=>markers.set(k,v)};
  await fs.mkdir(path.join(dir,'workspace'));
  store=new FolderStore(path.join(dir,'data'),path.join(dir,'workspace'),markerStore);
  services=[];
  mockWorkspace.isTrusted=true;
  mockWorkspace.textDocuments=[];
});
afterEach(async()=>{
  for(const service of services)service.dispose();
  await fs.rm(dir,{recursive:true,force:true});
});
function local(patch={},pause=false){
  const cfg={name:'Shop',host:'127.0.0.1',protocol:'ftp',port:21,username:'test',password:'test',
    remotePath:'/web',uploadOnSave:true,profiles:{DEV:{remotePath:'/dev'},PROD:{remotePath:'/prod'}},defaultProfile:'DEV',...patch};
  const saved=newConnection(cfg.name,localIdentity(cfg),cfg.defaultProfile);
  store.state.connections.push(saved);
  const service=new FileService(store.workspace,store.workspace,cfg);
  services.push(service);
  return new Project(service,store,saved,projectHost,pause);
}

test('T01 T43 T45 login mode is independent of AI access and automation review',async()=>{
  const a=local({},true),b=local({name:'Other',defaultProfile:'PROD'});
  expect([a.profile,b.profile]).toEqual(['DEV','PROD']);
  expect(a.state()).toBe('policyRequired');
  expect(a.manual).toBe(false);
  expect(a.canAutomate()).toBe(false);
  expect(b.canAutomate()).toBe(true);
  await a.confirmTarget();
  expect(a.canAutomate()).toBe(true);
  expect(a.state()).toBe('policyRequired');
  const old=a.config;
  const session=a.sessionId;
  await a.switchProfile('PROD',false);
  expect(a.config.remotePath).toBe('/prod');
  await a.switchProfile('DEV',false);
  expect(a.sessionId).not.toBe(session);
  expect(()=>old.assertCurrent()).toThrow(/changed/);
  expect(b.profile).toBe('PROD');
  expect(b.generation).toBe(1);
});

test('T10 T11 T12 T42 Manual is silent, disconnect blocks reuse and revoke does not close personal resources',async()=>{
  const fixture=await startFTP();
  try{
    const p=local({port:fixture.port});
    await p.changePolicy({...p.policy,connectionMode:'manual',aiAccess:'onConnect'});
    await expect(p.openFiles(p.config,false)).rejects.toMatchObject({code:'session_required'});
    await expect(p.openFiles(p.config,true)).rejects.toMatchObject({code:'session_required'});
    expect(p.canAutomate()).toBe(false);
    expect(fixture.sandbox.connectionCount).toBe(0);
    await p.explicit('files');
    expect(p.state()).toBe('granted');
    expect(p.canAutomate()).toBe(true);
    const guard=p.guard(p.generation,true);
    const ai=jest.fn(),personal=jest.fn();
    p.register('files',true,ai);
    p.register('files',false,personal);
    await p.revoke();
    expect(ai).toHaveBeenCalledTimes(1);
    expect(personal).not.toHaveBeenCalled();
    expect(p.canAutomate()).toBe(true);
    expect(p.state()).toBe('revoked');
    await p.grant();
    expect(()=>guard()).toThrow();
    const previous=p.config;
    const work=p.disconnect();
    expect(()=>previous.assertCurrent()).toThrow();
    expect(personal).toHaveBeenCalledTimes(1);
    await work;
    await expect(p.openFiles(p.config,false)).rejects.toMatchObject({code:'disconnected'});
    expect(fixture.sandbox.connectionCount).toBe(1);
    const restart=new FolderStore(store.root,store.workspace,markerStore);
    await restart.load();
    expect(restart.state.connections[0].blocked).toBe(true);
  }finally{await fixture.close();}
});

test('T41 waiting on one profile does not seize another, cancellation cannot switch late',async()=>{
  const a=local(),b=local({name:'Neighbour'});
  let release;
  a.track(new Promise(done=>{release=done;}));
  const switching=a.switchProfile('PROD',true);
  expect(a.canAutomate()).toBe(false);
  expect(b.canAutomate()).toBe(true);
  a.cancelSwitch();
  expect(await switching).toBe(false);
  release();
  expect(a.profile).toBe('DEV');
  expect(a.canAutomate()).toBe(true);
  expect(await a.switchProfile('PROD',true)).toBe(true);
});
test('T16 trust is checked again after a decision and unconfirmed trust stays closed',async()=>{
  const p=local();
  const initial=p.config;
  mockWorkspace.isTrusted=false;
  expect(()=>initial.assertCurrent()).toThrow();
  expect(p.canAutomate()).toBe(false);
  mockWorkspace.isTrusted=undefined;
  expect(trusted()).toBe(false);
  mockWorkspace.isTrusted=true;
  const config=mockWorkspace.getConfiguration;
  try {
    mockWorkspace.getConfiguration=()=>({get:()=>false});
    expect(trusted()).toBe(false);
    mockWorkspace.getConfiguration=()=>{throw new Error('No API');};
    expect(trusted()).toBe(false);
  }finally{mockWorkspace.getConfiguration=config;}
  const file=path.join(store.workspace,'lint.js');
  await fs.writeFile(file,'A');
  const first=localProgramSignature('node lint.js',store.workspace);
  await fs.writeFile(file,'B');
  expect(localProgramSignature('node lint.js',store.workspace).signature).not.toBe(first.signature);
  expect(localProgramSignature('node lint.js && other',store.workspace).stable).toBe(false);
});
test('T16 System SSH verifies changed local parameters and a referenced file after earlier consent',async()=>{
  const {systemSsh}=require('../src/commands/commandOpenSshConnection');
  const ui=require('vscode').window;
  const prompt=ui.showWarningMessage,create=ui.createTerminal;
  const p=local({protocol:'sftp',port:22,sshCustomParams:'-F ./connection.conf'});
  const config=path.join(p.service.workspace,'connection.conf');
  await fs.writeFile(config,'Host synthetic\n');
  p.policy.sshCommands='fullAccess';
  const send=jest.fn(),decisions=[];
  ui.createTerminal=jest.fn(()=>({sendText:send,show:jest.fn()}));
  ui.showWarningMessage=jest.fn(async(_message,_details,choice)=>{
    if(choice==='Start System SSH')return choice;
    decisions.push(choice);
    return decisions.length===1 ? choice : undefined;
  });
  try{
    await systemSsh(p);
    expect(send).toHaveBeenCalledTimes(1);
    await systemSsh(p);
    expect(send).toHaveBeenCalledTimes(2);
    expect(decisions).toEqual(['Trust This Action']);
    await fs.writeFile(config,'Host modified\n');
    await systemSsh(p);
    expect(decisions).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(2);
    await fs.writeFile(config,'Host synthetic\n');
    p.service._config.sshCustomParams='-F ./connection.conf -o ConnectTimeout=3';
    await systemSsh(p);
    expect(decisions).toHaveLength(3);
    expect(send).toHaveBeenCalledTimes(2);
    expect(p.sshConnected).toBe(false);
  }finally{ui.showWarningMessage=prompt;ui.createTerminal=create;}
});

test('T18 T39 T48 forbidden content and a late dirty buffer are checked in the originating exchange',()=>{
  const p=local(),config=p.config;
  const file=path.join(store.workspace,'changed.php');
  const checks=()=>config.assertCurrent(file);
  checks();
  mockWorkspace.textDocuments.push({isDirty:true,uri:{scheme:'file',fsPath:file}});
  expect(()=>inScope({service:p.service,ai:true,check:()=>{}},checks)).toThrow(/unsaved/);
  for(const relative of ['.vscode/sftp.json','.env.production','.git/config','private.key','x/id_ed25519']){
    expect(()=>config.assertCurrent(path.join(store.workspace,relative))).toThrow();
  }
  expect(protectedPath('bitrix/.settings.php',true)).toBe(true);
  expect(protectedPath('bitrix/php_interface/dbconn.php',true)).toBe(true);
  const policy={...defaultPolicy(true),files:[{path:'local',actions:['metadata']}]};
  expect(fileRight(policy,'local/a','metadata')).toBe(true);
  expect(fileRight(policy,'local/a','read')).toBe(false);
  expect(fileRight(policy,'local2/a','metadata')).toBe(false);
});
test('T17 T44 exact POSIX paths and ancestor reservations',()=>{
  for(const input of ['../dir','a//b','/root','C:/test','\\file','dir/%2e%2e','file?','file*','file[0]','x/\0']){
    expect(validRelative(input)).toBe(false);
  }
  expect(validRelative('Русский проект/Фото 1.jpg')).toBe(true);
  const route={protocol:'sftp',host:'lab',port:22};
  const release=reservePaths(route,['/a','/b/é']);
  try{
    expect(()=>reservePaths(route,['/b'])).toThrow();
    expect(()=>reservePaths(route,['/b/é'])).toThrow();
    expect(()=>reservePaths(route,['/unrelated','/a/file'])).toThrow();
    reservePaths(route,['/A','/b/e\u0301','/apple'])();
  }finally{release();}
  reservePaths(route,['/b'])();
});
test('T45 no state differs from a missing expected binding or corrupt settings',async()=>{
  await store.load();
  const p=local();
  p.policy.aiAccess='disabled';
  await store.save();
  const next=()=>new FolderStore(store.root,store.workspace,markerStore);
  const file=path.join(store.root,'bindings',store.bucket+'.state');
  const saved=await readPrivate(file);
  expect(saved.connections[0].targets[p.targetId].aiAccess).toBe('disabled');
  await fs.writeFile(file,'{}');
  await expect(next().load()).rejects.toMatchObject({code:'state_invalid'});
  await fs.unlink(file);
  await expect(next().load()).rejects.toMatchObject({code:'state_invalid'});
  markers.clear();
  await expect(next().load()).resolves.toBeUndefined();
});
test('T56 T59 restart preserves uncertain request linkage and last 100 groups across profiles',async()=>{
  const p=local(), q=local({name:'Independent'});
  const target=p.traceTarget(), requestId=randomUUID();
  const crash=new Trace(p.journal,target,'AI','upload_files',()=>{},{requestId},['a','b','c']);
  await withTrace(crash,async()=>{
    await beforeChange('a');
    await changeConfirmed('a','d'.repeat(64));
    await beforeChange('b');
  });
  const denied=new Trace(q.journal,q.traceTarget(),'User','rename',()=>{});
  await withTrace(denied,async()=>{await beforeChange('n');await changeRejected('n');});
  await denied.finish('failed');
  const waiting=new Trace(p.journal,target,'AI','upload_files',()=>{});
  await waiting.mark('awaiting','conflict');
  await waiting.finish('conflict');
  for(let i=0;i<101;i++){
    const trace=new Trace(p.journal,{...target,profile:i%2?'DEV':'PROD'},'Save','upload',()=>{});
    await trace.mark('a'+i,'confirmed');
    await trace.finish('completed');
  }
  const restart=new Journal(store.root,p.connectionId);
  await restart.load();
  const entries=restart.entries();
  expect(entries).toHaveLength(102);
  expect(entries.filter(e=>e.status==='completed')).toHaveLength(100);
  const record=entries.find(e=>e.requestId===requestId);
  expect(record.operationId).toBe(crash.entry.operationId);
  expect(record.items.map(s=>s.state)).toEqual(['confirmed','unknown','not_sent']);
  expect(record.status).toBe('unknown');
  await restart.clearCompleted();
  const again=new Journal(store.root,p.connectionId);
  await again.load();
  expect(again.entries()).toHaveLength(2);
  expect(q.journal.entries()).toHaveLength(1);
  await again.review(record.operationId);
  await again.clearCompleted();
  expect(again.entries()).toHaveLength(1);
},30000);

test.each(['sync Local → Remote','sync Remote → Local'])('Local operation %s enters Activity before dispatch',async action=>{
  const p=local();
  const task=jest.fn(async()=>{
    await beforeChange('/site/sync.txt');
    await changeConfirmed('/site/sync.txt');
  });
  await p.run(p.config,action,'/site/sync.txt',task);
  expect(task).toHaveBeenCalledTimes(1);
  expect(p.journal.entries()).toMatchObject([{action,source:'User',status:'completed',items:[{state:'confirmed'}]}]);
  expect(()=>new Trace(p.journal,p.traceTarget(),'User',action+'\nunsafe',()=>{})).toThrow();
});

test('T12 a targeted permission change leaves unrelated work and personal resources live',async()=>{
  const project=local();
  await project.changePolicy({...project.policy,aiAccess:'onConnect',sshCommands:'fullAccess'});
  const session=project.sessionId;
  const ssh=project.serviceSignal('ssh');
  const files=project.serviceSignal('files');
  const terminal=jest.fn();
  project.register('ssh',false,terminal);
  await project.changePolicy({...project.policy,sshCommands:'disabled'});
  expect(ssh.aborted).toBe(true);
  expect(files.aborted).toBe(false);
  expect(project.sessionId).toBe(session);
  expect(terminal).not.toHaveBeenCalled();
  await project.revoke();
  expect(files.aborted).toBe(true);
  expect(terminal).not.toHaveBeenCalled();
  expect(project.sessionId).not.toBe(session);
  expect(project.state()).toBe('revoked');
  await project.disconnect();
  expect(terminal).toHaveBeenCalledTimes(1);
});

test('T12 stale policy dialogs cannot change an explicit revocation', async () => {
  const {checkChoice}=require('../src/access/choices');
  const p=local();
  await p.changePolicy({...p.policy,aiAccess:'onConnect'});
  const check=checkChoice(p);
  const oldSettings={...p.policy};
  await p.revoke();
  expect(()=>check()).toThrow(/changed/);
  await p.changePolicy({...oldSettings,timeoutSeconds:150});
  expect(p.state()).toBe('revoked');
  expect(p.saved.targets[p.targetId].revoked).toBe(true);
});

test('T41 a delayed Manual grant never transfers to the next connected profile',async()=>{
  const server=await startFTP();
  try {
    const p=local({port:server.port});
    await p.changePolicy({...p.policy,aiAccess:'manual'});
    await p.explicit('files');
    expect(p.state()).toBe('awaitingGrant');
    let release;
    const pending=new Promise(resolve=>{release=resolve;});
    jest.spyOn(store,'save').mockImplementationOnce(()=>pending);
    const approval=p.grant();
    await p.switchProfile('PROD',false);
    await p.changePolicy({...p.policy,aiAccess:'manual'});
    await p.explicit('files');
    expect(p.state()).toBe('awaitingGrant');
    release();
    const completion=await approval.then(()=>undefined,error=>error.code);
    expect(p.state()).toBe('awaitingGrant');
    expect(completion).toBe('session_revoked');
    await p.disconnect();
  }finally{await server.close();}
});

test('T59 tree menus follow one selected service, current access and its actual tunnel count',async()=>{
  const {rootMenu}=require('../src/access/presentation');
  const menu=require('../package.json').contributes.menus['view/item/context'];
  const has=(value,cmd)=>menu.some(row=>row.command==='sftpSyncAI.'+cmd &&
    row.when?.startsWith('view == remoteExplorer && viewItem =~ /^(root|managedRoot):/') &&
    [...row.when.matchAll(/viewItem =~ \/([^/]+)\//g)].every(m=>new RegExp(m[1]).test(value)));
  const plain=local();
  await plain.changePolicy({...plain.policy,aiAccess:'disabled'});
  const offline=rootMenu(plain,0);
  expect(has(offline,'testConnection')).toBe(true);
  expect(has(offline,'connectProject')).toBe(true);
  expect(has(offline,'manageAiPermissions')).toBe(true);
  for(const name of ['openConnectInTerminal','manageSshActions','startSshTunnel','stopSshTunnel',
     'manageDatabaseConnections','disconnectProject','revokeAiAccess','grantAiAccess']) {
    expect([name,has(offline,name)]).toEqual([name,false]);
  }
  const fixture=await startFTP();
  try {
    const p=local({name:'Other',port:fixture.port,ssh:{host:'127.0.0.1',username:'lab',port:2200}});
    await p.changePolicy({...p.policy,aiAccess:'manual'});
    await p.explicit('files');
    const before=rootMenu(p,0);
    expect(has(before,'grantAiAccess')).toBe(true);
    expect(has(before,'revokeAiAccess')).toBe(false);
    expect(has(before,'startSshTunnel')).toBe(true);
    expect(has(before,'stopSshTunnel')).toBe(false);
    expect(has(before,'manageDatabaseConnections')).toBe(true);
    await p.grant();
    const after=rootMenu(p,1);
    expect(has(after,'grantAiAccess')).toBe(false);
    expect(has(after,'revokeAiAccess')).toBe(true);
    expect(has(after,'stopSshTunnel')).toBe(true);
    expect(has(after,'disconnectProject')).toBe(true);
    expect(rootMenu(plain,0)).toEqual(offline);
    await p.disconnect();
  }finally{await fixture.close();}
});

test('T56 T59 interrupted success and unsent backup are visible in Needs Attention until reviewed',async()=>{
  const {TransferQueueProvider}=require('../src/modules/transferQueue');
  const {outcomeDetails}=require('../src/access/presentation');
  const p=local();
  const provider=new TransferQueueProvider();
  const complete=new Trace(p.journal,p.traceTarget(),'User','upload',()=>{});
  await complete.mark('/dev/done.txt','confirmed');
  const pending=new Trace(p.journal,p.traceTarget(),'User','restore',()=>{});
  await pending.holdBackup('/dev/restore.txt',randomUUID());
  p.journal=new Journal(store.root,p.connectionId);
  await p.journal.load();
  provider.bind({all:[p]});
  provider.setFilter('Needs Attention');
  const rows=()=>provider.getChildren().filter(item=>item.type==='date').flatMap(day=>provider.getChildren(day));
  try {
    expect(rows().map(item=>item.entry.status).sort()).toEqual(['cancelled','completed']);
    const pinned=rows().find(item=>item.entry.operationId===pending.entry.operationId);
    expect(outcomeDetails(pinned.entry)).toContain('Review backup protection');
    await p.journal.clearCompleted();
    expect(rows()).toHaveLength(2);
    await p.journal.review(complete.entry.operationId);
    expect(rows().map(item=>item.entry.operationId)).toEqual([pending.entry.operationId]);
    await p.journal.review(pending.entry.operationId);
    expect(rows()).toHaveLength(0);
  }finally{provider.dispose();}
});

test('T59 one completed Local event appears only once and can be revealed from its notification',async()=>{
  const {activityStore,withActivityOrigin,withActivityOperation,recordActivityAction}=require('../src/modules/activity');
  const {TransferQueueProvider}=require('../src/modules/transferQueue');
  const p=local();
  const provider=new TransferQueueProvider();
  provider.bind({all:[p]});
  activityStore.reset();
  const info={connectionId:p.connectionId,key:'only',label:'Shop',workspace:dir,basePath:dir,remotePath:'/dev',protocol:'ftp'};
  try{
    await withActivityOrigin('save',()=>p.run(p.config,'upload','/dev/p.txt',()=>
      withActivityOperation('upload',info,()=>recordActivityAction('upload',path.join(dir,'p.txt'),'/dev/p.txt',async()=>{
        expect(provider.getChildren().filter(row=>row.type==='group')).toHaveLength(1);
        await beforeChange('/dev/p.txt');
        await changeConfirmed('/dev/p.txt');
      }))));
    const [group]=activityStore.groups.values();
    expect(p.journal.entries()).toHaveLength(1);
    const tree=provider.getChildren();
    expect(tree.map(item=>item.type)).toEqual(['date']);
    const [row]=provider.getChildren(tree[0]);
    expect(row.entry).toMatchObject({source:'Save',status:'completed'});
    expect(provider.revealTarget(group).id).toBe(row.id);
    expect(provider.getChildren(row)).toHaveLength(1);
  }finally{provider.dispose();activityStore.reset();}
});

test('T59 one selection retains one ordered group per destination, even when one item fails', async()=>{
  const {withActivityInvocation}=require('../src/modules/activity');
  const first=local(),second=local({name:'Other'});
  const send=(p,file,fail=false)=>p.run(p.config,'upload file',file,async()=>{
    await beforeChange(file);
    if(fail){await changeRejected(file);throw new Error('Rejected by fixture.');}
    await changeConfirmed(file);
  });
  await withActivityInvocation('Upload Files',async()=>{
    const tasks=await Promise.allSettled([send(first,'/dev/a'),send(first,'/dev/b',true),send(second,'/dev/c')]);
    expect(tasks.map(item=>item.status)).toEqual(['fulfilled','rejected','fulfilled']);
  });
  expect(first.journal.entries()).toHaveLength(1);
  expect(second.journal.entries()).toHaveLength(1);
  const a=first.journal.entries()[0],b=second.journal.entries()[0];
  expect(a.batchId).toBeTruthy();
  expect(a.batchId).toBe(b.batchId);
  expect(a.status).toBe('partial');
  expect(a.items).toMatchObject([{path:'/dev/a',state:'confirmed'},{path:'/dev/b',state:'refused'}]);
  expect(b).toMatchObject({status:'completed',items:[{path:'/dev/c',state:'confirmed'}]});
  const reopened=new Journal(store.root,first.connectionId);
  await reopened.load();
  expect(reopened.entries()).toEqual([a]);
});
