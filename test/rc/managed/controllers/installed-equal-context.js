'use strict';
// A single workspace with two intentionally equal Local contexts. Only
// explicit selections may use either one. A third service owns its own path.
const {record,report,cellSetup,waitFor,sleep,write,root}=require('./stage-run');
const {execute,policy,keyFor}=require('./installed-mcp');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));

async function run(cell){
  record.case='T43 equal paths with distinct Local services and a separate neighbour';
  await cellSetup(cell);
  const servers=[],definitions=[];
  const file='shared/price.txt',elsewhere='office/other.txt';
  const local=name=>path.join(cell.workspace,name);
  const save=(file,content)=>cell.probe({op:'save',file,content});
  const operations=index=>servers[index].sandbox.operations.filter(item=>item.operation==='STOR').map(row=>row.target);
  const count=()=>servers.map(server=>server.sandbox.connectionCount);
  try{
    await fs.mkdir(path.dirname(cell.configFile));
    for(const dir of ['shared','office'])await fs.mkdir(local(dir));
    for(const name of [file,elsewhere])await fs.writeFile(local(name),'first sample');
    for (const [label,context] of [['Retail','shared'],['Trade','shared'],['Office','office']]){
      const host=await ftp();
      servers.push(host);
      await host.sandbox.mkdir('/site');
      definitions.push({context,name:label,protocol:'ftp',host:'127.0.0.1',port:host.port,remotePath:'/site',
        ...host.sandbox.credentials,uploadOnSave:true,conflictCheck:false,backup:{enabled:false},
        watcher:{files:'**/*.watch',autoUpload:true,autoDelete:false,autoRename:false}});
    }
    await write(cell.configFile,definitions);
    record.installation=await cell.launch();
    await cell.descriptor();
    const sdk=await cell.mcp('launcher',true);
    const list=async()=>(await sdk.run('conflicts_workspaces',{})).workspaces[0];
    const ws=await list();
    assert.equal(ws.connections.length,3);
    const id=name=>ws.connections.find(row=>row.name===name).connectionId;
    const caps=name=>sdk.run('get_capabilities',{workspace:ws.bucket,connectionId:id(name)});
    const change=(scope,paths)=>sdk.run('upload_files',{...scope,paths,requestId:randomUUID()});
    const exercise=async tag=>{
      await save(file,'choice '+tag);
      await fs.writeFile(local('shared/'+tag+'.watch'),'external choice');
      await sleep(1750);
    };
    await exercise('before');
    assert.deepEqual(count(),[0,0,0]);
    const ambiguous=await sdk.run('upload_files',{workspace:ws.bucket,paths:[file]});
    assert.equal(ambiguous.ok,false);
    assert(!ambiguous.operationId);
    assert.deepEqual(count(),[0,0,0]);
    record.ambiguous={code:ambiguous.error.code,connections:count()};
    await report('Ambiguous automatic and unscoped events stayed offline');
    for(const name of ['Retail','Trade'])await policy(cell,'On Connect','Read and Edit',id(name));
    await exercise('selected');
    assert.deepEqual(count(),[0,0,0]);
    const keys=await Promise.all(['Retail','Trade'].map(async name=>keyFor(await caps(name))));
    for(const [index,key] of keys.entries()){
      const blocked=await change(key,[elsewhere]);
      assert.equal(blocked.uploaded,0);
      assert.equal(blocked.files[0].status,'skipped');
      assert.equal(servers[2].sandbox.connectionCount,0);
      assert.equal(servers[index].sandbox.connectionCount,0);
      const result=await change(key,[file]);
      assert.equal(result.uploaded,1,'Explicit same-context upload');
      assert.equal(String(await servers[index].sandbox.read('/site/price.txt')),'choice selected');
    }
    assert.deepEqual(operations(0),['/site/price.txt']);
    assert.deepEqual(operations(1),['/site/price.txt']);
    assert.equal((await change({...keys[0],sessionId:keys[1].sessionId},[file])).ok,false);
    await save(elsewhere,'independent');
    await waitFor(()=>operations(2).length===1,'neighbour save');
    assert.deepEqual(operations(2),['/site/other.txt']);
    await exercise('active');
    assert.deepEqual(operations(0),['/site/price.txt']);
    assert.deepEqual(operations(1),['/site/price.txt']);
    record.explicit={effects:servers.map((_,i)=>operations(i).length),wrongSessionBlocked:true,wrongPathSkipped:true};
    await report('Explicit owners and independent neighbour verified');
    await write(cell.configFile,[definitions[2],definitions[0]]);
    await waitFor(async()=>(await list()).connections.length===2,'second match removed');
    await sleep(900);
    assert.deepEqual(operations(0),['/site/price.txt']);
    assert.equal((await change(keys[1],[file])).ok,false);
    await save(file,'unique');
    await fs.writeFile(local('shared/only.watch'),'final watcher');
    await waitFor(()=>operations(0).length===3,'watcher recovered after ambiguity ended',12000);
    assert.deepEqual(operations(0).sort(),['/site/only.watch','/site/price.txt','/site/price.txt']);
    assert.equal(String(await servers[0].sandbox.read('/site/price.txt')),'unique');
    assert.equal(String(await servers[0].sandbox.read('/site/only.watch')),'final watcher');
    assert.equal(operations(1).length,1);
    record.uniqueAgain={effects:servers.map((_,i)=>operations(i).length),noDelayedUpload:true};
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>servers.every(server=>!server.activeConnections),'all contexts closed');
    record.completed=new Date().toISOString();
    await report('One remaining owner resumed new events without replay');
  }finally{await Promise.all(servers.map(server=>server.close()));}
}
void execute(run);
