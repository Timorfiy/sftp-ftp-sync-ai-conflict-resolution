'use strict';
// A real sftp.json and ignore files in a disposable workspace. The editor
// supplies the file notifications, the extension owns all network activity.
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const ftp=require('../fixtures/ftpServer');
jest.mock('vscode',()=>{
  const watchers=[];
  class Uri {
    static file(fsPath){return Object.assign(new Uri(),{fsPath,scheme:'file'});}
    static parse(value){
      const url=new URL(value);
      return Object.assign(new Uri(),{scheme:url.protocol.slice(0,-1),query:decodeURIComponent(url.search.slice(1)),authority:url.host});
    }
  }
  const workspace={isTrusted:true,textDocuments:[],getConfiguration:()=>({get:(key,def)=>key==='enabled'?true:def}),
    createFileSystemWatcher(pattern){
      const noop=()=>({dispose(){}});
      const watcher={pattern,onDidCreate:noop,onDidDelete:noop,onDidChange(fn){this.changed=fn;return noop();},
        dispose(){watchers.splice(watchers.indexOf(this),1);}};
      watchers.push(watcher);return watcher;
    }};
  return {watchers,workspace,Uri,CancellationTokenSource:class {cancel(){} dispose(){}},
    EventEmitter:class {fire(){} event(){} dispose(){}},StatusBarAlignment:{Left:1},
    window:{createOutputChannel:()=>({appendLine(){}}),createStatusBarItem:()=>({show(){},hide(){}}),
      showInformationMessage:async()=>undefined,showWarningMessage:async()=>undefined,
      showErrorMessage:async()=>undefined,showQuickPick:jest.fn()},
    TreeItemCollapsibleState:{None:0},commands:{executeCommand:async()=>{}},
    DiagnosticSeverity:{Error:0,Warning:1},Diagnostic:class {}, Range:class {},
    RelativePattern:class{constructor(parent,pattern){Object.assign(this,{parent,pattern});}},
    languages:{createDiagnosticCollection:()=>({set(){},delete(){},dispose(){}})}};
});
jest.mock('../../src/host',()=>({getUserSetting:()=>({get:(_key,def)=>def}),setContextValue:()=>{},
  getOpenTextDocuments:()=>[],showInformationMessage:async()=>undefined,showWarningMessage:async()=>undefined}));
jest.mock('../../src/modules/fileWatcher',()=>({__esModule:true,default:{dispose(){},create(){}}}));
const ui=require('vscode');
const {getConfigPath}=require('../../src/modules/config');
const {Projects}=require('../../src/access/registry');
const {Journal,Trace}=require('../../src/access/trace');
const {localPathKey}=require('../../src/helper/localPaths');
const {ProjectControls}=require('../../src/access/controls');
const {automationSummary}=require('../../src/access/presentation');
const {McpHost}=require('../../src/mcp/host');
const {setProfile}=require('../../src/commands/commandSetProfile');

let dir,registry,workspace,server,one,two,store,ignore,projectFile;
const write=async (...rows)=>fs.writeFile(projectFile,JSON.stringify(rows));
beforeEach(async()=>{
  dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'local-registry-'));
  workspace=path.join(dir,'site');
  projectFile=getConfigPath(workspace);
  ignore=path.join(workspace,'catalog.ignore');
  await fs.mkdir(path.dirname(projectFile),{recursive:true});
  await fs.writeFile(ignore,'old.bin');
  server=await ftp();
  const service=(name,context)=>({name,context,host:'127.0.0.1',port:server.port,
    protocol:'ftp',username:'test',password:'test',remotePath:'/'+context});
  one={...service('Catalog','shop'),ignoreFile:'catalog.ignore',uploadOnSave:true,
    watcher:{files:'**/*.txt',autoDelete:true,autoUpload:false,autoRename:true}};
  two=service('Office','office');
  for(const entry of [one,two])await fs.mkdir(path.join(workspace,entry.context));
  await write(one,two);
  const values=new Map();
  registry=new Projects({globalStorageUri:ui.Uri.file(path.join(dir,'storage')),subscriptions:[],
    globalState:{get:key=>values.get(key),update:async(k,v)=>values.set(k,v)},secrets:{get:async()=>undefined}});
  await registry.add({uri:ui.Uri.file(workspace),name:'Isolated'});
  store=registry.stores[0];
  expect(registry.all.map(p=>p.saved.label)).toEqual(['Catalog','Office']);
});
afterEach(async()=>{
  ui.window.showQuickPick.mockReset();
  jest.restoreAllMocks();
  try { await registry?.dispose(); }
  finally {
    await server?.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
});

// Hold the normal asynchronous reload after its synchronous admission check.
// Exercising both sides of that boundary catches a lost save even on fast disks.
async function duringReload(check) {
  let release,entered;
  const gate=new Promise(resolve=>{release=resolve;});
  const reading=new Promise(resolve=>{entered=resolve;});
  const load=registry.load.bind(registry);
  jest.spyOn(registry,'load').mockImplementationOnce(async folder=>{
    entered();
    await gate;
    return load(folder);
  });
  const pending=registry.reload(workspace);
  try {await check(reading);}
  finally {
    release();
    await pending;
    await registry.folders.get(localPathKey(workspace)).queue.flush();
  }
}

test.each(['header','between checkpoints','final write refused'])('T56 T57 reload during a paged Activity plan at %s',async phase=>{
  const [old,neighbour]=registry.all;
  const guard=old.guard();
  const trace=new Trace(old.journal,old.traceTarget(),'User','upload folder',()=>{});
  const dir=path.join(store.root,'activity',old.connectionId);
  const header=path.join(dir,trace.entry.operationId+'.record');
  const rows=Array.from({length:65},(_,i)=>({path:'/shop/'+i+'.txt'}));
  const replace=async()=>{
    await write({...one,uploadOnSave:false},two);
    await registry.reload(workspace);
  };
  let reload;
  const rename=fs.rename;
  jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
    if(to===header){
      if(phase==='final write refused'&&trace.entry.ended)throw Object.assign(new Error('Synthetic full disk'),{code:'ENOSPC'});
      if(phase!=='between checkpoints'&&!reload){
        reload=replace();
        await delay(50);
      }
    }
    return rename(from,to);
  });
  await trace.plan(rows);
  await (reload||replace());
  const [current,other]=registry.all;
  expect(current).not.toBe(old);
  expect(current.connectionId).toBe(old.connectionId);
  expect(other).toBe(neighbour);
  expect(()=>guard()).toThrow();
  expect(current.journal.entries()[0]).toMatchObject({status:'pending',items:rows});
  expect((await fs.readdir(dir)).filter(n=>n.endsWith('.items'))).toHaveLength(3);
  await trace.finish('cancelled');
  if(phase==='final write refused')expect(trace.entry.warning).toBe('activity_write_failed');
  jest.restoreAllMocks();
  expect(current.journal.entries()[0].status).toBe('cancelled');
  const reopened=new Journal(store.root,current.connectionId);
  await reopened.load();
  const [entry]=reopened.entries();
  expect(entry.status).toBe('cancelled');
  expect(entry.items).toHaveLength(65);
  expect(entry.items.every(item=>item.state==='not_sent')).toBe(true);
  expect(server.sandbox.connectionCount).toBe(0);
});

test.each(['missing','invalid'])('T56 a temporarily %s configuration retains the pending receipt until delivery',async reason=>{
  const [old,neighbour]=registry.all;
  const trace=new Trace(old.journal,old.traceTarget(),'AI','upload_files',()=>{},{requestId:randomUUID()});
  const file='/shop/owned.txt';
  await trace.plan([{path:file}]);
  await trace.mark(file,'sending');
  let resume;
  const reply=old.track(new Promise(resolve=>{resume=resolve;}).then(async()=>{
    await trace.mark(file,'confirmed');
    await trace.finish('completed');
  }));
  try{
    if(reason==='missing')await write(two);
    else await write({...one,host:''},two);
    await registry.reload(workspace);
    expect(old.retired).toBe(true);
    expect(registry.all.map(p=>p.connectionId)).toEqual([neighbour.connectionId]);
    await write(one,two);
    await registry.reload(workspace);
  }finally{resume();await reply;}
  const [current,other]=registry.all;
  expect(current).not.toBe(old);
  expect(current.connectionId).toBe(old.connectionId);
  expect(other).toBe(neighbour);
  expect(current.connected).toBe(false);
  expect(current.journal.entries()[0]).toMatchObject({status:'completed',items:[{state:'confirmed'}]});
  await current.journal.review(trace.entry.operationId);
  const disk=new Journal(store.root,current.connectionId);
  await disk.load();
  expect(disk.entries()[0]).toEqual(current.journal.entries()[0]);
  expect(server.sandbox.connectionCount).toBe(0);
});

test.each(['changed','invalid','reordered'])('T57 concurrent reload of a %s sibling keeps the accepted operation live',async kind=>{
  const [a,b]=registry.all;
  await b.changePolicy({...b.policy,connectionMode:'manual',aiAccess:'manual'});
  await b.explicit('files');
  await b.grant();
  const session=b.sessionId,guard=b.guard(),binding=b.config;
  const update=kind==='invalid'?{...one,protocol:'invalid'}:{...one,remotePath:'/revised'};
  if(kind==='reordered')await write(two,update);
  else await write(update,two);
  await duringReload(async reading=>{
    expect(()=>a.guard()()).toThrow();
    expect(a.canAutomate()).toBe(false);
    expect(guard).not.toThrow();
    await reading;
    expect(()=>binding.assertCurrent(path.join(workspace,'office','candidate.txt'))).not.toThrow();
    expect(b.canAutomate()).toBe(true);
    expect(b.state()).toBe('granted');
  });
  expect(a.retired).toBe(true);
  expect(guard).not.toThrow();
  expect(b.sessionId).toBe(session);
  expect(registry.all.includes(b)).toBe(true);
  expect(server.sandbox.connectionCount).toBe(1);
});

test.each(['syntax','duplicate','nested','partial','overlap','large'])('T57 concurrent reload blocks uncertain ownership at %s',async kind=>{
  const [a,b]=registry.all;
  const guard=b.guard();
  if(kind==='syntax')await fs.writeFile(projectFile,'[{');
  if(kind==='partial')await fs.writeFile(projectFile,Buffer.from([0xf0,0x9f]));
  if(kind==='large')await fs.writeFile(projectFile,' '.repeat(256*1024)+JSON.stringify([one,two]));
  if(kind==='duplicate')await write(one,two,{...two,remotePath:'/other'});
  if(kind==='nested')await write({...one,context:'office/shared'},two);
  if(kind==='overlap')await write({...one,remotePath:'/new'},two);
  await duringReload(async reading=>{
    await reading;
    if(kind==='overlap') {
      expect(guard).not.toThrow();
      await write(one,{...two,remotePath:'/changed-office'});
      void registry.reload(workspace);
      await write({...one,remotePath:'/new'},two);
      void registry.reload(workspace);
    }
    expect(guard).toThrow();
    expect(b.canAutomate()).toBe(false);
    if(kind!=='duplicate')expect(a.canAutomate()).toBe(false);
  });
  if(kind==='large')expect(guard).not.toThrow();
  expect(server.sandbox.connectionCount).toBe(0);
});

test('T57 concurrent reload rechecks the final document before any new binding can run',async()=>{
  const [,b]=registry.all;
  const save=store.save.bind(store),duringCommit=[];
  jest.spyOn(store,'save').mockImplementation(async()=>{
    const added=registry.all.find(p=>p.saved.label==='New site');
    duringCommit.push({old:b.canAutomate(),added:added?.canAutomate()});
    return save();
  });
  await write({...one,remotePath:'/proposed'},two);
  await duringReload(async reading=>{
    await reading;
    expect(b.canAutomate()).toBe(true);
    // A second external edit lands between the event and the normal read.
    // No second notification has arrived. An invalid child now owns this path.
    await write({...one,context:'office/nested',protocol:'invalid'},two,
      {...two,name:'New site',context:'new',remotePath:'/new'});
  });
  expect(duringCommit).toEqual([{old:false,added:false}]);
  expect(b.canAutomate()).toBe(true);
  expect(()=>b.config.assertCurrent(path.join(workspace,'office','nested','closed.txt'))).toThrow();
  expect(server.sandbox.connectionCount).toBe(0);
});

test('T57 an incomplete preview cannot authorize a transfer, even if the full read succeeds',async()=>{
  const [,b]=registry.all;
  await write({...one,remotePath:'/new'},two);
  const read=jest.spyOn(require('fs-extra'),'readSync').mockReturnValueOnce(0);
  await duringReload(async reading=>{
    await reading;
    expect(read).toHaveBeenCalledTimes(1);
    expect(b.canAutomate()).toBe(false);
  });
  expect(b.canAutomate()).toBe(true);
  expect(server.sandbox.connectionCount).toBe(0);
});

test('T57 one Local project takes only the original asynchronous read path',async()=>{
  await write(one);
  await registry.reload(workspace);
  const [a]=registry.all;
  const preview=jest.spyOn(require('../../src/modules/config'),'previewConfigEntries');
  await write({...one,remotePath:'/other'});
  await duringReload(async reading=>{
    await reading;
    expect(a.canAutomate()).toBe(false);
  });
  expect(preview).not.toHaveBeenCalled();
  expect(a.retired).toBe(true);
  expect(server.sandbox.connectionCount).toBe(0);
});

test.each(['save','watcher'])('T57 concurrent reload allows the independent %s event exactly once before completion',async event=>{
  const host=require('../../src/host');
  const monitor=require('../../src/modules/fileActivityMonitor').default;
  const watcher=jest.requireActual('../../src/modules/fileWatcher');
  const service={...two,uploadOnSave:true,useTempFile:false,conflictCheck:false,
    watcher:{files:'**/*.txt',autoUpload:true,autoDelete:false,autoRename:false}};
  await write(one,service);
  await registry.reload(workspace);
  const [a,b]=registry.all;
  const local=(site,name)=>ui.Uri.file(path.join(site.service.baseDir,name+'.txt'));
  const jobs=jest.spyOn(b,'run');
  const changed=jest.spyOn(a,'run');
  const skip=()=>({dispose(){}});
  let save;
  Object.assign(host,{getWorkspaceFolders:()=>[{uri:ui.Uri.file(workspace)}],
    onDidOpenTextDocument:skip,onWillSaveTextDocument:skip,onWillRenameFiles:skip,onDidRenameFiles:skip,
    onDidSaveTextDocument:fn=>{save=fn;return skip();}});
  const sites=[a,b];
  for(const p of sites) {
    await server.sandbox.mkdir(p.config.remotePath);
    await fs.writeFile(local(p,'first').fsPath,p.saved.label);
    await fs.writeFile(local(p,'blocked').fsPath,'later');
    watcher.default.create(p.service.baseDir,service.watcher,undefined,p.service);
  }
  monitor.init();
  const send=async(p,name)=>{
    const uri=local(p,name);
    if(event==='save')save({uri});
    else {
      ui.watchers.find(item=>item.pattern.parent===p.service.baseDir).changed(uri);
      await watcher._flushWatcherQueues();
    }
  };
  try {
    await write({...one,remotePath:'/new-shop'},service);
    await duringReload(async reading=>{
      await reading;
      await send(a,'first');
      await send(b,'first');
      for(let i=0;i<200 && !jobs.mock.results.length;i++)await delay(5);
      expect(jobs).toHaveBeenCalledTimes(1);
      await jobs.mock.results[0].value;
      expect(changed).not.toHaveBeenCalled();
      expect((await server.sandbox.read('/office/first.txt')).toString()).toBe('Office');
      await b.disconnect();
      await send(b,'blocked');
    });
    expect(registry.all[1]===b).toBe(true);
    expect(b.blocked).toBe(true);
    expect(jobs).toHaveBeenCalledTimes(1);
    expect(server.sandbox.operations.filter(op=>op.operation==='STOR').map(op=>op.target)).toEqual(['/office/first.txt']);
    expect(server.sandbox.connectionCount).toBe(1);
  } finally {
    monitor.destory();
    for(const p of sites)watcher.default.dispose(p.service.baseDir);
  }
});

test('T57 changing one ignore file never disconnects the other site or its grant',async()=>{
  const [a,b]=registry.all;
  await b.changePolicy({...b.policy,connectionMode:'manual',aiAccess:'manual'});
  await b.explicit('files');
  await b.grant();
  const original=b.sessionId;
  expect(a.config.ignore(path.join(workspace,'shop','old.bin'))).toBe(true);
  await fs.writeFile(ignore,'revised.bin');
  ui.watchers.find(item=>item.pattern.pattern==='catalog.ignore').changed();
  expect(a.retired).toBe(true);
  expect(b.state()).toBe('granted');
  await registry.folders.get(localPathKey(workspace)).queue.flush();
  expect(registry.all[1]===b).toBe(true);
  expect(b.state()).toBe('granted');
  expect(b.sessionId).toBe(original);
  expect(b.filesConnected).toBe(true);
  expect(server.sandbox.connectionCount).toBe(1);
  expect(registry.all[0].config.ignore(path.join(workspace,'shop','revised.bin'))).toBe(true);
  expect(registry.all[0].config.ignore(path.join(workspace,'shop','old.bin'))).toBe(false);
});

test('T42 T45 a display-name edit preserves a block, including across restart',async()=>{
  const [p]=registry.all;
  await p.changePolicy({...p.policy,connectionMode:'manual',aiAccess:'disabled'});
  await p.disconnect();
  await write({...one,name:'Renamed catalog'},two);
  await registry.reload(workspace);
  const confirm=()=>{
    const [changed]=registry.all;
    expect(changed.connectionId).toBe(p.connectionId);
    expect(changed.saved.label).toBe('Renamed catalog');
    expect(changed.policy.aiAccess).toBe('disabled');
    expect(changed.manual&&changed.blocked).toBe(true);
    expect(changed.canAutomate()).toBe(false);
  };
  confirm();
  const context=registry.context;
  await registry.dispose();
  registry=new Projects(context);
  await registry.add({uri:ui.Uri.file(workspace),name:'Isolated'});
  confirm();
  expect(server.sandbox.connectionCount).toBe(0);
});

test.each([[false,'off','Off'],[true,'on','Enabled'],['confirm','confirm','Enabled']])(
  'T02 T59 automatic events include downloadOnOpen=%s even with no other automation',async(value,label,status)=>{
    const config={...one,uploadOnSave:false,watcher:{files:'**/*'},downloadOnOpen:value};
    await write(config,two);
    await registry.reload(workspace);
    const [project]=registry.all;
    const summary=automationSummary(project);
    expect(summary.events).toContain('Download on open '+label);
    expect(summary.status).toBe(status);
    await project.disconnect();
    expect(automationSummary(project).status).toBe('Paused');
    expect(server.sandbox.connectionCount).toBe(0);
  });

test('T43 T59 explicit decisions, visible delete and rename, last named profile removed',async()=>{
  const [a,b]=registry.all;
  const summary=automationSummary(a);
  expect(summary.files).toContain('Watcher on');
  expect(summary.events).toContain('upload off');
  expect(summary.events).toContain('delete on');
  expect(summary.events).toContain('Auto rename on');
  expect(summary.status).toBe('Enabled');
  await a.disconnect();
  expect(automationSummary(a).status).toBe('Paused');
  const controls=Object.create(ProjectControls.prototype);
  controls.projects=registry;
  controls.documents={activeProject:()=>b};
  ui.window.showQuickPick.mockResolvedValueOnce(undefined);
  expect(await controls.select()).toBeUndefined();
  expect(ui.window.showQuickPick.mock.calls[0][0]).toHaveLength(2);
  a.saved.profile='Removed';
  await store.save();
  await write({...one,uploadOnSave:false},two);
  await registry.reload(workspace);
  const [missing]=registry.all;
  expect(missing.missingProfile).toBe(true);
  ui.window.showQuickPick.mockImplementationOnce(async rows=>rows.find(r=>r.profile===null));
  await setProfile(missing);
  expect(missing.profile).toBeNull();
  expect(missing.missingProfile).toBe(false);
  expect(server.sandbox.connectionCount).toBe(0);
});

test.each(['corrupt','absent','unreadable'])('T45 %s known Remote state pauses legacy Local and recovers only from the verified original',async fault=>{
  const [a]=registry.all;
  const saved=a.saved;
  saved.fileMode='remote';
  saved.remote={name:'Closed service',host:'127.0.0.1',port:server.port,username:'test',remotePath:'/fixture',
    backup:{enabled:true,versions:2,location:'local',folder:'copies',onDelete:true}};
  saved.label='Closed service';
  await store.save();
  const context=registry.context;
  const stateFile=path.join(store.root,'bindings',store.bucket+'.state');
  const restart=async()=>{
    await registry.dispose();
    registry=new Projects(context);
    await registry.add({uri:ui.Uri.file(workspace),name:'Isolated'});
  };
  await restart();
  const original=registry.all.find(p=>p.connectionId===saved.id);
  expect(original.isRemote).toBe(true);
  expect(original.state()).toBe('blocked');
  await original.confirmTarget();
  await original.changePolicy({...original.policy,aiAccess:'disabled'});
  await registry.dispose();
  const bytes=await fs.readFile(stateFile);
  const read=fs.readFile;
  let spy;
  if(fault==='corrupt')await fs.writeFile(stateFile,bytes.subarray(0,40));
  if(fault==='absent')await fs.unlink(stateFile);
  if(fault==='unreadable')spy=jest.spyOn(fs,'readFile').mockImplementation(async(file,...rest)=>{
    if(file===stateFile)throw Object.assign(new Error('Test read denied'),{code:'EACCES'});
    return read(file,...rest);
  });
  try {
    await restart();
    expect(registry.all).toHaveLength(0);
    expect(registry.stores[0].failed).toBe(true);
    await expect(registry.stores[0].save()).rejects.toMatchObject({code:'state_invalid'});
    expect(server.sandbox.connectionCount).toBe(0);
  } finally {spy?.mockRestore();}
  await fs.writeFile(stateFile,bytes);
  await restart();
  const restored=registry.all.find(p=>p.connectionId===saved.id);
  expect(restored.isRemote).toBe(true);
  expect(restored.manual).toBe(true);
  expect(restored.state()).toBe('disabled');
  expect(server.sandbox.connectionCount).toBe(0);
});

test('T43 controlled legacy history honors both input orders without granting the denied site',async()=>{
  const [a,b]=registry.all;
  a.policy.legacyFileGrant={targetId:a.targetId,bucket:store.bucket,version:'0.10.0'};
  b.policy.aiAccess='disabled';
  const scoped=jest.fn(async(_root,batch)=>{
    for(const row of batch.files)row.status='ready';
  });
  const host=new McpHost(registry,{files:scoped});
  const owner=new AbortController();
  const exchange={owner:randomUUID(),signal:owner.signal,channel:'builtin',check(){}};
  try {
    for(const paths of [['shop/file.txt','office/file.txt'],['office/file.txt','shop/file.txt']]){
      const {data}=await host.invoke(exchange,'delete_files',{workspace:store.bucket,paths,dryRun:true,timeoutSeconds:2});
      expect(data.files.map(r=>r.status)).toEqual(paths.map(n=>n.startsWith('shop/')?'ready':'blocked'));
      expect(scoped.mock.calls.at(-1)[1].files).toHaveLength(1);
    }
    expect(server.sandbox.connectionCount).toBe(0);
  } finally {owner.abort();host.dispose();}
});

test('T43 legacy batch on two real FTP destinations preserves order and sends only the permitted part',async()=>{
  ui.workspace.getWorkspaceFolder=()=>({uri:ui.Uri.file(workspace)});
  await write({...one,conflictCheck:false,backup:{enabled:false}},two);
  await registry.reload(workspace);
  const [a,b]=registry.all;
  a.policy.legacyFileGrant={targetId:a.targetId,bucket:store.bucket,version:'0.10.0'};
  b.policy.aiAccess='disabled';
  const host=new McpHost(registry),owner=new AbortController();
  const exchange={owner:randomUUID(),signal:owner.signal,channel:'builtin',check(){}};
  const box=server.sandbox;
  try {
    for(const reversed of [false,true]){
      const suffix=reversed?'second':'first';
      const allowed='shop/'+suffix+'.txt',denied='office/'+suffix+'.txt';
      const paths=reversed?[denied,allowed]:[allowed,denied];
      for(const file of paths)await box.seed('/'+file,'preserve '+file);
      box.clearOperations();
      const {data}=await host.invoke(exchange,'delete_files',{workspace:store.bucket,paths,timeoutSeconds:10});
      expect(data.files.map(item=>item.path)).toEqual(paths);
      expect(data.files.map(item=>item.status)).toEqual(paths.map(file=>file===allowed?'deleted':'blocked'));
      expect(data.deleted).toBe(1);
      expect(data.failed).toBe(1);
      expect(box.operations.filter(o=>o.operation==='DELE').map(o=>o.target)).toEqual(['/'+allowed]);
      expect(await box.exists('/'+allowed)).toBe(false);
      expect(String(await box.read('/'+denied))).toBe('preserve '+denied);
      expect(b.filesConnected).toBe(false);
      expect(b.journal.entries()).toHaveLength(0);
    }
  }finally{owner.abort();host.dispose();}
});

test('T45 complete loss of the private directory and marker does not recreate Manual or grant AI',async()=>{
  const [old]=registry.all;
  await old.changePolicy({...old.policy,connectionMode:'manual',aiAccess:'onConnect'});
  await old.disconnect();
  const context={...registry.context,globalStorageUri:ui.Uri.file(path.join(dir,'empty-user-data')),
    globalState:{get:()=>undefined,update:async()=>{}}};
  await registry.dispose();
  registry=new Projects(context);
  await registry.add({uri:ui.Uri.file(workspace),name:'New data directory'});
  const [fresh]=registry.all;
  expect(fresh.connectionId).not.toBe(old.connectionId);
  expect(fresh.manual).toBe(false);
  expect(fresh.state()).toBe('policyRequired');
  expect(fresh.canAutomate()).toBe(true);
  expect(server.sandbox.connectionCount).toBe(0);
  await server.sandbox.mkdir('/shop');
  await fresh.run(fresh.config,'test manual file access','/shop',async()=>{
    const remote=await fresh.service.getRemoteFileSystem(fresh.config);
    expect(await remote.list('/shop')).toEqual([]);
  });
  expect(server.sandbox.connectionCount).toBe(1);
  expect(fresh.state()).toBe('policyRequired');
});
