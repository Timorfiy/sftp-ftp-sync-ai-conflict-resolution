'use strict';
// A single host with private workspace roots, real file handlers and
// independent SDK processes. Only editor input, registration and events are
// supplied by this fixture. Each test owns a unique site on the SSH lab.
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {Readable}=require('node:stream');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
jest.mock('vscode',()=>{
  const base=require('../fixtures/liveConflict').editor();
  const ui=require('./remoteTransfers.fixture').makeUi();
  class EventEmitter {
    listeners=new Set();
    event=fn=>{this.listeners.add(fn);return {dispose:()=>this.listeners.delete(fn)};};
    fire(data){for (const fn of this.listeners)fn(data);}
    dispose(){this.listeners.clear();}
  }
  ui.services=[];
  ui.lookup=uri=>ui.services.find(service=>uri.fsPath===service.workspace||
    uri.fsPath.startsWith(service.workspace+require('node:path').sep));
  ui.watches=new Map();
  ui.RelativePattern=class {constructor(base,pattern){this.base=base;this.pattern=pattern;}};
  ui.workspace={...base.workspace,
    getWorkspaceFolder:uri=>{const target=ui.lookup(uri);if(target)return {uri:ui.Uri.file(target.workspace)};},
    createFileSystemWatcher:pattern=>{
      const handle={dispose(){}};
      const watcher={onDidCreate(fn){this.create=fn;return handle;},onDidChange(fn){this.change=fn;return handle;},
        onDidDelete(fn){this.delete=fn;return handle;},
        dispose(){ui.watches.delete(pattern.base);}};
      ui.watches.set(pattern.base,watcher);
      return watcher;
    }};
  ui.commands={executeCommand:async()=>{}};
  ui.languages={createDiagnosticCollection:()=>({set(){},delete(){},dispose(){}})};
  ui.ViewColumn={Active:-1};
  ui.EventEmitter=EventEmitter;
  ui.StatusBarAlignment=base.StatusBarAlignment;
  ui.Uri.parse=text=>{
    const url=new URL(text);
    return Object.assign(new ui.Uri(''),{scheme:url.protocol.slice(0,-1),
      authority:url.host,query:decodeURIComponent(url.search.slice(1))});
  };
  ui.Uri.from=fields=>Object.assign(new ui.Uri(''),fields);
  ui.window={...base.window,...ui.window,
    showQuickPick:async(rows,opts)=>{
      if(rows.some(item=>Object.hasOwn(item,'profile')))return rows.find(item=>item.profile===ui.pick);
      if(rows.some(item=>item.value==='stay')) {
        ui.dialog={rows,opts};
        const choice=await ui.chooseSwitch();
        return rows.find(item=>item.value===choice);
      }
      return ui.otherPick?.(rows,opts);
    },
    showWarningMessage:async(message,options,...buttons)=>{
      ui.warnings.push(message);
      return ui.decide?.(message,options,buttons);
    },
    createTerminal:opts=>({...opts,show(){opts.pty.open({columns:80,rows:24});},dispose(){opts.pty.close();}}),
    createQuickPick:()=>{
      const hide=new EventEmitter(),accept=new EventEmitter();
      return {items:[],selectedItems:[],show(){},hide(){hide.fire();},dispose(){hide.dispose();accept.dispose();},
        onDidAccept:accept.event,onDidHide:hide.event};
    },
    createWebviewPanel:()=>{
      const messages=new EventEmitter(),closed=new EventEmitter();
      const page={active:true,webview:{html:'',onDidReceiveMessage:messages.event},onDidDispose:closed.event,
        dispose(){if(this.active){this.active=false;closed.fire();closed.dispose();messages.dispose();}},
        choose(decision) {
          const token=/token:'([0-9a-f]{32})'/.exec(this.webview.html)?.[1];
          if (!token)throw new Error('Review panel did not finish loading.');
          messages.fire({decision,token});
        }};
      ui.panels.push(page);return page;
    },
  };
  return ui;
});
jest.mock('../../src/core/remote-client/hostKeyStore',()=>({
  checkHostKey:async(host,port,fp)=>require('./managedSshLab').loadLab().auth.verifyHostKey(fp,host,port),
}));
jest.mock('../../src/modules/serviceManager',()=>({
  getAllFileService:()=>require('vscode').services,getFileService:uri=>require('vscode').lookup(uri),
  setInvalidContexts(){},
}));
jest.mock('../../src/commands/abstract/createCommand',()=>({checkCommand:item=>item,checkFileCommand:item=>item}));
jest.mock('../../src/fileHandlers/shared',()=>({
  refreshRemoteExplorer(){},refreshRemoteParent(){},purgeRemoteExplorerCache(){},
}));
jest.mock('../../src/host',()=>({
  getOpenTextDocuments:()=>require('vscode').workspace.textDocuments,
  getWorkspaceFolders:()=>require('vscode').services.map(service=>({uri:require('vscode').Uri.file(service.workspace)})),
  setContextValue:async()=>{},
  onDidOpenTextDocument:()=>({dispose(){}}),onWillSaveTextDocument:()=>({dispose(){}}),
  onDidRenameFiles:()=>({dispose(){}}),onWillRenameFiles:()=>({dispose(){}}),
  onDidSaveTextDocument:fn=>{const ui=require('vscode');ui.saved=fn;return {dispose(){delete ui.saved;}};},
  getUserSetting:()=>({get:()=>false,update:async()=>{}}),showInformationMessage(){},showWarningMessage(){},
}));
jest.mock('../../src/logger',()=>({__esModule:true,default:{
  info(){},debug(){},warn(){},trace(){},error(error){require('vscode').errors.push(error?.code||'unknown');},
}}));
jest.mock('../../src/app',()=>({__esModule:true,default:{state:{},fsCache:new Map(),sftpBarItem:{
  showMsg(){},reset(){},startSpinner(){},stopSpinner(){},updateStatus(){},
}}}));
const ui=require('vscode');
const {textReply}=require('../fixtures/mcpText');
const {connectedFixture}=require('./remoteTransfers.fixture');
const {loadLab}=require('./managedSshLab');
const {MCP_CONFIG_ENV}=require('../../src/mcp/conflictContract');
const {McpHost}=require('../../src/mcp/host');
const {listen}=require('../../src/mcp/ipc');
const {RemoteMcp}=require('../../src/mcp/remote');
const {Project}=require('../../src/access/project');
const {fileActions,FolderStore,newConnection}=require('../../src/access/state');
const FileService=require('../../src/core/fileService').default;
const {setProfile}=require('../../src/commands/commandSetProfile');
const {initializeConflictBridge,disposeConflictBridge}=require('../../src/fileHandlers/transfer/conflictBridge');
const {initRemoteBaselineStore}=require('../../src/fileHandlers/transfer/remoteBaseline');
const {activityStore}=require('../../src/modules/activity');
const {default:watcher,_flushWatcherQueues}=require('../../src/modules/fileWatcher');
const {initBackupCatalog}=require('../../src/core/backup');

function gate() {
  let entered,release;
  const waiting=new Promise(resolve=>{entered=resolve;});
  const response=new Promise(resolve=>{release=resolve;});
  return {waiting,release,pause:async()=>{entered();return response;}};
}

async function until(test,label='fixture state') {
  for(let n=0;n<600;n++) {if(await test())return;await delay(10);}
  throw new Error('Timed out waiting for '+label+'.');
}

async function setup() {
  ui.services=[];ui.panels=[];ui.errors=[];ui.warnings=[];ui.dialog=undefined;ui.decide=undefined;ui.otherPick=undefined;
  const fx=await connectedFixture(ui);
  fx.docs.list=()=>[];
  const state=new Map(),lab=loadLab(),all=[],stores=[],clients=[],blocks=[],targets=[],events=[];
  const memento={get:(key,fallback)=>state.get(key)||fallback,update:async(key,value)=>state.set(key,value)};
  initBackupCatalog(fx.storage);
  initRemoteBaselineStore(memento);
  activityStore.reset();
  const host=new McpHost({all,stores},{remote:new RemoteMcp(fx.docs)});
  let ipc;
  const root=fx.publicDir;
  const dir=kind=>root+'/'+kind;
  const add=async(label,kind='DEV',{remote=false,conflict=false,ask=false,backups=false,save=false,endpoint='full'}={})=>{
    const folder=path.join(fx.source,label);
    await fs.mkdir(folder);
    const store=new FolderStore(fx.storage,folder,memento);
    const settings={...lab.ssh(endpoint),protocol:'sftp',name:label,remotePath:dir(kind),
      profiles:{DEV:{remotePath:dir(kind)},PROD:{remotePath:dir('PROD')}},defaultProfile:'DEV',
      conflictCheck:conflict,uploadOnSave:save,useTempFile:false,openSsh:true,concurrency:1,
      backup:{enabled:backups,versions:2,location:'local',folder:'copies',onDelete:true},
      watcher:{files:'**/*',autoUpload:true,autoDelete:false,autoRename:false}};
    const service=new FileService(folder,folder,settings);
    const saved=newConnection(label,remote?undefined:'a'.repeat(64),'DEV');
    store.state.connections.push(saved);
    const p=new Project(service,store,saved,{
      changed(){},canUse:()=>true,legacyCredential:()=>false,secrets:{get:async()=>undefined},
    },false);
    all.push(p);stores.push(store);ui.services.push(service);
    for(const policy of p.policies.values())Object.assign(policy,{privateDirectory:fx.privateDir,
      aiAccess:'onConnect',askChanges:ask,files:[{path:'.',actions:[...fileActions]}]});
    service.setWatcherService(watcher);
    const site=dir(kind),writes=[];
    const text=async(file,body)=>{
      const local=path.join(folder,file);
      await fs.mkdir(path.dirname(local),{recursive:true});
      await fs.writeFile(local,body);
      return ui.Uri.file(local);
    };
    const connect=async()=>{
      await p.explicit('files');
      await p.sshClient.ensureSftp(p.guard());
      const ch=p.sshClient.sftp,invoke=ch.invoke;
      ch.invoke=function(name,method,args) {
        if(name==='open' && args[1]!=='r' || ['rename','ext_openssh_rename','unlink','mkdir'].includes(name)) {
          writes.push({name,path:args[0],generation:p.generation});
        }
        return invoke.call(this,name,method,args);
      };
      return {workspace:store.bucket,connectionId:p.connectionId,sessionId:p.sessionId};
    };
    const target={p,service,site,connect,text,writes,
      uri:file=>ui.Uri.file(path.join(folder,file)),
      access:()=>({workspace:store.bucket,connectionId:p.connectionId,sessionId:p.sessionId}),
      async event(file) {
        const listener=ui.watches.get(folder);
        if(!listener)throw new Error('The Local watcher was not registered.');
        listener.change(this.uri(file));
        await _flushWatcherQueues();
      },
    };
    if(endpoint==='noSftp'){
      await p.explicit('ssh');
      target.initial=target.access();
    }else target.initial=await connect();
    targets.push(target);
    return target;
  };
  const dispose=async()=>{
    for(const block of blocks)block.release();
    for(const panel of ui.panels)panel.dispose();
    for(const p of all)p.dispose();
    await Promise.allSettled(clients.map(client=>client.close()));
    ipc?.close();host.dispose();
    await disposeConflictBridge();
    for(const p of all) {p.service.dispose();await p.journal.flush();await p.folder.flush();}
    await fx.dispose();
  };
  const client=async()=>{
    const sdk=new Client({name:'generation-matrix',version:'1'});
    clients.push(sdk);
    const transport=new StdioClientTransport({command:process.execPath,
      args:[process.env.SFTP_TEST_SERVER||path.resolve(__dirname,'../../dist/mcp-server.js')],
      env:{[MCP_CONFIG_ENV]:JSON.stringify(ipc.builtin),HOME:fx.root,USERPROFILE:fx.root,SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},stderr:'pipe'});
    await sdk.connect(transport);
    const call=async (tool,context,args={})=>{
      const answer=await sdk.callTool({name:tool,arguments:{...context,...args}});
      const data=answer.structuredContent;
      const text=textReply(answer.content);
      expect(text.ok).toBe(data.ok);
      expect(text.operationId).toBe(data.operationId);
      expect(answer.isError===true).toBe(data.ok===false&&data.terminal!==false);
      events.push({client:clients.indexOf(sdk),tool,ok:data.ok,error:data.error?.code,
        terminal:data.terminal,status:data.status,uploaded:data.uploaded,openReviews:ui.panels.filter(p=>p.active).length});
      return data;
    };
    const change=(tool,ctx,args={})=>call(tool,ctx,{requestId:randomUUID(),...args});
    return {call,change,upload:(ctx,paths,options={})=>change('upload_files',ctx,{paths,...options}),
      close:()=>sdk.close()};
  };
  const barrier=()=>{const block=gate();blocks.push(block);return block;};
  const hold=(p,condition)=>{
    const block=barrier(),save=p.journal.save.bind(p.journal);
    let used=false;
    p.journal.save=async entry=>{
      await save(entry);
      if(!used && condition(entry)){used=true;await block.pause();}
    };
    return block;
  };
  const change=(p,action,profile='PROD',resources)=>{
    ui.pick=profile;
    ui.dialog=undefined;
    ui.chooseSwitch=async()=>{
      const result=typeof action==='function'?await action():action;
      events.push({from:p.profile,to:profile,selected:result||'dismiss',summary:ui.dialog.opts.placeHolder});
      return result;
    };
    return setProfile(p,undefined,resources);
  };
  const seed=(target,file,bytes)=>fx.sftp.put(Readable.from([Buffer.from(bytes)]),target.site+'/'+file,{flags:'wx'});
  const data=(file,kind='DEV')=>fx.sftp.readFile(dir(kind)+'/'+file);
  const names=async(kind='DEV')=>(await fx.sftp.list(dir(kind))).map(item=>item.name).sort();
  const initialize=async()=>{
    await initializeConflictBridge(all.map(p=>p.service.workspace),'1.0.0',{globalStorageRoot:fx.storage,notifications:false});
  };
  try {
    for(const route of ['DEV','PROD','SECOND'])await fx.sftp.mkdir(dir(route));
    ipc=await listen(host.invoke);
    return {fx,ui,lab,all,host,dir,add,client,dispose,barrier,hold,change,seed,data,names,initialize,targets,events};
  } catch(error) {await dispose();throw error;}
}

async function run(work) {
  const f=await setup();
  try {
    await work(f);
    if(process.env.SFTP_GENERATION_REPORT) {
      const projects=f.targets.map(({p,writes})=>({
        label:p.saved.label,profile:p.profile,filesConnected:p.filesConnected,terminals:p.terminals.size,
        dispatches:writes.map(row=>({method:row.name,generation:row.generation,
          zone:['DEV','PROD','SECOND'].find(k=>row.path.startsWith(f.dir(k)+'/'))||'private'})),
        activity:p.journal.entries().map(row=>({profile:row.profile,action:row.action,status:row.status,
          states:row.items.map(step=>step.state)})),
      }));
      const data={test:expect.getState().currentTestName,events:f.events,projects};
      await fs.appendFile(process.env.SFTP_GENERATION_REPORT,JSON.stringify(data)+'\n',{mode:0o600});
    }
  } finally {await f.dispose();}
}

module.exports={run,until};
