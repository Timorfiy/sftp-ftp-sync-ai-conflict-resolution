'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const {stage,editor,write,cellSetup,lab,sleep,waitFor,sha256,start,waitText}=require('./stage-run');
const {ObservedEditor}=require('./cursorqa/sockets');
const {setRemote,setting,escape}=require('./installed-remote');
const {policy,sshPolicy,map,connect,keyFor}=require('./installed-mcp');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {desktopNative:native}=require('./owned');
const id=process.argv[4], mode=process.argv[5];
const desktop=process.env.SFTP_CURSOR_QA_DESKTOP;
if(editor!=='cursor'||!/^[a-zA-Z0-9._-]{1,60}$/.test(stage)||stage.includes('..')||
 !/^[a-f0-9-]{36}$/.test(id)||desktop!=='SftpEditorTest_'+id.replace(/-/g,''))throw Error('Run using the isolated launcher.');
const session='cursor-ui-'+stage+'-'+id;
const output=path.join(__dirname,'evidence',session+'.json');
const saved={stage,session,mode,started:new Date().toISOString(),checks:[]};
async function note(value){saved.checks.push(value);await write(output,saved);}
const profile=path.join(__dirname,'profiles',session);
const cell=new ObservedEditor(editor,profile,{external:true,settings:{
 'chat.disableAIFeatures':true,'window.autoDetectColorScheme':false,'workbench.startupEditor':'none',
 'editor.accessibilitySupport':'on','files.autoSave':'off','window.zoomLevel':0,
}});
const local='Local Studio · Long customer catalog and fulfillment project · Каталог тестовой среды разработчика';
const remote='Remote Studio · Editorial storefront and catalog services · Публикация и управление файлами';
cell.native=async function(...args) {
 try{return await native.apply(this,args);}catch(e){
   if(/^Owned UI: [a-z_0-9]+$/.test(e.message))saved.helper=e.message.split(': ')[1];
   if(args[0]!=='close')await write(output,saved);
   throw e;
 }
};
async function shot(name){
 await sleep(580);
 const result=await cell.native('screenshot',name);
 if(!result.captured)throw Error('capture');
 const bytes=await fs.readFile(path.join(cell.root,result.file));
 (saved.screenshots??=[]).push({...result,sha256:sha256(bytes),bytes:bytes.length});
 await write(output,saved);
}
const key=async name=>{await cell.native('key',name);await sleep(330);};
const counters=()=>cell.probe({op:'connectionCounters'});
const state=({fileMode,environment,state,transports,aiAccess,connectionMode,sessionId,sshCommands})=>
 ({fileMode,environment,state,transports,aiAccess,connectionMode,hasSession:!!sessionId,sshCommands});
async function theme(name,kind,preferred){
 const choices=(await cell.probe({op:'activityThemes'})).filter(t=>t.uiTheme===name);
 const item=choices.find(t=>t.name===preferred)||choices.find(t=>t.name.includes('Default'))||choices[0];
 assert(item);
 await cell.probe({op:'activitySettings',theme:item.name});
 await waitFor(async()=>await cell.probe({op:'activityThemeKind'})===kind,'theme kind');
 (saved.themes??=[]).push({name:item.name,kind});
 await sleep(450);
}
async function tree(name){
 const nodes=await cell.native();
 const rows=nodes.filter(n=>n.type==='ControlType.TreeItem'&&/Local Stud|Remote Stud|Studio [0-9]/.test(n.name));
 (saved.tree??={})[name]=rows.map(({name,w,h,x})=>({name,w,h,x}));
 await shot(name);
 return rows[0]?.w;
}
async function card(id,name){
 const action=await start(cell,'projectAccess',id);
 await waitText(cell,'Manage AI Permissions');
 const focus=async()=>{const nodes=await cell.native();return nodes.filter(n=>n.type==='ControlType.ListItem'&&
     (n.focused||/\bfocused\b/.test(n.className))).map(n=>n.name.split(',')[0]);};
 const before=await focus();
 await key('down');
 const down=await focus();
 await shot(name);
 await key('up');
 const up=await focus();
 await escape(cell);await cell.done(action);
 (saved.keyboard??={})[name]={before,down,up,escapeClosed:true};
 await note('card '+name);
 assert(before.length===1&&down.length===1&&up.length===1&&before[0]===up[0]&&before[0]!==down[0]);
}
async function fit(){
 await cell.native('narrow');await sleep(600);
 const commands=await cell.probe({op:'uiCommands'});
 saved.sizing={commands};
 if(commands.includes('workbench.action.focusSideBar')&&commands.includes('workbench.action.decreaseViewSize')){
    await cell.command('workbench.action.focusSideBar');
    for(let i=0;i<5;i++){
      const pane=(await cell.native()).find(n=>n.type==='ControlType.TreeItem'&&n.name.includes('Local Stud'));
      (saved.sizing.widths??=[]).push(pane?.w);
      if(pane&&pane.w<232)break;
      await cell.command('workbench.action.decreaseViewSize');
    }
 }
}
async function policyPrompt(ext,base){
 const burst=await Promise.all(Array.from({length:5},()=>ext.run('ssh_exec',{
   ...base,requestId:randomUUID(),command:"printf '%s' 'cursor-synthetic-marker'"})));
 assert(burst.every(n=>n.error?.code==='ai_policy_required'&&!n.operationId));
 const phrase='Choose AI access to allow project tools';
 await waitFor(async()=>{
    const nodes=await cell.native();
    return nodes.some(n=>n.name.includes(phrase))&&nodes;
 },'first AI hint',12000);
 await sleep(600);
 const items=await cell.native();
 const reports=items.filter(n=>n.type==='ControlType.Text'&&n.name.includes(phrase));
 const actions=items.filter(n=>n.type==='ControlType.Button'&&n.name==='Manage AI Permissions');
 saved.notifications={attempts:burst.length,policyRequired:burst.length,hints:reports.length,
    actions:actions.length,noOperations:burst.every(n=>!n.operationId),sockets:await counters(),
    roles:items.filter(n=>n.name.includes(phrase)||n.name.includes('Manage AI Permissions'))
     .map(n=>({type:n.type,className:n.className,action:n.name.includes('Manage AI Permissions'),hint:n.name.includes(phrase)}))};
 await shot('policy-notice');
 await cell.command('notifications.clearAll');
 await note('verified first AI policy prompt');
}
async function exercise(){
 const candidate=await cellSetup(cell);
 saved.sha256=candidate.sha;
 const login=lab.ssh('full','none');
 if(login.host!=='127.0.0.1'||!/^synclab-[a-f0-9]{12}$/.test(lab.read().id))throw Error('lab');
 await fs.mkdir(path.dirname(cell.configFile));
 const localConfig={name:local,host:login.host,port:login.port,username:login.username,protocol:'sftp',
  privateKeyPath:lab.file('client'),remotePath:lab.paths('bench').root,uploadOnSave:false,downloadOnOpen:false,
  watcher:{files:false},ssh:{workingDirectory:lab.paths('bench').root}};
 const configs=[localConfig];
 for(let i=1;i<=5;i++){
    const context='studio-'+i;await fs.mkdir(path.join(cell.workspace,context));
    configs.push({...localConfig,name:'Studio '+i+' · Building and distribution service · Sandbox '+i,context});
 }
 await write(cell.configFile,configs);
 await note('installed private profiles');
 saved.audit=await cell.launch();
 saved.process={editorPid:cell.process.pid,hostPid:cell.info.pid,workerPid:process.pid,
   windowCheckedBy:'private desktop name + creator PID + process start + exact profile directories + title'};
 delete saved.helper;
 await note('isolated Cursor and extension active');
 await cell.command('workbench.view.extension.sftp');
 await sleep(900);
 const items=await cell.native();
 saved.initial={nodes:items.length,local:items.some(n=>n.name.includes('Local Stud')),sockets:await counters()};
 await tree('initial');
 await note('verified window surface');
 if(mode==='notice'){
   const ext=await cell.mcp('launcher',true);
   const w=(await ext.run('conflicts_workspaces',{})).workspaces[0];
   const home=w.connections.find(c=>c.name===local);
   await policyPrompt(ext,{workspace:w.bucket,connectionId:home.connectionId});
   saved.complete=true;
   return;
 }
 const {client:ext,base:remoteKey}=await setRemote(cell,'bench',remote);
 const list=async()=>(await ext.run('conflicts_workspaces',{})).workspaces[0];
 const workspace=await list();
 saved.connectionCount=workspace.connections.length;
 assert.equal(saved.connectionCount,configs.length+1);
 const connectionId=workspace.connections.find(c=>c.name===local).connectionId;
 const base={workspace:workspace.bucket,connectionId};
 const cap=(key=base)=>ext.run('get_capabilities',key);
 saved.startup={local:state(await cap()),remote:state(await cap(remoteKey)),sockets:await counters()};
 assert(!saved.startup.local.hasSession&&!saved.startup.remote.hasSession);
 await note('added Remote in installed editor');
 await setting(cell,connectionId,'Connection Mode','Manual');
 await setting(cell,connectionId,'Environment','DEV');
 await setting(cell,remoteKey.connectionId,'Environment','PROD');
 await note('set manual DEV and remote PROD');
 await policyPrompt(ext,base);
 await policy(cell,'On Connect','No Files',connectionId);
 await map(cell,connectionId);
 await sshPolicy(cell,'Ask Every Time',connectionId);
 const noop="printf '%s' 'cursor-synthetic-marker'";
 const blocked=await ext.run('ssh_exec',{...base,requestId:randomUUID(),command:noop});
 saved.offline={local:state(await cap()),remote:state(await cap(remoteKey)),blocked:blocked.error?.code,
   operationCreated:!!blocked.operationId,sockets:await counters()};
 assert(!blocked.operationId&&!saved.offline.local.hasSession&&!saved.offline.remote.hasSession);
 assert.equal(saved.offline.blocked,'session_required');
 assert.equal(saved.offline.sockets.connected,0);
 await note('offline and no AI session verified');
 await theme('vs-dark',2,'Default Dark Modern');
 await tree('dark-offline');
 await card(connectionId,'dark-local');
 await theme('vs',1,'Default Light Modern');
 await fit();
 const width=await tree('light-narrow');
 assert(width>=150&&width<=230);
 await card(remoteKey.connectionId,'light-remote');
 await theme('hc-black',3,'Default High Contrast');
 await tree('contrast-narrow');
 await card(connectionId,'contrast-local');
 await cell.native('normal');await sleep(600);
 await note('verified three theme kinds and keyboard');
 saved.preLoginSockets=await counters();
 assert.equal(saved.preLoginSockets.connected,0);
 await connect(cell,'full',connectionId);
 const ready=await cap();
 saved.afterLogin={local:state(ready),remote:state(await cap(remoteKey)),sockets:await counters()};
 await tree('contrast-granted');
 assert.equal(ready.sshCommands,'askEveryTime');
 assert.equal(ready.state,'granted');
 await note('user login with live Ask Every Time');
 await require('./cursorqa/approval')({ext,cell,saved,keyFor,ready,cap,remoteKey,counters,noop,shot,note,card,tree,theme});
 saved.complete=true;
}
async function main(){
 await note('started');
 await exec(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
   ['-NoProfile','-NonInteractive','-File',path.join(__dirname,'cursorqa/identity.ps1')],{cwd:__dirname,windowsHide:true,timeout:14000});
 saved.privateDesktop=true;await note('verified isolated child desktop');
 if(mode==='check'){saved.complete=true;return;}
 try {await exercise();}
 catch(e){
   if(cell.process&&cell.info&&!saved.closed)await shot('interrupted').catch(()=>{});
   throw e;
 } finally{await cell.close();saved.closed=true;}
}
main().catch(e=>{saved.issue={step:saved.checks.at(-1),code:e.code,
  reason:/^Owned UI: [a-z_0-9]+$|^Timed out: [a-zA-Z0-9 ._-]+$/.test(e.message)?e.message:'operation failed',
  line:e.stack?.match(/installed-cursor-ui-worker\.js:(\d+)/)?.[1],
  consent:e.stack?.match(/approval\.js:(\d+)/)?.[1]};process.exitCode=1;})
 .finally(async()=>{saved.finished=new Date().toISOString();await write(output,saved);});
