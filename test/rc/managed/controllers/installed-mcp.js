const {Installed,write,waitFor,sleep,sha256,editor,dir,session,record,report,cellSetup,ui,text,waitText,choose,start,screenshot,lab,evidence}=require('./stage-run');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
async function inputDefault(cell) {
 await sleep(350);
 if(cell.cdp)await cell.cdp.key('Enter','Enter',13);else await waitFor(async()=>{try{return await cell.native('key','enter');}catch(e){if(!/changing_foreground/.test(e.message))throw e;}},'key on hidden test window');
 await sleep(450);
 if(!cell.cdp){
   for(let i=0;i<4;i++){
     const remaining=(await cell.native()).filter(n=>n.type==='ControlType.Text'&&(/Absolute path in the SSH shell|Allowed folders separated/.test(n.name)));
     if(!remaining.length)break;
     await cell.native('key','enter').catch(()=>{});
     await sleep(550);
   }
 }
}
async function policy(cell,access='On Connect',file='Read, Edit, Rename, Move and Delete',id,remote=false) {
 const job=await start(cell,'manageAiPermissions',...(id?[id]:[]));
 await choose(cell,access);
 if(access!=='Disabled'){
   await choose(cell,file);
   if(file!=='No Files')await inputDefault(cell);
   if(file.includes('Edit')){
     if(remote)await choose(cell,'Allow Changes in Selected Folders');
     await ui(cell,'Allow File Changes');
   }
 }
 if(!cell.cdp&&access==='Disabled'){
   const status=await cell.probe({op:'job',id:job.id});
   if(status.status==='done')return;
   if(status.status!=='pending')throw Error('Policy change was not completed');
 }
 await ui(cell,'Apply Access');
 await cell.done(job);
}
async function sshPolicy(cell,name='Full Access',id) {
 const job=await start(cell,'manageSshActions',...(id?[id]:[]));
 await choose(cell,'SSH Commands');
 await choose(cell,name);
 await ui(cell,'Apply SSH Settings');
 await cell.done(job);
}
async function map(cell,id) {
 const job=await start(cell,'projectSettings',...(id?[id]:[]));
 await choose(cell,'Map Shell Directory');
 await inputDefault(cell);
 await ui(cell,'Confirm Mapping');
 await cell.done(job);
}
async function connect(cell,kind='full',id) {
 const job=await start(cell,'connectProject',...(id?[id]:[]));
 await ui(cell,'Connect');
 await waitText(cell,'SHA-256',15000);
 let page=await text(cell);
 assert(page.includes(lab.fingerprint(kind))||page.includes(lab.fingerprint(kind).replace('SHA256:','')),'Missing host fingerprint');
 await ui(cell,'Accept');
 await cell.done(job);
}
function keyFor(data){return {workspace:data.workspace,connectionId:data.connectionId,sessionId:data.sessionId};}
function login(kind='full',site='local') {
 const {host,port,username,password}=lab.ssh(kind);
 assert.equal(host,'127.0.0.1');
 return {protocol:'sftp',name:'Blue Studio',host,port,username,password,remotePath:lab.paths(site).root,
    ssh:{workingDirectory:lab.paths(site).root},uploadOnSave:false,conflictCheck:false,watcher:{files:false,autoUpload:false},
    backup:{location:'local',enabled:true,versions:2,folder:'.history',onDelete:true}};
}
const resultCode=value=>value.error?.code || value.status;
async function perform(cell) {
 const candidate=await cellSetup(cell);
 await fs.mkdir(path.dirname(cell.configFile));
 await write(cell.configFile,login());
 const file='scope-'+randomUUID()+'.php';
 await fs.writeFile(path.join(cell.workspace,file),'<?php echo 10;\n');
 record.installation=await cell.launch();
 record.missing=candidate.manifest.contributes.commands.filter(c=>!cell.info.commands.includes(c.command)).map(c=>c.command);
 await report(record.installation);
 const descriptor=await cell.descriptor();
 record.descriptorFields=Object.keys(descriptor);
 assert(!('key' in descriptor)&&!('configuration' in descriptor));
 if(cell.editor==='vscode') {
   await sleep(2200);
   const job=await cell.start('workbench.mcp.startServer',['*',{waitForLiveTools:true}]);
   record.registered=await waitFor(async()=>{
    const tools=await cell.probe({op:'tools'});
    record.observedTools=tools.filter(t=>/sftp|conflicts|uploads|db_wait|php/.test(t.name)).map(t=>t.name);
    const found=tools.find(t=>t.name.endsWith('conflicts_workspaces'));
    if(found)return tools.filter(t=>t.name.startsWith(found.name.split('conflicts_workspaces')[0])).length;
    await cell.cdp.click('Start').catch(()=>{});return false;
   },'VS Code MCP registration',12000).catch(()=>0);
   record.startupStatus=(await cell.probe({op:'job',id:job.id})).status;
   assert.equal(record.registered,36);
   record.discoveryViaEditor=await cell.probe({op:'invokeDiscovery'});
 }
 const ext=await cell.mcp('launcher',true);
 const second=await cell.mcp('external');
 record.tools=(await ext.client.listTools()).tools.map(t=>t.name);
 assert.equal(record.tools.length,36);
 const all=(await ext.run('conflicts_workspaces',{})).workspaces;
 assert.equal(all.length,1);
 const first=all[0].connections[0];
 const base={workspace:all[0].bucket,connectionId:first.connectionId};
 const capabilities=()=>ext.run('get_capabilities',base);
 const initial=await capabilities();
 assert.equal(initial.state,'policyRequired');
 assert(!initial.sessionId);
 const docs=await ext.run('get_documentation',{});
 assert(docs.ok);
 const lint=await ext.run('validate_configuration',{configuration:{host:'test.invalid',username:'test',remotePath:'/site',watcher:{files:false,autoUpload:true}}});
 assert(lint.valid && lint.warnings.length);
 const noGrant=await Promise.all([ext,second].map(c=>c.run('upload_files',{...base,paths:[file]})));
 assert(noGrant.every(x=>x.error?.code==='ai_policy_required'&&!x.operationId),'Unknown policy');
 await sleep(500);
 record.firstPrompt=cell.cdp ? await cell.cdp.evaluate("Array.from(document.querySelectorAll('.notification-toast')).filter(t=>t.innerText.includes('Choose AI access to allow project tools')).length") : (await cell.native()).filter(n=>n.type==='ControlType.Text'&&n.name.includes('Choose AI access to allow project tools')).length;
 assert.equal(record.firstPrompt,1,'Parallel requests must produce a single policy prompt');
 record.noGrant=noGrant.map(resultCode);
 await report(record.noGrant);
 await cell.command('notifications.clearAll');
 await policy(cell);
 await map(cell);
 await sshPolicy(cell);
 const before=await capabilities();
 assert.equal(before.state,'readyToConnect');
 const denied=await ext.run('ssh_exec',{...keyFor(before),requestId:randomUUID(),command:'pwd'});
 assert.equal(denied.error?.code,'session_required');
 await connect(cell);
 const ready=await capabilities();
 assert.equal(ready.state,'granted');
 const target=keyFor(ready);
 record.sshPolicy=ready.sshCommands;
 const unc=await ext.run('upload_files',{...base,paths:[file],requestId:randomUUID()});
 assert.equal(unc.error?.code,'session_required');
 const request={...target,requestId:randomUUID(),paths:[file]};
 const [upload,again]=await Promise.all([ext.run('upload_files',request),ext.run('upload_files',{...request,timeoutSeconds:10})]);
 record.upload={uploaded:upload.uploaded,error:upload.error?.code,status:upload.status,terminal:upload.terminal,idempotent:again.operationId===upload.operationId};
 await report(record.upload);
 assert.equal(upload.uploaded,1);
 assert.equal(again.operationId,upload.operationId);
 const remoteFile=lab.paths('local').root+'/'+file;
 const digest=()=>lab.docker('exec',lab.read().id+'-ssh','sha256sum',remoteFile).split(' ')[0];
 assert.equal(digest(),sha256(await fs.readFile(path.join(cell.workspace,file))));
 const php=await ext.run('ssh_exec',{...target,requestId:randomUUID(),action:'php.lint',parameters:{path:file,uploadOperationId:upload.operationId}});
 record.php={status:php.status,error:php.error?.code,code:php.result?.exitCode};
 await report(record.php);
 assert(php.ok&&php.result.exitCode===0);
 const command={...target,requestId:randomUUID(),command:"sleep 2; printf 'A\\342\\202\\254z'; printf 'notice' >&2",timeoutSeconds:1};
 const slow=await ext.run('ssh_exec',command);
 record.pending={status:slow.status,timedOut:slow.timedOut,terminal:slow.terminal};
 assert(slow.timedOut&&!slow.terminal);
 const mismatch=await ext.run('ssh_exec',{...command,command:'pwd'});
 assert.equal(mismatch.error?.code,'request_mismatch');
 const forbidden=await second.run('ssh_wait',{...target,operationId:slow.operationId});
 assert.equal(forbidden.error?.code,'not_owned');
 if(cell.editor==='vscode') {
   const native=async(name,input)=>{
     const parts=await cell.probe({op:'lmCall',name,input});
     return JSON.parse(parts[0]);
   };
   const live=await native('get_capabilities',base);
   assert(live.ok&&live.state==='granted'&&live.sessionId===target.sessionId);
   const otherWait=await native('ssh_wait',{...target,operationId:slow.operationId});
   assert.equal(otherWait.error?.code,'not_owned');
   record.nativeIsolation={sharedAccess:true,wait:otherWait.error.code};
 }
 const finished=await ext.run('ssh_wait',{...target,operationId:slow.operationId});
 assert(finished.ok&&finished.result.exitCode===0);
 const page={...target,operationId:slow.operationId,stream:'stdout'};
 const response=await ext.call('ssh_output',{...page,maxBytes:1});
 assert.equal(JSON.parse(response.content[0].text).result.content,'A');
 const remaining=await ext.run('ssh_output',{...page,offset:response.structuredContent.result.nextOffset});
 assert.equal(remaining.result.content,'€z');
 record.output={status:finished.status,textOnly:true,pages:2,foreign:forbidden.error.code,mismatch:mismatch.error.code};
 const other=await second.run('ssh_exec',{...target,requestId:randomUUID(),action:'php.version'});
 assert(other.ok);
 await second.client.close();
 const restarted=await cell.mcp('external');
 const renewed=await restarted.run('get_capabilities',base);
 assert.equal(renewed.sessionId,target.sessionId);
 const former=await waitFor(async()=>{
   const reply=await restarted.run('ssh_wait',{...target,operationId:other.operationId});
   assert(!reply.ok&&!reply.result&&['not_owned','result_expired'].includes(reply.error?.code));
   return reply.error.code==='result_expired'&&reply;
 },'closed exchange releases its completed result');
 record.reconnect={sharedAccess:true,wait:former.error.code};
 await cell.command('sftpSyncAI.revokeAiAccess');
 const previous=await ext.run('ssh_output',page);
 assert.equal(previous.error?.code,'session_revoked');
 const fresh=await capabilities();
 assert.equal(fresh.state,'revoked');
 assert(!fresh.sessionId);
 record.revoked=previous.error.code;
 await sleep(500);
 await cell.command('sftpSyncAI.disconnectProject');
 record.completed=new Date().toISOString();
 await report('complete');
}
async function execute(work) {
 const cell=new Installed(editor,dir);
 try{await work(cell);}
 catch(e){
    record.error=e.message.slice(0,128);
    console.log('failure',record.error,session,e.cause?.code,e.stack?.split('\n').filter(l=>l.includes(__dirname)).slice(-3));
    await screenshot(cell,'failure').catch(()=>{});
    if(!cell.cdp&&cell.process) record.failedUI=(await cell.native().catch(()=>[])).filter(i=>!i.protected && /No files|Access|Review|SFTP|SSH|Changes|Choose/.test(i.name)).map(i=>i.type+' '+i.name.slice(0,100)).slice(-18);
    process.exitCode=1;
 }finally{await write(evidence,record);await cell.close();}
}
if(require.main===module)void execute(perform);
module.exports={execute,policy,map,sshPolicy,connect,inputDefault,keyFor,login};
