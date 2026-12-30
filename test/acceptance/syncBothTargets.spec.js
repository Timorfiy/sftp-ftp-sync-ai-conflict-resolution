'use strict';
// Exercise the real Local filesystem, handler, conflict pause and scheduler.
// Only the synthetic remote and the human's conflict decision are controlled.
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { Readable } = require('node:stream');
const workspaceState = {isTrusted:true, textDocuments:[], getConfiguration:()=>({get:(k,d)=>k==='enabled'?true:d})};
jest.doMock('vscode',()=>({
  workspace:workspaceState,
  CancellationTokenSource:class { cancel(){} dispose(){} },
  EventEmitter:class { fire(){} event(){} },
  window:{showWarningMessage:async(_title,_details,choice)=>choice,createOutputChannel:()=>({appendLine(){}}),
    createStatusBarItem:()=>({show(){},hide(){}})},
  StatusBarAlignment:{Left:1},TreeItemCollapsibleState:{None:0},
  commands:{executeCommand:()=>Promise.resolve()},
  Uri:class Uri {static file(fsPath){return Object.assign(new Uri(),{fsPath,scheme:'file'});}},
}));
jest.doMock('../../src/logger',()=>({__esModule:true,default:{info(){},debug(){},warn(){},trace(){},error(){}}}));
jest.doMock('../../src/host',()=>({getOpenTextDocuments:()=>workspaceState.textDocuments,getUserSetting:()=>({get:(k,d)=>d})}));
jest.doMock('../../src/helper',()=>({...require('../../src/helper/paths'),...require('../../src/helper/retry'),reportError(){}}));
jest.doMock('../../src/modules/config',()=>({validateConfig:()=>null}));
jest.doMock('../../src/modules/fileWatcher',()=>({__esModule:true,default:{dispose(){},create(){}}}));
jest.doMock('../../src/app',()=>({__esModule:true,default:{state:{profile:null},fsCache:new Map()}}));
jest.doMock('../../src/fileHandlers/shared',()=>({refreshRemoteExplorer(){}}));
jest.doMock('../../src/modules/remoteBackups',()=>({remoteBackupsProvider:{refresh(){}}}));
jest.doMock('../../src/modules/hooks',()=>({runHook:async()=>{}}));
const decide=jest.fn();
jest.doMock('../../src/fileHandlers/transfer/conflictBridge',()=>({
  captureConflict: async(_root,_id,ctx)=>({record:{id:'fixture',revision:1,
    local:{sha256:digest(await fs.readFile(ctx.srcFsPath))},remote:{sha256:digest('older upstream')}}}),
  waitForConflictDecision:decide,markConflictUploading:async()=>({id:'fixture'}),
  markConflictUploaded:async()=>{},markConflictFailed:async()=>{},
}));

const {FolderStore,newConnection,localIdentity}=require('../../src/access/state');
const {Project}=require('../../src/access/project');
const {createFileService,disposeFileService}=require('../../src/modules/serviceManager');
const {FileType}=require('../../src/core/fs');
const {localPathKey}=require('../../src/helper/localPaths');
const {digest}=require('../../src/access/storage');
const {reservePaths}=require('../../src/access/locks');
const {currentActivity,activityStore}=require('../../src/modules/activity');
const {sync2Remote}=require('../../src/fileHandlers/transfer');

async function scenario({existing=true,review=true,nested=false,outbound=true,duringReview,duringDownload}={}){
  const temp=await fs.realpath(os.tmpdir());
  const root=await fs.mkdtemp(path.join(temp,'both-sync-'));
  const workspace=path.join(root,'site');
  const pull=path.join(workspace,nested?'incoming/pull.txt':'pull.txt'),push=path.join(workspace,'push.txt');
  const serverFile=nested?'/site/incoming/pull.txt':'/site/pull.txt';
  const remoteBytes=new Map([[serverFile,'upstream'],['/site/push.txt','older upstream']]);
  if(!outbound)remoteBytes.delete('/site/push.txt');
  let reads=0;
  const remote={
    pathResolver:path.posix,
    lstat:async n=>n==='/site'||n==='/site/incoming'
      ? {type:FileType.Directory,mtime:100000,mode:0o700}
      : {type:FileType.File,mode:0o644,mtime:20000000,atime:20000000,size:remoteBytes.get(n).length},
    list:async dir=>Promise.all([...new Set([...remoteBytes.keys()].filter(n=>n.startsWith(dir+'/'))
      .map(n=>dir+'/'+n.slice(dir.length+1).split('/')[0]))].map(async fspath=>({
        ...await remote.lstat(fspath),fspath,name:path.posix.basename(fspath)}))),
    ensureAccurateMtime:async item=>item,
    get:async file=>{
      if(file===serverFile){reads++;await duringDownload?.(pull);}
      return Readable.from([Buffer.from(remoteBytes.get(file))]);
    },
    open:async file=>({path:file}),put:async(input,name)=>{
      const bytes=[];for await(const chunk of input)bytes.push(chunk);
      remoteBytes.set(name,Buffer.concat(bytes).toString());
    },
    close:async()=>{},futimes:async()=>{}
  };
  let service;
  try {
    await fs.mkdir(workspace);
    if(outbound)await fs.writeFile(push,'new upload');
    if(existing){await fs.writeFile(pull,'old local');await fs.utimes(pull,10000,10000);}
    const store=new FolderStore(path.join(root,'storage'),workspace,{get(){},update(){}});
    const host={changed(){},legacyCredential:()=>false,canUse:()=>true,secrets:{get:async()=>undefined}};
    const cfg={name:'test',context:'.',host:'parent.invalid',protocol:'ftp',port:21,username:'test',
      remotePath:'/site',conflictCheck:review,backup:{enabled:false}};
    const saved=newConnection('test',localIdentity(cfg));
    store.state.connections.push(saved);
    service=createFileService(cfg,workspace,s=>new Project(s,store,saved,host,false));
    service.getRemoteFileSystem=async()=>remote;
    const config=service.getConfig();
    const context={config,fileService:service,connectionLabel:'test',
      target:{localFsPath:service.baseDir,remoteFsPath:config.remotePath}};
    const get=jest.spyOn(service.getLocalFileSystem(),'get');
    decide.mockReset().mockImplementation(async()=>{
      // No exclusive path claim may be held while the user is deciding.
      const close=reservePaths(config,[serverFile]);
      try{await duringReview?.({pull,push});}finally{close();}
      return 'overwrite';
    });
    let outcome='completed';
    try{await sync2Remote(context,{bothDiretions:true});}catch(error){outcome=error.code||error.message;}
    expect(decide).toHaveBeenCalledTimes(review&&outbound?1:0);
    expect((await fs.readdir(workspace,{recursive:true})).filter(n=>n.endsWith('.tmp'))).toEqual([]);
    const value=await fs.readFile(pull,'utf8').catch(error=>{if(error.code!=='ENOENT')throw error;});
    return {pull:value,push:remoteBytes.get('/site/push.txt'),outcome,reads,
      baselineReads:get.mock.calls.filter(([name])=>localPathKey(name)===localPathKey(pull)).length};
  }finally{
    workspaceState.textDocuments=[];
    jest.restoreAllMocks();
    if(service)disposeFileService(service);
    activityStore.reset();
    if(path.dirname(root)!==temp||!path.basename(root).startsWith('both-sync-'))throw Error('Unexpected temporary folder');
    await fs.rm(root,{recursive:true,force:true});
  }
}

describe('T44: Sync Both Directions protects its Local download destination',()=>{
  test.each([true,false])('a stable plan transfers in both directions, existing=%s',async existing=>{
    expect(await scenario({existing})).toMatchObject({
      pull:'upstream',push:'new upload',outcome:'completed',baselineReads:existing?2:0
    });
  });

  test('a saved edit while a different upload awaits approval survives',async()=>{
    const result=await scenario({duringReview:async({pull})=>fs.writeFile(pull,'saved during review')});
    expect(result).toMatchObject({pull:'saved during review',outcome:expect.not.stringMatching('completed')});
  });

  test('a newly created destination is not overwritten',async()=>{
    const result=await scenario({existing:false,duringReview:async({pull})=>fs.writeFile(pull,'created during review',{flag:'wx'})});
    expect(result).toMatchObject({pull:'created during review',outcome:expect.not.stringMatching('completed')});
  });

  test('a timestamp-preserving same-sized edit is detected even on a coarse filesystem',async()=>{
    const result=await scenario({duringReview:async({pull})=>{
      const readStat=fs.lstat.bind(fs);
      const original=await readStat(pull);
      await fs.writeFile(pull,'new local');
      await fs.utimes(pull,10000,10000);
      // Some Windows filesystems also report the same ctime on fast writes.
      // Keep real bytes and streams. Only constrain the observed metadata.
      jest.spyOn(fs,'lstat').mockImplementation((name,...args)=>localPathKey(name)===localPathKey(pull)?
        Promise.resolve(original):readStat(name,...args));
    }});
    expect(result).toMatchObject({pull:'new local',outcome:expect.not.stringMatching('completed'),baselineReads:2});
  });

  test('a newly appeared destination inside a remote-only folder is protected too',async()=>{
    const result=await scenario({existing:false,nested:true,duringReview:({pull})=>
      fs.writeFile(pull,'new nested file',{flag:'wx'})});
    expect(result).toMatchObject({pull:'new nested file',outcome:expect.not.stringMatching('completed')});
  });

  test('a file appearing between the last check and commit wins the atomic create',async()=>{
    let injected=false;
    const result=await scenario({existing:false,duringReview:async({pull})=>{
      const link=fs.link.bind(fs);
      jest.spyOn(fs,'link').mockImplementation(async(from,to)=>{
        if(localPathKey(to)===localPathKey(pull)){
          injected=true;
          await fs.writeFile(to,'concurrent winner',{flag:'wx'});
        }
        return link(from,to);
      });
    }});
    expect(injected).toBe(true);
    expect(result).toMatchObject({pull:'concurrent winner',outcome:expect.not.stringMatching('completed')});
  });

  test('a filesystem without a safe create operation gets no overwrite fallback',async()=>{
    const result=await scenario({existing:false,duringReview:async()=>{
      jest.spyOn(fs,'link').mockRejectedValueOnce(Object.assign(new Error('Unsupported'),{code:'ENOTSUP'}));
    }});
    expect(result.pull).toBeUndefined();
    expect(result.outcome).not.toBe('completed');
  });

  test('deleting the original Local file during review does not recreate it',async()=>{
    const result=await scenario({duringReview:async({pull})=>fs.unlink(pull)});
    expect(result.pull).toBeUndefined();
    expect(result.outcome).not.toBe('completed');
  });

  test('the reverse download is blocked by a dirty editor without saving it',async()=>{
    const save=jest.fn();
    const result=await scenario({duringReview:async({pull})=>{
      workspaceState.textDocuments=[{fileName:pull,uri:{scheme:'file',fsPath:pull},isDirty:true,save}];
    }});
    expect(save).not.toHaveBeenCalled();
    expect(result).toMatchObject({pull:'old local',outcome:expect.not.stringMatching('completed')});
  });

  test.each(['saved','deleted','dirty'])('the final commit rechecks %s input after streaming starts',async change=>{
    const result=await scenario({duringDownload:async pull=>{
      if(change==='saved')await fs.writeFile(pull,'newer user edit');
      else if(change==='deleted')await fs.unlink(pull);
      else workspaceState.textDocuments=[{fileName:pull,uri:{scheme:'file',fsPath:pull},isDirty:true}];
    }});
    expect(result.reads).toBe(1);
    expect(result.outcome).not.toBe('completed');
    expect(result.pull).toBe(change==='saved'?'newer user edit':change==='dirty'?'old local':undefined);
  });

  test('an upload source changed during review still fails closed',async()=>{
    expect((await scenario({duringReview:async({push})=>fs.writeFile(push,'new edit')})).push).toBe('older upstream');
  });

  test('cancelling the whole group during review dispatches neither side',async()=>{
    const result=await scenario({duringReview:async()=>activityStore.cancel(currentActivity().group.id)});
    expect(result).toMatchObject({pull:'old local',push:'older upstream'});
  });

  test('no extra Local content read when there is no conflict review',async()=>{
    expect(await scenario({review:false})).toMatchObject({pull:'upstream',outcome:'completed',baselineReads:0});
    expect(await scenario({outbound:false})).toMatchObject({pull:'upstream',outcome:'completed',baselineReads:0});
  });
});
