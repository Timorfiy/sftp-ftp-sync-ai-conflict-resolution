'use strict';
// A Local context with both automatic event sources enabled and an unrelated
// Remote project share the same root. Use no manual upload to seed the Local.
const {record,report,cellSetup,waitFor,sleep,write,root,sha256}=require('./stage-run');
const {execute,policy,keyFor}=require('./installed-mcp');
const {setRemote,remoteLogin,setting,openFile,remoteDigest,saveKey}=require('./installed-remote');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));
const hash=text=>sha256(Buffer.from(text));

async function run(cell){
  record.case='T09 T25 T43 Local watcher alongside Remote';
  const pkg=await cellSetup(cell);
  const local=await ftp();
  const box=local.sandbox;
  const name='near-'+randomUUID().slice(-9)+'.txt';
  const original='Remote server copy';
  const file=path.join(cell.workspace,name);
  const sent=()=>box.operations.filter(item=>item.operation==='STOR').map(row=>row.target);
  const saved=async()=>String(await box.read('/site/'+name).catch(()=>''));
  try{
    await box.mkdir('/site');
    await fs.mkdir(path.dirname(cell.configFile));
    await write(cell.configFile,{name:'Neighbour',host:'127.0.0.1',port:local.port,protocol:'ftp',...box.credentials,
      remotePath:'/site',uploadOnSave:true,conflictCheck:false,watcher:{files:'**/*.txt',autoUpload:true,autoDelete:true},
      backup:{enabled:false}});
    record.installation=await cell.launch();
    assert.equal(record.installation.sha256,pkg.sha);
    await cell.descriptor();
    const entry=await setRemote(cell,'remote','Editorial changes');
    const {client,base}=entry;
    const id=base.connectionId;
    await remoteLogin(cell,id);
    await setting(cell,id,'Private Staging Directory',entry.paths.private,'Confirm Private Directory');
    await policy(cell,'On Connect','Read and Edit',id,true);
    const key=keyFor(await client.run('get_capabilities',base));
    const create=await client.run('remote_write',{...key,path:name,mode:'create',content:original,requestId:randomUUID()});
    assert.equal(create.result?.status,'created');
    await openFile(cell,id,name);
    await cell.probe({op:'remoteEdit',before:'server',after:'working'});
    await saveKey(cell);
    await waitFor(async()=>!(await cell.probe({op:'remoteState'})).dirty,'working copy saved');
    await sleep(1750);
    assert.deepEqual(await fs.readdir(cell.workspace),['.vscode']);
    assert.equal(remoteDigest(name),hash(original));
    assert.equal(box.connectionCount,0);
    assert.deepEqual(sent(),[]);
    record.before={serverUnchanged:true,workingCopyLocal:true,mirrorFiles:0,neighbourConnections:0};
    await report('Opening and saving a Remote working copy caused zero Local connections');
    await cell.probe({op:'remoteEdit',before:'working',after:'published'});
    await cell.command('sftpSyncAI.saveToServer');
    assert.equal(remoteDigest(name),hash('Remote published copy'));
    assert.equal(box.connectionCount,0);
    await fs.writeFile(file,'local neighbour');
    await waitFor(async()=>await saved()==='local neighbour','independent watcher transfer');
    await cell.probe({op:'save',file:name,content:'owner saved'});
    await waitFor(async()=>await saved()==='owner saved','independent uploadOnSave');
    await sleep(1700);
    assert.deepEqual(sent(),['/site/'+name,'/site/'+name]);
    assert.equal(remoteDigest(name),hash('Remote published copy'));
    assert.equal((await client.run('get_capabilities',base)).sessionId,key.sessionId);
    record.after={explicitRemote:true,localWatcher:1,localSave:1,duplicate:0,independent:true};
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>!local.activeConnections,'owned FTP sessions closed');
    record.completed=new Date().toISOString();
    await report('Save to Server, Local watcher and Local save each published exactly the expected bytes');
  } finally {await local.close();}
}
void execute(run);
