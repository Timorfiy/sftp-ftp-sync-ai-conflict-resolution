const {Installed,write,waitFor,sleep,sha256,editor,dir,session,record,report,cellSetup,ui,text,waitText,choose,start,screenshot,lab,evidence}=require('./stage-run');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const cell=new Installed(editor,dir);
const config=(ssh,kind)=>({protocol:'sftp',name:'Lab '+kind,host:ssh.host,port:ssh.port,username:ssh.username,password:ssh.password,
  remotePath:lab.paths('local').root,ssh:{workingDirectory:lab.paths('local').root},uploadOnSave:true,
  backup:{location:'local',enabled:true,versions:2,folder:'.history',onDelete:true}});
async function perform() {
 await cellSetup(cell);
 const kind=process.argv[4]||'full';
 const monitored=async()=>{
   const all=(await cell.probe({op:'info'})).terminals;
   const ours=all.filter(n=>n.includes('Lab '+kind)).length;
   record.otherEditorTerminals=all.length-ours;
   record.managedTerminals=ours;
   return ours;
 };
 const ssh=lab.ssh(kind);
 assert.equal(ssh.host,'127.0.0.1');
 await fs.mkdir(path.dirname(cell.configFile));
 await write(cell.configFile,config(ssh,kind));
 const file='scope-'+require('node:crypto').randomUUID()+'.txt';
 await fs.writeFile(path.join(cell.workspace,file),'seed');
 record.installation=await cell.launch();
 await report(record.installation);
 await waitText(cell,'Lab '+kind);
 let job=await start(cell,'connectProject');
 await ui(cell,'Connect');
 await waitText(cell,'SHA-256');
 const raw=await text(cell);
 record.realFingerprint=raw.includes(lab.fingerprint(kind))||raw.includes(lab.fingerprint(kind).replace('SHA256:',''));
 assert(record.realFingerprint,'Missing host fingerprint');
 await ui(cell,'Accept');
 await cell.done(job);
 await waitText(cell,'Connected');
 await cell.command('workbench.view.extension.sftp');
 await sleep(600);
 await screenshot(cell,'connected');
 if(kind==='full') {
   await cell.probe({op:'save',file,content:'Managed SSH first\n'});
   const site=lab.paths('local').root;
   const serverBytes=()=>lab.docker('exec',lab.read().id+'-ssh','cat',site+'/'+file);
   const get=async()=>{try{return serverBytes()}catch{}};
   await waitFor(async()=>await get()==='Managed SSH first','actual OpenSSH uploaded bytes',11000);
   const firstBytes=await fs.readFile(path.join(cell.workspace,file));
   const remoteDigest=()=>lab.docker('exec',lab.read().id+'-ssh','sha256sum',site+'/'+file).split(' ')[0];
   assert.equal(remoteDigest(),sha256(firstBytes));
   record.upload=true;
   await cell.probe({op:'save',file,content:'Managed SSH second\n'});
   await waitFor(async()=>await get()==='Managed SSH second','actual OpenSSH overwrite',11000);
   assert.equal(remoteDigest(),sha256(await fs.readFile(path.join(cell.workspace,file))));
   record.replacement=true;
   await sleep(400);
   const paths=await fs.readdir(path.join(cell.workspace,'.history'),{recursive:true});
   const copies=await Promise.all(paths.map(f=>fs.readFile(path.join(cell.workspace,'.history',f),'utf8').catch(()=>undefined)));
   record.verifiedBackup=copies.includes(firstBytes.toString('utf8'));
   assert(record.verifiedBackup);
   await report({sftp:true});
 }
 if(kind!=='sftpOnly'){
   for(let i=1;i<=2;i++){
      await cell.command('sftpSyncAI.openConnectInTerminal');
      await waitFor(async()=> (await monitored())===i,'terminal '+i,8000);
   }
   record.terminals=2;
   await screenshot(cell,'terminals');
   const close=await start(cell,'disconnectSshTerminal');
   await waitText(cell,'Disconnect SSH Terminal');
   const terminal=(await cell.probe({op:'info'})).terminals.find(n=>n.includes('Lab '+kind));
   assert(terminal);
   await choose(cell,terminal+' · 1');
   await cell.done(close);
   await waitFor(async()=> (await monitored())===1,'one remaining terminal',8000);
   record.independentTerminal=true;
 }
 job=await start(cell,'testSshConnection');
 await ui(cell,'Continue');
 await waitText(cell,'Connection test');
 const result=await text(cell);
 record.diagnostics=Object.fromEntries(['transport','authentication','hostKey','sftp','exec','shell','forwarding','workingDirectory'].map(key=>{
   const match=result.match(new RegExp(key+' · (available|unavailable|unknown)'));return [key,match?.[1]];}));
 const expected={transport:'available',authentication:'available',hostKey:'available',
   sftp:kind==='noSftp'?'unavailable':'available',exec:kind==='sftpOnly'?'unavailable':'available',
   shell:kind==='sftpOnly'?'unavailable':'available',forwarding:'unknown',
   workingDirectory:kind==='sftpOnly'?'unknown':'available'};
 assert.deepEqual(record.diagnostics,expected);
 await screenshot(cell,'test');
 await ui(cell,'OK');
 await cell.done(job);
 await cell.command('sftpSyncAI.emergencyDisconnect');
 await waitFor(async()=>(await monitored())===0,'close all terminals');
 record.terminalStop=true;
 record.completed=new Date().toISOString();
 await report('complete');
}
perform().catch(async e=>{
 record.error=e.message.slice(0,125);
 console.log('failure',record.error,session,e.cause?.code,e.stack?.split('\n').slice(0,5));
 await screenshot(cell,'failure').catch(()=>{});
 process.exitCode=1;
}).finally(async()=>{await write(evidence,record);await cell.close()});
