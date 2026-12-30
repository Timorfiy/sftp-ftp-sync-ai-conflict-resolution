'use strict';
// Run in a prepared Windows suite with node installed-terminal-paths.js rc vscode.
// Only the installed extension writes to the UUID directory under the SSH bench.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const {Installed,write,waitFor,sleep,sha256,stage,editor,cellSetup,lab,start,ui,choose,waitText,text}=require('./stage-run');
const {login,policy,sshPolicy,inputDefault,connect,keyFor}=require('./installed-mcp');
const {remoteDigest,remoteLogin,setting,input,escape}=require('./installed-remote');
const {expand}=require('./installed-manual-ui');
const surface=require('./vscodeqa/surface');
assert.equal(editor,'vscode');
const site='bench', root=lab.paths(site).root, uuid=randomUUID();
assert.equal(root,'/home/lab/bench/public');
assert.equal(lab.ssh('full','none').host,'127.0.0.1');
assert(/^synclab-[a-f0-9]{12}$/.test(lab.read().id));
const project=root+'/'+uuid,files=project+'/files',shell=project+'/shell';
const folder='Каталог с пробелами',absent='Нет такой папки';
const session='terminal-paths-'+stage+'-'+uuid;
const output=path.join(__dirname,'evidence',session+'.json');
const record={stage,session,started:new Date().toISOString(),checks:[],profiles:[],findings:[]};
const report=async step=>{record.checks.push(step);await write(output,record);console.log(step);};
const label='Atlas SSH';
const command='Open SSH in Terminal';
const editorName='SFTP terminal test '+uuid.slice(0,8);
const probe=async cell=>(await cell.probe({op:'info'})).terminals.filter(t=>t.includes(label));
const terminalCount=async(cell,count)=>waitFor(async()=>{
  const names=await probe(cell);
  return names.length===count&&names;
},'managed terminal count '+count,12000);
async function connection(cell){
 const client=await cell.mcp('launcher',true);
 const workspace=(await client.run('conflicts_workspaces',{})).workspaces;
 assert.equal(workspace.length,1);assert.equal(workspace[0].connections.length,1);
 const selected=workspace[0].connections[0];
 assert.equal(selected.name,label);
 const base={workspace:workspace[0].bucket,connectionId:selected.connectionId};
 return {client,base,id:base.connectionId,cap:()=>client.run('get_capabilities',base)};
}
async function configure(cell,mode){
 const cfg=login('full',site);
 delete cfg.password;
 cfg.privateKeyPath=lab.file('client');
 cfg.name=label;
 if(mode!=='seed'){
   cfg.remotePath=files;
   cfg.ssh.workingDirectory=mode==='different'?shell:files;
 }
 await fs.mkdir(path.dirname(cell.configFile));
 await write(cell.configFile,cfg);
 if(mode==='local'||mode==='missing')await fs.mkdir(path.join(cell.workspace,mode==='local'?folder:absent));
}
async function configureRemote(cell){
 const ssh=lab.ssh('full','none');
 const job=await start(cell,'setUpProjectAccess');
 await choose(cell,'New Remote Connection');
 await input(cell,'Connection name',label);
 await input(cell,'SSH server name',ssh.host);
 await input(cell,'TCP port',String(ssh.port));
 await input(cell,'SSH username',ssh.username);
 await choose(cell,'Password');await choose(cell,'Direct SSH');
 await input(cell,'Absolute SFTP root',files);
 await input(cell,'Absolute shell directory',files);
 await choose(cell,'Local');
 await ui(cell,'Save Connection');
 await waitText(cell,'Manage AI Permissions',12000);
 await escape(cell);await cell.done(job);
}
async function seed({cell,data}){
 const names=['files/'+folder+'/marker.txt','shell/marker.txt'];
 data.uploads=[];
 for(const suffix of names){
   const relative=uuid+'/'+suffix;
   const source=path.join(cell.workspace,relative);
   const payload=Buffer.from('Synthetic terminal folder '+uuid+'\n');
   await fs.mkdir(path.dirname(source),{recursive:true});await fs.writeFile(source,payload);
   await cell.command('sftpSyncAI.upload.file',[{file:relative}]);
   await waitFor(()=>{try{return remoteDigest(relative,site)===sha256(payload);}catch{return false;}},'private path seed',16000);
   data.uploads.push({relative,sha256:sha256(payload)});
 }
 await report('two directories created through the installed Local extension');
}
async function mapping({cell,data,view,id},approve){
 const job=await start(cell,'projectSettings',id);
 await choose(cell,'Map Shell Directory');await inputDefault(cell);await waitText(cell,'Confirm Mapping');
 const modal=await view.call(()=>document.querySelector('.monaco-dialog-box')?.innerText||'');
 const directory=data.mode==='different'?shell:files;
 data.mapping={filesShown:modal.includes(files),shellShown:modal.includes(directory),approved:approve};
 assert(data.mapping.filesShown&&data.mapping.shellShown);
 await view.shot('directory-mapping');
 await ui(cell,approve?'Confirm Mapping':'Cancel');await cell.done(job);
}
async function read(cell){
 return cell.cdp.evaluate("Array.from(document.querySelectorAll('.terminal-wrapper.active .xterm-rows,.terminal-wrapper.active .xterm-accessibility-tree,.terminal-instance.active .xterm-rows,.terminal-instance.active .xterm-accessibility-tree')).map(el=>el.innerText).join('\\n').replace(/\\u00a0/g,' ')");
}
async function interact({cell,data},multiple=false){
 const names=await terminalCount(cell,multiple?2:1);
 assert(names.every(n=>n.includes(label)&&n.includes('DEV')));
 await cell.command('workbench.action.terminal.focus');await sleep(600);
 const labelInTab=names[0];
 const send=async value=>{
   assert(typeof value==='string'&&!/[\r\n]/.test(value));
   if(!multiple)return cell.probe({op:'syntheticPty',name:labelInTab,input:value});
   // The two terminals deliberately have the same trusted title. Address the
   // just-opened editor selection instead of guessing by name.
   const live=await cell.probe({op:'info'});
   assert(live.terminals.length===2&&live.terminals.every(n=>n===labelInTab));
   return cell.command('workbench.action.terminal.sendSequence',[{text:value+'\r'}]);
 };
 const observe=async(regex,step)=>waitFor(async()=>regex.exec(await read(cell)),step,13000);
 const pwd=async(tag,directory)=>{
   await send("printf '\\nPATH-BEGIN-%s\\n' "+tag+"; pwd -P; printf 'PATH-END-%s\\n' "+tag);
   const line=await observe(new RegExp('PATH-BEGIN-'+tag+'\\s*\\n([^\\r\\n]+)\\s*\\nPATH-END-'+tag),'actual pwd '+tag);
   const actual=line[1].trim();
   assert.equal(actual,directory);
   (data.pwd??=[]).push({tag,actual,expected:directory,match:true,via:multiple?'selected PTY':'syntheticPty'});
 };
 return {send,observe,pwd};
}
async function oneSsh(cell){
 const host=cell.info.pid,port=lab.ssh('full','none').port;
 assert(Number.isSafeInteger(host)&&host>0&&Number.isInteger(port)&&port>0&&port<65536);
 assert(cell.info.isolated&&cell.process.exitCode===null);
 const check='$r=@(Get-NetTCPConnection -OwningProcess '+host+' -State Established -RemotePort '+port+
   ' -ErrorAction SilentlyContinue | Where-Object {$_.RemoteAddress -in @("127.0.0.1","::ffff:127.0.0.1")}); $r.Count';
 const result=await exec(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),[
   '-NoProfile','-NonInteractive','-Command',check],{windowsHide:true,env:cell.env,cwd:cell.root,timeout:22000});
 assert(/^\d+$/.test(result.stdout.trim()));return Number(result.stdout.trim());
}
async function access(ctx){
 const {cell,id,cap}=ctx;
 await policy(cell,'On Connect','Read and Edit',id);
 await sshPolicy(cell,'Full Access',id);
 const c=await cap();
 assert(c.state==='granted'&&c.sessionId&&c.sshCommands==='fullAccess');
 return keyFor(c);
}
async function checkUpload(ctx,key){
 const {cell,client}=ctx;
 const name='verify-'+randomUUID()+'.php';
 const content=Buffer.from('<?php echo 17;\n');
 await fs.writeFile(path.join(cell.workspace,name),content);
 const reply=await client.run('upload_files',{...key,paths:[name],requestId:randomUUID()});
 assert(reply.ok&&reply.uploaded===1);
 assert.equal(remoteDigest(uuid+'/files/'+name,site),sha256(content));
 return {path:name,uploadOperationId:reply.operationId};
}
async function folderCommand({cell,data,view},name){
 await cell.command(data.mode==='remote'?'workbench.view.extension.sftp':'workbench.view.explorer');
 await sleep(600);
 if(data.mode==='remote'&&(await view.roots()).some(r=>r.label.includes(label)&&r.expanded==='false')){
   await expand({cell},label);
 }
 const menu=await view.context(name,'folder-menu');
 assert(menu.includes(command));
 await view.selectMenu(command);
}
async function mapped(ctx){
 const {cell,data,view,cap}=ctx;
 await mapping(ctx,true);
 const key=await access(ctx);
 await folderCommand(ctx,folder);
 const first=await interact(ctx);
 await first.pwd(11,files+'/'+folder);
 await first.send("printf '\\033[36mМесто %d\\033[0m\\n' 17");
 await first.observe(/Место 17/,'UTF-8 terminal input and output');
 data.utf8=true;
 await view.shot('local-folder');
 const dimensions=async tag=>{
   await first.send("printf 'SIZE-%s ' "+tag+'; stty size');
   const m=await first.observe(new RegExp('SIZE-'+tag+'\\s+(\\d+)\\s+(\\d+)'),'PTY dimensions');
   return {rows:Number(m[1]),columns:Number(m[2])};
 };
 const before=await dimensions(12);
 await view.size(1160,810);await sleep(650);
 const after=await dimensions(13);
 data.dimensions={before,after};assert(after.columns<before.columns);
 await view.size(1850,1010);await sleep(550);
 await first.send("read -r pending && printf 'INPUT-RECEIVED-%s\\n' 14");
 await sleep(300);
 await first.send('\x03');
 await first.send("printf 'AFTER-INTERRUPT-%s\\n' 14");
 await first.observe(/AFTER-INTERRUPT-14/,'interactive Ctrl+C');
 assert(!(await read(cell)).includes('INPUT-RECEIVED-14'));
 data.interrupt=true;
 await report('folder shortcut, UTF-8, resize and interrupt confirmed');
 await view.palette(command,'terminal-palette');
 const second=await interact(ctx,true);
 await second.pwd(21,files);
 const proof=await checkUpload(ctx,key);
 const lint=await ctx.client.run('ssh_exec',{...key,requestId:randomUUID(),action:'php.lint',parameters:proof});
 assert(lint.ok&&lint.result.syntaxValid);
 const result=await ctx.client.run('ssh_exec',{...key,requestId:randomUUID(),action:'project.directory'});
 assert(result.ok&&result.result.directory===files);
 data.concurrent={terminals:(await probe(cell)).length,sshTransports:await oneSsh(cell),sftpUpload:true,
   agentDirectory:result.result.directory,lint:true};
 assert.equal(data.concurrent.sshTransports,1);
 await view.shot('two-terminals');
 await second.send('exit');await terminalCount(cell,1);
 await cell.command('workbench.action.terminal.focus');await sleep(380);
 await first.pwd(31,files+'/'+folder);
 await first.send('\x04');await terminalCount(cell,0);
 data.eof=true;data.afterClose=(await cap()).transports.ssh;
 assert.equal(data.afterClose,'connected');
 await report('two independent terminals, actual pwd, MCP and SFTP shared one transport');
}
async function different(ctx){
 const {cell,data,view,client}=ctx;
 await mapping(ctx,false);
 const key=await access(ctx),proof=await checkUpload(ctx,key);
 const lint=await client.run('ssh_exec',{...key,requestId:randomUUID(),action:'php.lint',parameters:proof});
 assert.equal(lint.error?.code,'working_directory_unverified');
 data.unmappedDiagnostic=lint.error.code;
 for(const approve of [false,true]){
   const task=approve?undefined:await start(cell,'openConnectInTerminal');
   if(approve)await view.palette(command,'different-palette');
   await waitText(cell,'Open Terminal');
   const message=await view.call(()=>document.querySelector('.monaco-dialog-box')?.innerText||'');
   assert(message.includes('not been verified')&&message.includes(shell));
   data.terminalWarning={shellShown:true,filesShown:message.includes(files)};
   assert(data.terminalWarning.filesShown);
   await view.shot(approve?'shell-confirm':'shell-cancel');
   await ui(cell,approve?'Open Terminal':'Cancel');
   if(task){
     await cell.done(task);
     await sleep(500);assert.equal((await probe(cell)).length,0);data.noImplicitPty=true;
     await report('unconfirmed shell launch cancelled without opening a PTY');
   }
 }
 const first=await interact(ctx);await first.pwd(41,shell);
 await view.shot('different-roots');
 const again=await client.run('ssh_exec',{...key,requestId:randomUUID(),action:'php.lint',parameters:proof});
 assert.equal(again.error?.code,'working_directory_unverified');
 data.afterManualTerminal=again.error.code;
 await first.send('exit');await terminalCount(cell,0);
 await report('unverified roots stay blocked for file actions after explicit shell open');
}
async function missing(ctx){
 const {cell,data,view,cap}=ctx;
 await mapping(ctx,true);
 await folderCommand(ctx,absent);
 await waitText(cell,'Open Home Directory',14000);
 const warning=await view.call(()=>document.querySelector('.monaco-dialog-box')?.innerText||'');
 assert(warning.includes(label)&&warning.includes('home directory'));
 await view.shot('missing-directory-warning');
 assert.equal((await probe(cell)).length,0);
 await ui(cell,'Cancel');await sleep(750);
 assert.equal((await probe(cell)).length,0);
 data.fallback={offered:true,cancelled:true,homeOpened:false,transport:(await cap()).transports.ssh,
    pathShown:warning.includes(absent),cancelError:(await text(cell)).includes('Terminal opening cancelled')};
 assert.equal(data.fallback.transport,'connected');
 assert.equal(data.fallback.pathShown,true);
 assert.equal(data.fallback.cancelError,false);
 await view.palette(command,'after-cancellation-palette');
 const first=await interact(ctx);await first.pwd(51,files);
 await first.send('exit');await terminalCount(cell,0);
 await report('missing directory offered home only after warning, cancellation preserved SSH');
}
async function remote(ctx){
 const {cell,view,data}=ctx;
 await mapping(ctx,true);
 await folderCommand(ctx,folder);
 const first=await interact(ctx);
 await first.pwd(61,files+'/'+folder);await view.shot('remote-folder');
 await first.send('exit');await terminalCount(cell,0);
 data.noMirror=(await fs.readdir(cell.workspace)).length===0;
 assert(data.noMirror);
 await report('Remote Explorer selected the exact remote subfolder without a mirror');
}
async function runCase(mode,scenario){
 const dir=path.join(__dirname,'profiles',session+'-'+mode);
 const data={mode,screens:[],menus:{},palette:[]};record.profiles.push(data);
 const cell=new Installed(editor,dir,{external:mode!=='seed',settings:{
   'window.title':editorName+' '+mode,'editor.accessibilitySupport':'on','terminal.integrated.gpuAcceleration':'off',
   'terminal.integrated.enablePersistentSessions':false,'terminal.integrated.fontSize':12,'window.menuStyle':'custom',
   'window.titleBarStyle':'custom','chat.disableAIFeatures':true,'php.validate.enable':false,'files.autoSave':'off'}});
 let view;
 try{
   const candidate=await cellSetup(cell);
   record.sha256??=candidate.sha;assert.equal(record.sha256,candidate.sha);
   if(mode!=='remote')await configure(cell,mode);
   data.audit=await cell.launch();
   assert(data.audit.isolated&&data.audit.storageIsolated&&data.audit.trust&&data.audit.trustEnabled&&data.audit.sha256===record.sha256);
   assert(cell.info.commands.includes('sftpSyncAI.openConnectInTerminal'));
   assert.equal(cell.info.terminals.length,0);
   view=surface(cell,data);
   await view.size(1850,1010);
   await cell.command('workbench.action.closeAuxiliaryBar').catch(()=>undefined);
   const ctx={cell,data,view};
   if(mode==='seed')await connect(cell);
   else {
     await cell.descriptor();
     if(mode==='remote')await configureRemote(cell);
     Object.assign(ctx,await connection(cell));
     await setting(cell,ctx.id,'Environment','DEV');
     if(mode==='remote')await remoteLogin(cell,ctx.id,false);
     else await connect(cell,'full',ctx.id);
   }
   await report('authenticated '+mode);
   await scenario(ctx);
   await cell.command('sftpSyncAI.disconnectProject',ctx.id?[ctx.id]:[]);
   await waitFor(async()=>!await oneSsh(cell),'close test transport',25000);
   data.disconnected=true;
 }catch(error){
   if(view&&data.audit&&mode!=='remote')await view.shot('interrupted').catch(()=>{});
   throw error;
 }finally{await cell.close();data.closed=!cell.process;await write(output,record);}
}
async function main(){
 console.log(session);
 for(const [mode,scenario] of Object.entries({seed,local:mapped,different,missing,remote}))await runCase(mode,scenario);
 record.complete=record.profiles.every(p=>p.disconnected&&p.closed);
 assert(record.complete);
 await report('all isolated windows and managed SSH connections closed');
}
main().catch(e=>{
 record.failure={mode:record.profiles.at(-1)?.mode,code:e.code,step:record.checks.at(-1),
     reason:/^Timed out: [a-zA-Z0-9 ._+-]+$/.test(e.message)?e.message:'check failed',
     at:e.stack?.match(/(installed-terminal-paths|surface|cdp)\.js:(\d+)/)?.[0]};
 console.error(record.failure);process.exitCode=1;
}).finally(async()=>{record.finished=new Date().toISOString();await write(output,record);});
