'use strict';
// A separate UUID site and private directory per case. The production SDK,
// stdio/IPC, commands, file handlers, Project and SSH implementation run here.
// Only editor input, notifications and workspace/service registration are fakes.
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
jest.mock('vscode',()=>{
  const base=require('../fixtures/liveConflict').editor();
  const ui=require('./remoteTransfers.fixture').makeUi();
  ui.workspace={...base.workspace,getWorkspaceFolder:()=>({uri:{fsPath:ui.service.workspace}})};
  ui.commands={executeCommand:async()=>{}};
  ui.EventEmitter=base.EventEmitter;
  ui.StatusBarAlignment=base.StatusBarAlignment;
  ui.Uri.parse=text=>{
    const url=new URL(text);
    return Object.assign(new ui.Uri(''),{scheme:url.protocol.slice(0,-1),
      authority:url.host,query:decodeURIComponent(url.search.slice(1))});
  };
  ui.Uri.from=fields=>Object.assign(new ui.Uri(''),fields);
  ui.window={...base.window,...ui.window,showWarningMessage:async(message,options,...buttons)=>{
    ui.prompts.push({message,detail:options?.detail||'',buttons});
    if (ui.decide)return ui.decide(message,options,buttons);
    return buttons.find(item=>['Delete','Delete File','Restore'].includes(item));
  }};
  return ui;
});
jest.mock('../../src/core/remote-client/hostKeyStore',()=>({
  checkHostKey:async(host,port,fp)=>require('./managedSshLab').loadLab().auth.verifyHostKey(fp,host,port),
}));
jest.mock('../../src/modules/serviceManager',()=>({
  getAllFileService:()=>[require('vscode').service],getFileService:()=>require('vscode').service,
}));
jest.mock('../../src/commands/abstract/createCommand',()=>({checkCommand:item=>item,checkFileCommand:item=>item}));
jest.mock('../../src/fileHandlers/shared',()=>({
  refreshRemoteExplorer(){},refreshRemoteParent(){},purgeRemoteExplorerCache(){},
}));
jest.mock('../../src/host',()=>({
  getOpenTextDocuments:()=>[],getUserSetting:()=>({get:()=>false}),
  showInformationMessage(){},showWarningMessage(){},
}));
jest.mock('../../src/logger',()=>({__esModule:true,default:{info(){},debug(){},warn(){},error(){},trace(){}}}));
const ui=require('vscode');
const {connectedFixture}=require('./remoteTransfers.fixture');
const {loadLab}=require('./managedSshLab');
const {serve}=require('../fixtures/mcpHost');
const {MCP_CONFIG_ENV}=require('../../src/mcp/conflictContract');
const {runMcpFiles}=require('../../src/mcp/fileRunner');
const {RemoteMcp}=require('../../src/mcp/remote');
const {digest}=require('../../src/access/storage');
const {fileActions}=require('../../src/access/state');
const {remoteFiles}=require('../../src/remote/files');
const FileService=require('../../src/core/fileService').default;
const localFs=require('../../src/core/localFs').default;
const {FileType}=require('../../src/core/fs');
const {default:TransferTask,TransferDirection}=require('../../src/core/transferTask');
const {initRemoteBaselineStore,recordRemoteBaseline}=require('../../src/fileHandlers/transfer/remoteBaseline');
const {handleCtxFromUri}=require('../../src/fileHandlers/createFileHandler');
const {backupPrivateRoot,initBackupCatalog}=require('../../src/core/backupCatalog');
const {listManagedBackups}=require('../../src/core/backup');
const {remoteBackupsProvider}=require('../../src/modules/remoteBackups');
const restoreCommand=require('../../src/commands/commandRemoteBackupsRestore');
const deleteCommand=require('../../src/commands/fileCommandDeleteRemote').default;
const A=Buffer.from('first candidate'),B=Buffer.from('second version'),C=Buffer.from('current version');
const binary=Buffer.from([0xff,0,1,13,10,0x88,0,0x80,1]);

async function matrix({mode='Remote',location='local',versions=2,onDelete=true,stage=true,enabled=true}) {
  ui.prompts=[];ui.decide=undefined;
  const fx=await connectedFixture(ui);
  const remote=mode==='Remote';
  const site=fx.publicDir,archive=fx.privateDir+'/archive',privateStage=fx.privateDir+'/stage';
  const local=file=>path.join(fx.source,file);
  const absolute=file=>site+'/'+file;
  let bridge,p,sdk,session;
  const dispose=async()=>{
    ui.decide=undefined;
    remoteBackupsProvider.clearSelectedFile();
    jest.restoreAllMocks();
    try {await sdk?.close();} finally {
      try {await bridge?.dispose();} finally {await fx.dispose();}
    }
  };
  try {
    for(const dir of [archive,privateStage]) {await fx.sftp.mkdir(dir);await fx.sftp.chmod(dir,0o700);}
    const settings={...loadLab().ssh(),protocol:'sftp',remotePath:site,openSsh:true,useTempFile:stage,
      profiles:{DEV:{remotePath:site},PROD:{remotePath:site}},defaultProfile:'DEV',
      conflictCheck:false,backup:{enabled,location,folder:location==='local'?'copies':archive,versions,onDelete}};
    const service=ui.service=new FileService(fx.source,fx.source,settings);
    fx.docs.list=()=>[];
    restoreCommand.bindRemoteBackupDocuments(fx.docs);
    const memento=new Map();
    initRemoteBaselineStore({get:(key,fallback)=>memento.get(key)||fallback,update:async(key,value)=>memento.set(key,value)});
    bridge=await serve({service,storage:fx.storage,profile:'DEV',remote,legacy:false,
      handlers:{remote:new RemoteMcp(fx.docs),files:runMcpFiles}});
    p=bridge.project;
    const catalog=backupPrivateRoot();
    const base={workspace:bridge.bucket,connectionId:p.connectionId};
    const policy=()=>{
      Object.assign(p.policy,{privateDirectory:stage?privateStage:undefined,privateBackupFolder:archive,
        privateBackupConfirmed:true,aiAccess:'onConnect',askChanges:false,files:[{path:'.',actions:[...fileActions]}]});
    };
    policy();
    const invoke=async (tool,args)=>{
      if(!sdk) {
        const transport=new StdioClientTransport({command:process.execPath,
          args:[process.env.SFTP_TEST_SERVER||path.resolve(__dirname,'../../dist/mcp-server.js')],
          env:{[MCP_CONFIG_ENV]:JSON.stringify(bridge.ipc.builtin),HOME:fx.root,USERPROFILE:fx.root,
            SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},stderr:'pipe'});
        sdk=new Client({name:'backup-matrix',version:'1'});
        await sdk.connect(transport);
      }
      const data=await sdk.callTool({name:tool,arguments:{...base,...args}});
      expect(data.isError===true).toBe(data.structuredContent.ok===false&&data.structuredContent.terminal!==false);
      return data.structuredContent;
    };
    const call=(tool,args)=>invoke(tool,{sessionId:session,...args});
    const mutation=(tool,args)=>call(tool,{requestId:randomUUID(),...args});
    const operations=[];
    const connect=async()=>{
      await p.explicit('files');
      await p.sshClient.ensureSftp(p.guard());
      session=p.sessionId;
      const ch=p.sshClient.sftp;
      const old=ch.invoke;
      ch.invoke=function(name,method,args) {
        if(['open','unlink','rename','ext_openssh_rename','rmdir'].includes(name)) {
          operations.push({name,path:args[0],value:args[1]});
        }
        return old.call(this,name,method,args);
      };
      expect(p.state()).toBe('granted');
    };
    await connect();
    const cycle=async profile=>{
      const prior=p.sshClient;
      if(profile) {await p.switchProfile(profile,false);policy();}
      else await p.disconnect();
      expect(p.filesConnected).toBe(false);
      initBackupCatalog(catalog);
      await connect();
      expect(p.sshClient===prior).toBe(false);
    };
    const run=(file,fn)=>p.run(p.config,'fixture',absolute(file),fn);
    const current=()=>run('probe',()=>service.getRemoteFileSystem(p.config));
    const context=()=>({config:p.config,remoteFs:fx.sftp,localBasePath:fx.source,remoteMode:remote});
    const versionsFor=file=>listManagedBackups(context(),absolute(file));
    const put=async(file,bytes,options={})=>run(file,async()=>{
      const config=p.config;
      if(remote) {
        const api=remoteFiles(p);
        const before=await api.stat(file,true);
        const plan=before?{mode:'replace',expectedRevision:before.revision}:{mode:'create',createParents:true};
        return api.write(file,bytes,{...plan,...options});
      }
      const target=absolute(file),source=local(file);
      await fx.write(file,bytes);
      const server=await service.getRemoteFileSystem(config);
      const prior=await server.lstat(target).catch(e=>{if(e.code!==2)throw e;});
      const task=new TransferTask({fsPath:source,fileSystem:localFs},{fsPath:target,fileSystem:server},{
        fileType:FileType.File,transferDirection:TransferDirection.LOCAL_TO_REMOTE,transferOption:{
          serviceConfig:config,remotePath:site,localBasePath:fx.source,perserveTargetMode:true,atime:0,mtime:0,
          backup:config.backup,useTempFile:config.useTempFile,openSsh:config.openSsh,
          expectedRemoteSha256:prior?digest(await server.readFile(target)):undefined,
          onTransferSuccess:async sha256=>recordRemoteBaseline(config,target,{...(await server.lstat(target)),sha256}),
          ...options,
        }});
      await task.run();
      return {warnings:task.getWarnings()};
    });
    const manual=async file=>{
      if(remote) {
        const {removeRemoteFile}=require('../../src/remote/fileActions');
        return removeRemoteFile(p,fx.docs,file);
      }
      const uri=ui.Uri.file(local(file));
      const ctx=handleCtxFromUri(uri);
      const selected=await deleteCommand.getFileTarget(uri);
      expect(selected===uri).toBe(true);
      await deleteCommand.handleFile(ctx);
    };
    const revision=async file=>{
      const answer=await call('remote_stat',{path:file,hash:true});
      expect(answer.ok).toBe(true);
      return answer.result.revision;
    };
    const mcp=async(file,dryRun=false)=>{
      const args={paths:[file],dryRun};
      if(remote)args.expectedRevisions={[file]:await revision(file)};
      const data=await mutation('delete_files',args);
      return {ok:data.ok,status:data.status,item:(data.result?.files||data.files)?.[0],code:data.error?.code};
    };
    const items=async(file,deleted=false)=>{
      remoteBackupsProvider.clearSelectedFile();
      if(deleted) {
        ui.decisions.push(rows=>rows.find(item=>item.label===absolute(file)));
        await remoteBackupsProvider.showDeleted();
      } else remoteBackupsProvider.setSelectedFile(service.id,absolute(file));
      return remoteBackupsProvider.getChildren();
    };
    const bytes=file=>fx.sftp.readFile(absolute(file));
    const restore=item=>restoreCommand.default.handleCommand(item);
    const copyBytes=copy=>location==='local'?fs.readFile(copy.backupPath):fx.sftp.readFile(copy.backupPath);
    const unlinkCount=file=>operations.filter(op=>op.name==='unlink' && op.path===absolute(file)).length;
    return {p,ui,fx,service,settings,catalog,site,archive,privateStage,remote,local,absolute,context,versionsFor,
      operations,dispose,connect,cycle,run,current,put,manual,mcp,items,bytes,restore,copyBytes,unlinkCount,call,mutation,revision};
  } catch(error) {await dispose();throw error;}
}

async function using(options,work) {
  const instance=await matrix(options);
  try {return await work(instance);}
  finally {await instance.dispose();}
}

module.exports={using,A,B,C,binary};
