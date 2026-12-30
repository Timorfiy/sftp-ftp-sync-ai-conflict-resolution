'use strict';
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
jest.mock('vscode',()=>({
  workspace:{isTrusted:true,textDocuments:[],getConfiguration:()=>({get:()=>true})},
  CancellationTokenSource:class {cancel(){} dispose(){}},
  EventEmitter:class {fire(){} event(){}},
  window:{createOutputChannel:()=>({appendLine(){}}),createStatusBarItem:()=>({show(){},hide(){}})},
  StatusBarAlignment:{Left:1},TreeItemCollapsibleState:{None:0},
  commands:{executeCommand:()=>Promise.resolve()},Uri:{file:fsPath=>({fsPath,scheme:'file'})},
}));
jest.mock('../../src/logger',()=>({__esModule:true,default:{info(){},debug(){},warn(){},trace(){},error(){}}}));
jest.mock('../../src/host',()=>({getOpenTextDocuments:()=>[],getUserSetting:()=>({get:(_key,fallback)=>fallback})}));
jest.mock('../../src/helper',()=>require('../../src/helper/paths'));
jest.mock('../../src/modules/fileWatcher',()=>({__esModule:true,default:{dispose(){},create(){}}}));
jest.mock('../../src/app',()=>({__esModule:true,default:{state:{profile:null},fsCache:new Map()}}));
const {FolderStore,newConnection,localIdentity}=require('../../src/access/state');
const {Project}=require('../../src/access/project');
const {createFileService,getFileService,disposeFileService,setInvalidContexts}=require('../../src/modules/serviceManager');
const {sync,transfer,TransferDirection}=require('../../src/fileHandlers/transfer/transfer');
const localFs=require('../../src/core/localFs').default;
const ftp=require('../fixtures/ftpServer');

test.each(['manual','invalid'])('T43 recursive operations never cross a nested %s Local context',async mode=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'local-bounds-'));
  const server=await ftp(),box=server.sandbox,services=[];
  const workspace=path.join(root,'site'),childPath=path.join(workspace,'child','nested.txt');
  try {
    await fs.mkdir(path.dirname(childPath),{recursive:true});
    await fs.writeFile(childPath,'local child bytes');
    await fs.writeFile(path.join(workspace,'outer.txt'),'only on parent');
    await box.mkdir('/outer');
    const store=new FolderStore(path.join(root,'storage'),workspace,{get(){},update:async()=>{}});
    const owner={changed(){},legacyCredential:()=>false,canUse:()=>true,secrets:{get:async()=>undefined}};
    const add=(name,context)=>{
      const options={host:'127.0.0.1',name,context,protocol:'ftp',port:server.port,
        username:box.credentials.username,password:box.credentials.password,remotePath:'/'+name,
        uploadOnSave:false,watcher:{files:false}};
      const saved=newConnection(name,localIdentity(options));
      store.state.connections.push(saved);
      const service=createFileService(options,workspace,s=>new Project(s,store,saved,owner,false));
      services.push(service);
      return service;
    };
    const parent=add('outer','.');
    const config=parent.getConfig();
    const child=mode==='manual'?add('inner','child'):undefined;
    if(child)child.access.policy.connectionMode='manual';
    else setInvalidContexts(workspace,['child']);
    expect(getFileService({fsPath:childPath,scheme:'file'})===child).toBe(true);
    expect(()=>config.assertCurrent(childPath)).toThrow(expect.objectContaining({code:'protected_path'}));
    const remote=await parent.access.explicit('files');
    const act=async (down,handler)=>{
      const options=down?{targetFs:localFs,targetFsPath:parent.baseDir,srcFs:remote,srcFsPath:'/outer',
        transferDirection:TransferDirection.REMOTE_TO_LOCAL}:{srcFs:localFs,srcFsPath:parent.baseDir,
        targetFs:remote,targetFsPath:'/outer',transferDirection:TransferDirection.LOCAL_TO_REMOTE};
      const jobs=[];
      // No user exclusions. Force must not override this boundary.
      const transferOption={serviceConfig:config,ignore:null,localBasePath:parent.baseDir,delete:true,perserveTargetMode:false};
      await parent.access.run(config,down?'download':'upload','/outer',async()=>{
        await handler({...options,transferOption},task=>jobs.push(task));
        for(const task of jobs)await task.run();
      });
      return jobs;
    };
    expect(await act(false,transfer)).toHaveLength(1);
    expect((await box.read('/outer/outer.txt')).toString()).toBe('only on parent');
    expect(await box.exists('/outer/child')).toBe(false);
    await act(true,sync);
    expect((await fs.readFile(childPath,'utf8'))).toBe('local child bytes');
    await box.seed('/outer/child/other.txt','server child bytes');
    await act(true,transfer);
    expect(await fs.readdir(path.dirname(childPath))).toEqual(['nested.txt']);
    await act(false,sync);
    expect((await box.read('/outer/child/other.txt')).toString()).toBe('server child bytes');
    expect(box.operations.filter(row=>row.target?.includes('/child'))).toHaveLength(0);
    expect(box.connectionCount).toBe(1);
  } finally {
    setInvalidContexts(workspace,[]);
    for(const service of services.reverse())disposeFileService(service);
    await server.close();
    await fs.rm(root,{recursive:true,force:true});
  }
},20000);
