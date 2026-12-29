'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

function makeUi() {
  class CancellationTokenSource {
    constructor() {
      const callbacks = new Set();
      this.token={isCancellationRequested:false, onCancellationRequested:fn=>{
        callbacks.add(fn);return {dispose:()=>callbacks.delete(fn)};
      }};
      this.cancel=()=>{this.token.isCancellationRequested=true;for(const fn of callbacks)fn();};
      this.dispose=()=>callbacks.clear();
    }
  }
  class Uri {
    constructor(name){this.fsPath=name;this.scheme='file';this.query='';this.fragment='';this.authority='';}
    static file(file){return new Uri(file);}
  }
  const ui={
    Uri, CancellationTokenSource, ProgressLocation:{Notification:15},
    workspace:{textDocuments:[],isTrusted:true,getConfiguration:()=>({get:()=>true})},
    window:{
      async withProgress(_options,execute) {
        const source = new CancellationTokenSource();
        ui.cancel = source.cancel;
        try {return await execute({report:value=>ui.onProgress?.(value)},source.token);}
        finally {source.dispose();}
      },
      showQuickPick:async rows=>{
        const choice=ui.decisions.shift();
        if (typeof choice==='function')return choice(rows);
        if (!choice) throw new Error('Missing fixture decision.');
        const item=rows.find(row=>row.label===choice);
        if (!item) throw new Error('Unexpected options for a reviewed transfer.');
        return item;
      },
      showOpenDialog:async()=>ui.selection,
      showSaveDialog:async()=>ui.destination,
      showWarningMessage:async message=>{ui.failures.push(message);},
      showInformationMessage:async message=>{ui.success.push(message);},
    },
    reset(){
      ui.workspace.textDocuments=[];
      ui.selection=undefined;ui.destination=undefined;ui.onProgress=undefined;
      ui.success=[];ui.failures=[];ui.decisions=[];
    },
  };
  ui.reset();
  return ui;
}

async function makeFixture(ui,lab,sftp) {
  const {Journal}=require('../../src/access/trace');
  const {inScope}=require('../../src/access/scope');
  const {digest}=require('../../src/access/storage');
  const {RemoteTransfers}=require('../../src/remote/transfers');
  ui.reset();
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'manual-'));
  const storage=path.join(root,'private');
  const source=path.join(root,'source');
  const target=path.join(root,'target');
  await Promise.all([storage,source,target].map(dir=>fs.mkdir(dir,{mode:0o700})));
  const id=randomUUID();
  const publicDir=(lab?.cwd || '/site')+'/'+id;
  const privateDir='/home/lab/bench/private/'+id;
  const targetId=digest(id);
  const control=new AbortController();
  const journal=new Journal(storage,id);
  const config={
    host:'127.0.0.1',username:'lab',port:lab?.ssh().port||22,protocol:'sftp',
    remotePath:publicDir,privateStageDirectory:privateDir,privateBackupConfirmed:true,
    targetId,remoteMode:true,assertCurrent:()=>{},remoteTimeOffsetInHours:0,
    backup:{enabled:true,location:'local',folder:'copies',versions:2,onDelete:true},
  };
  const changed=[],blocked=new Set();
  const docs={
    assertClean(_p,file){if(blocked.has(file))throw Object.assign(new Error(),{code:'dirty_remote_buffer'});},
    changed:async(_p,file)=>{changed.push(file);},
  };
  const project={
    isRemote:true,filesConnected:true,label:'Manual · DEV',targetId,generation:1,connectionId:id,config,
    signal:control.signal,serviceSignal:()=>control.signal,sessionId:randomUUID(),
    policy:{directOverwrite:false,privateDirectory:privateDir,privateBackupConfirmed:true},
    saved:{encoding:'utf-8',encodings:{}},profile:'DEV',environment:'DEV',
    service:{baseDir:root,workspace:root,isConnectionFile:file=>file===path.join(source,'special')},
    folder:{root:storage},journal,
    openFiles:async()=>sftp,register:()=>()=>{},
    traceTarget:()=>({connectionId:id,targetId,profile:'DEV',environment:'DEV'}),
    guard(){
      const generation=this.generation;
      return ()=>{if(control.signal.aborted||generation!==this.generation)
        throw Object.assign(new Error('Revoked.'),{code:'session_revoked'});};
    },
    run(_config,_action,_file,fn){
      return inScope({service:this.service,ai:false,signal:control.signal,check:this.guard()},fn);
    },
  };
  const transfers=new RemoteTransfers(docs);
  return {
    project,config,ui,root,storage,source,target,publicDir,privateDir,docs,changed,blocked,transfers,journal,
    async write(name,bytes) {
      const file=path.join(source,name); await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,bytes);
      return ui.Uri.file(file);
    },
    async dispose(){
      control.abort();await journal.flush();
      await fs.rm(root,{recursive:true,force:true});ui.reset();
    },
  };
}
async function connectedFixture(ui) {
  const {loadLab}=require('./managedSshLab');
  const {SFTPFileSystem}=require('../../src/core/fs');
  const upath=require('../../src/core/upath').default;
  const {initBackupCatalog}=require('../../src/core/backup');
  const lab=loadLab(),settings={...lab.ssh(),protocol:'sftp',limitOpenFilesOnRemote:127,debug:()=>{}};
  const sftp=new SFTPFileSystem(upath,{clientOption:settings});
  const fixture=await makeFixture(ui,lab,sftp);
  const {config,root,storage,publicDir,privateDir,dispose}=fixture;
  const created=[];
  fixture.dispose=async()=>{
    try {
      for (const dir of created) {
        if (!dir.endsWith('/'+fixture.project.connectionId)) throw new Error('Invalid synthetic root.');
        await sftp.rmdir(dir,true);
      }
    } finally {sftp.end();await dispose();}
  };
  try {
    await sftp.connect(settings,lab.auth);
    for (const dir of [publicDir,privateDir]) {
      await sftp.mkdir(dir);
      created.push(dir);
      await sftp.chmod(dir,dir===privateDir?0o700:0o750);
    }
    initBackupCatalog(storage);
    const backupContext={config,remoteFs:sftp,localBasePath:root,remoteMode:true};
    return {...fixture,sftp,backupContext};
  } catch(error) {await fixture.dispose();throw error;}
}
module.exports={makeUi,makeFixture,connectedFixture};
