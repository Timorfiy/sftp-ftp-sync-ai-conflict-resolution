'use strict';
// Separate temporary user-data and extension directories. No default
// profile, real workspace or external destinations are passed to VS Code.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {Installed,root,write,waitFor,sleep,sha256,resource}=require('./harness');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));
const stage=process.argv[2]||'rc';
assert(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,59}$/.test(stage)&&!stage.includes('..'));
const label='switch-windows-'+randomUUID();
const dir=path.join(__dirname,'filelab',label);
const archive=path.join(__dirname,'builds',stage,'sftp-sync-ai-1.0.0.vsix');
const log=path.join(__dirname,'filelab',label+'.json');
const record={stage,started:new Date().toISOString(),windows:[],checks:[]};
async function run() {
  const product=await resource(archive,sha256(await fs.readFile(archive)),'1.0.0');
  await fs.mkdir(path.dirname(dir),{recursive:true});
  await fs.mkdir(dir);
  await fs.mkdir(path.join(dir,'temp'));
  for(const key of ['TEMP','TMP','TMPDIR'])process.env[key]=path.join(dir,'temp');
  const cells=['first','second'].map(part=>new Installed('vscode',path.join(dir,part)));
  const target='/site/collision.txt';
  const site=await ftp({stallCommand:'STOR'});
  const operations=()=>site.sandbox.operations.filter(row=>row.operation==='STOR').map(row=>row.target);
  const mark=async step=>{record.checks.push({step,stores:operations().length,active:site.activeConnections});await write(log,record);};
  try {
    await site.sandbox.mkdir('/site');
    await mark('isolated loopback server');
    for (const [i,cell] of cells.entries()) {
      await cell.prepare(product);
      await fs.mkdir(path.dirname(cell.configFile));
      await write(cell.configFile,{name:'Fixture '+i,host:'127.0.0.1',port:site.port,protocol:'ftp',
        ...site.sandbox.credentials,remotePath:'/site',uploadOnSave:true,conflictCheck:false,
        watcher:{files:false,autoUpload:false},connectTimeout:45000,backup:{enabled:false}});
      await fs.writeFile(path.join(cell.workspace,'collision.txt'),'start');
      const audit=await cell.launch();
      assert(audit.isolated && audit.storageIsolated && audit.trust && audit.trustEnabled);
      record.windows.push({...audit,hostPid:cell.info.pid});
      await mark('verified host '+i);
    }
    assert.equal(new Set(record.windows.map(w=>w.hostPid)).size,2);
    assert.deepEqual(operations(),[]);
    // The local server receives STOR but deliberately holds both replies.
    // Two accepted commands at the same time demonstrate the process boundary.
    for(const [i,cell] of cells.entries()) {
      const result=await cell.probe({op:'save',file:'collision.txt',content:'synthetic source '+i});
      assert(result.saved && !result.dirty);
      await waitFor(()=>operations().length===i+1,'observed upload command '+i,12000);
      assert.equal(site.activeConnections,i+1);
      await mark('pending writer '+i);
    }
    assert.deepEqual(operations(),[target,target]);
    assert.equal(await site.sandbox.exists(target),false);
    for(const [i,cell] of cells.slice().reverse().entries()){
      await cell.command('sftpSyncAI.emergencyDisconnect');
      await waitFor(()=>site.activeConnections===1-i,'own disconnect '+i,10000);
      await sleep(350);
      assert.deepEqual(operations(),[target,target]);
      await mark('disconnected one host '+i);
    }
    record.verified=true;
  } finally {
    const cleanup=await Promise.allSettled([site.close(),...cells.map(cell=>cell.close())]);
    record.closed=cells.every(cell=>!cell.process);
    record.finished=new Date().toISOString();
    await write(log,record);
    assert(cleanup.every(item=>item.status==='fulfilled')&&record.closed,'Isolated window cleanup failed');
  }
}
console.log(label);
run().then(()=>console.log('Verified and closed.')).catch(error=>{
  console.log('Isolated test failed at',record.checks.at(-1)?.step,error.code||error.name);
  process.exitCode=1;
});
