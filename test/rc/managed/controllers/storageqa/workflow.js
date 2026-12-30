'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {waitFor,sleep,sha256,choose,start,lab,text,ui,waitText}=require('../stage-run');
const {policy,sshPolicy,keyFor}=require('../installed-mcp');
const {input,setting,openFile,escape}=require('../installed-remote');
const hash=value=>sha256(Buffer.from(value));

async function setupRemote(cell,port,root,id) {
  const ssh=lab.ssh('full');
  const job=id?await start(cell,'projectSettings',id):await start(cell,'setUpProjectAccess');
  if(id){
    await choose(cell,'Add Remote Profile');
    await input(cell,'Unique profile name','SECOND');
  } else {
    await choose(cell,'New Remote Connection');
    await input(cell,'Connection name','Storage Review');
  }
  await input(cell,'SSH server name',ssh.host);
  await input(cell,'TCP port',String(port));
  await input(cell,'SSH username',ssh.username);
  await choose(cell,'Password');
  await choose(cell,'Direct SSH');
  await input(cell,'Absolute SFTP root',root);
  await input(cell,'Absolute shell directory',root);
  await choose(cell,'Local');
  await ui(cell,'Save Connection');
  if(!id){await waitText(cell,'Manage AI Permissions',13000);await escape(cell);}
  await cell.done(job);
  await sleep(600);
}

async function login(cell,id) {
  const job=await start(cell,'connectProject',id);
  await ui(cell,'Connect');
  let accepted=false,answered=false,save=false;
  await waitFor(async()=>{
    const r=await cell.probe({op:'job',id:job.id});
    if(r.status!=='pending'){assert(r.status==='done');return true;}
    const page=await text(cell);
    if(!accepted&&page.includes('SHA-256')){
      assert(page.includes(lab.fingerprint())||page.includes(lab.fingerprint().replace('SHA256:','')));
      await ui(cell,'Accept');accepted=true;return false;
    }
    if(!answered&&/password/i.test(page)&&!page.includes('Use Once')){
      if(cell.cdp){
        if(!await cell.cdp.evaluate("!!document.querySelector('.quick-input-widget input[type=password]')"))return false;
      } else if(!(await cell.native()).some(n=>n.protected))return false;
      await input(cell,'Enter your password',lab.ssh('full').password,true);
      answered=true;return false;
    }
    if(!save&&page.includes('Use Once')){
      await choose(cell,'Save in Secret Storage');save=true;return false;
    }
    return false;
  },'reviewed synthetic credentials',28000);
  return {accepted,answered,save};
}

async function database(cell,id) {
  const db=lab.db('reader');
  const job=await start(cell,'manageDatabaseConnections',id);
  await choose(cell,'New Database Connection');
  await input(cell,'Database alias','Review Data');
  await input(cell,'MySQL host as seen by SSH',db.host);
  await input(cell,'TCP port',String(db.port));
  await input(cell,'Default schema',db.database);
  await input(cell,'MySQL username',db.user);
  await input(cell,'CA certificate path',lab.file('ssh','ca.pem'));
  if(cell.cdp)await waitFor(async()=>!!await cell.cdp.evaluate("!!document.querySelector('.quick-input-widget input[type=password]')"),'protected password entry',8000);
  else await waitFor(async()=>(await cell.native()).some(n=>n.protected),'protected password entry',12000);
  await input(cell,'Database password',db.password,true);
  await sleep(350);
  if(cell.cdp) {
    const ready=await cell.cdp.evaluate("(()=>{const q=document.querySelector('.quick-input-widget'); return !!q?.offsetWidth&&Array.from(q.querySelectorAll('.monaco-list-row')).some(r=>r.textContent.includes('Read Only'));})()");
    if(!ready) {
      const protectedPrompt=await cell.cdp.evaluate("!!document.querySelector('.quick-input-widget input[type=password]:focus')");
      if(protectedPrompt){await cell.cdp.key('Enter','Enter',13);await sleep(550);}
    }
  }
  if(cell.cdp) {
    await waitFor(async()=>!!await cell.cdp.evaluate("(()=>{const q=document.querySelector('.quick-input-widget'); return !!q?.offsetWidth&&Array.from(q.querySelectorAll('.monaco-list-row')).some(r=>r.textContent.includes('Read Only'));})()"),'Read Only visible',10000);
    await cell.cdp.send('Input.insertText',{text:'Read Only'});
    await waitFor(async()=>!!await cell.cdp.evaluate("(()=>{const q=document.querySelector('.quick-input-widget'); const rows=Array.from(q.querySelectorAll('.monaco-list-row')).filter(r=>r.offsetHeight);return rows.length===1&&rows[0].textContent.includes('Read Only');})()"),'Read Only filtered',6000);
    await cell.cdp.key('Enter','Enter',13);await sleep(450);
  }else await choose(cell,'Read Only');
  await ui(cell,'Save Database');await cell.done(job);
}

async function setLog(cell,id,file) {
  const job=await start(cell,'manageSshActions',id);
  await choose(cell,'Set Error Log');
  await input(cell,'Absolute server log path',file);
  await ui(cell,'Apply SSH Settings');
  await cell.done(job);
}

async function discovery(cell) {
  const sdk=await cell.mcp('launcher',true);
  const ws=await waitFor(async()=>{
    const data=await sdk.run('conflicts_workspaces',{});
    return data.workspaces?.find(x=>x.connections.some(c=>c.fileMode==='remote'));
  },'Remote discovery',12000);
  const selected=ws.connections.find(c=>c.name==='Storage Review');
  assert(selected);
  const id=selected.connectionId,base={workspace:ws.bucket,connectionId:id};
  const caps=()=>sdk.run('get_capabilities',base);
  const local=ws.connections.find(c=>c.fileMode==='local');
  const localCaps=()=>sdk.run('get_capabilities',{workspace:ws.bucket,connectionId:local.connectionId});
  return {sdk,id,base,caps,local,localCaps};
}

async function actions(connection) {
  const current=await connection.caps();
  assert(current.state==='granted'&&current.sessionId);
  const key=keyFor(current);
  const request=(tool,body={})=>connection.sdk.run(tool,{...key,...body});
  const mutate=(tool,body)=>request(tool,{...body,requestId:randomUUID()});
  const create=async(file,content)=>{
    const item=await mutate('remote_write',{path:file,mode:'create',content});
    if(!item.ok)throw Object.assign(Error('Creation failed'),{code:item.error?.code});
    return item.result;
  };
  return {request,mutate,create,profile:current.profile};
}

async function localSibling(cell,site) {
  await fs.mkdir(path.dirname(cell.configFile),{recursive:true});
  await fs.mkdir(path.join(cell.workspace,'sync-test'));
  await fs.writeFile(path.join(cell.workspace,'sync-test','sync.txt'),'visible sync control\n',{flag:'wx'});
  const ssh=lab.ssh('full','none');
  await fs.writeFile(cell.configFile,JSON.stringify({
    protocol:'sftp',name:'Sibling Local',host:ssh.host,port:ssh.port,username:ssh.username,
    privateKeyPath:lab.file('client'),remotePath:site.local,uploadOnSave:true,
    backup:{enabled:false},conflictCheck:false,syncOption:{delete:false},watcher:{files:'**/*',autoUpload:true},
  }),{flag:'wx'});
}
async function checkSibling(cell,site,connection) {
  const loginResult=await login(cell,connection.local.connectionId);
  assert((await connection.localCaps()).transports.ssh==='connected');
  const before=site.names(site.local);
  await fs.writeFile(path.join(cell.workspace,'control.watch'),'visible watcher control\n',{flag:'wx'});
  await sleep(1800);
  const event=site.names(site.local);
  const watcher=event.includes('control.watch')&&!before.includes('control.watch');
  const task=await cell.start('sftpSyncAI.sync.localToRemote',[{storageRoot:true}]);
  await ui(cell,'Sync Local → Remote');
  await cell.done(task);
  await sleep(600);
  const after=site.names(site.local);
  return {loginResult,initialFileCount:before.length,finalFileCount:after.length,
    unexpectedFileCount:after.filter(name=>!['control.watch','sync-test/sync.txt'].includes(name)).length,
    watcher,sync:after.includes('sync-test/sync.txt')&&!event.includes('sync-test/sync.txt'),
    onlyControls:after.length===2&&after.every(n=>['control.watch','sync-test/sync.txt'].includes(n))};
}

async function closeEditors(cell) {
  await cell.command('workbench.action.closeAllEditors');
  await waitFor(async()=>!(await cell.probe({op:'tabs'})).some(t=>t.uri?.startsWith('sftp-sync-remote:')),'no open cache tabs',12000);
  await sleep(450);
}
async function clearClosedCache(cell,id,confirm=true) {
  const task=await start(cell,'clearRemoteCache',id);
  await choose(cell,'Storage Review');
  await choose(cell,'Closed, Unchanged Files');
  await ui(cell,confirm?'Clear Cache':'Cancel');
  await cell.done(task);
  await sleep(550);
}
async function closeDenied(cell,id,file) {
  const inside=path.relative(path.join(cell.storage,'access-v1','remote-cache'),file);
  assert(/^[a-f0-9-]{36}[\\/][a-f0-9]{64}\.work$/.test(inside));
  const helper=spawn(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),[
    '-NoLogo','-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; $p=[IO.Path]::GetFullPath($env:QA_WORK);"+
    "if(!$p.StartsWith([IO.Path]::GetFullPath($env:SFTP_RC_ROOT)+'\\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid test path'};"+
    "$fd=[IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);"+
    "try{[Console]::WriteLine('ready');[void][Console]::ReadLine()}finally{$fd.Dispose()}",
  ],{windowsHide:true,cwd:cell.root,env:{...cell.env,QA_WORK:file},stdio:['pipe','pipe','pipe']});
  helper.stderr.resume();helper.stdin.on('error',()=>{});
  try{
    const [bytes]=await once(helper.stdout,'data',{signal:AbortSignal.timeout(6000)});
    assert(bytes.toString().includes('ready'));
    await clearClosedCache(cell,id,true);
    const audit=await cell.probe({op:'storageAudit'});
    const code=Object.keys(audit.failures).find(key=>key.startsWith('actualUnlink.'));
    return code?.slice(13);
  }finally{
    helper.stdin.end('\n');
    if(helper.exitCode===null)await once(helper,'exit',{signal:AbortSignal.timeout(3000)}).catch(()=>helper.kill());
  }
}
async function reopen(cell,id) {
  const task=await start(cell,'unpublishedChanges',id);
  await choose(cell,'review.php');
  await choose(cell,'Open Working Copy');
  await cell.done(task);
  await sleep(600);
  return cell.probe({op:'remoteState'});
}
async function faultTest(cell,code,before,after,control) {
  const previous=(await cell.cache()).find(item=>item.profile===null&&item.name==='review.php');
  assert(previous);
  await cell.probe({op:'remoteEdit',before,after});
  const changed=await cell.probe({op:'remoteState'});
  assert(changed.dirty);
  let result,detection;
  try {
    if(code==='OS'){
      await fs.chmod(previous.file,0o400);
    }else{
      await cell.probe({op:'storageFailure',kind:code});
    }
    result=await cell.probe({op:'saveAttempt'});
    detection=await cell.probe({op:'storageAudit'});
  } finally {
    if(code==='OS')await fs.chmod(previous.file,0o600);
    else await cell.probe({op:'storageFailure',kind:'off'});
  }
  const saved=(await cell.cache()).find(item=>item.file===previous.file);
  const diskOkay=saved?.hash===previous.hash;
  const temp=(await fs.readdir(path.dirname(previous.file))).filter(f=>f.endsWith('.tmp')).length;
  const credentialsUntouched=await control();
  const actual=Object.keys(detection.failures).find(key=>key.startsWith('actualRename.'));
  const proof={kind:code,actualCode:actual?.slice(13),unchanged:diskOkay,dirty:result.dirty,
    contentsRetained:result.hash===changed.normalizedHash,stagedRemaining:temp,backupsUntouched:credentialsUntouched,
    writeSucceeded:result.saved};
  if(code==='OS'&&result.saved)return {...proof,denialObserved:false};
  assert(!result.saved&&result.dirty&&diskOkay&&proof.contentsRetained&&temp===0&&credentialsUntouched);
  await cell.command('notifications.clearAll').catch(()=>undefined);
  await sleep(300);
  const retried=await cell.probe({op:'saveAttempt'});
  assert(retried.saved&&!retried.dirty&&retried.hash===changed.normalizedHash);
  return {...proof,denialObserved:true,retried:true};
}

module.exports={setupRemote,login,database,setLog,discovery,actions,localSibling,checkSibling,closeEditors,clearClosedCache,closeDenied,reopen,faultTest,
  openFile,policy,sshPolicy,setting,hash,escape};
