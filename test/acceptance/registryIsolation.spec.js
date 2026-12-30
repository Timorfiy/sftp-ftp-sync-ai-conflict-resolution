'use strict';
// A real sftp.json and ignore files in a disposable workspace. The editor
// supplies the file notifications, the extension owns all network activity.
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const ftp=require('../fixtures/ftpServer');
jest.mock('vscode',()=>{
  const watchers=[];
  class Uri {static file(fsPath){return Object.assign(new Uri(),{fsPath,scheme:'file'});}}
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
jest.mock('../../src/host',()=>({getUserSetting:()=>({get:(_key,def)=>def}),setContextValue:()=>{}}));
jest.mock('../../src/modules/fileWatcher',()=>({__esModule:true,default:{dispose(){},create(){}}}));
const ui=require('vscode');
const {getConfigPath}=require('../../src/modules/config');
const {Projects}=require('../../src/access/registry');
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
  try { await registry?.dispose(); }
  finally {
    await server?.close();
    await fs.rm(dir,{recursive:true,force:true});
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
