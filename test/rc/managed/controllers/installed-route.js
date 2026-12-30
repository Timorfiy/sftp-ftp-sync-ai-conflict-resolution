'use strict';
// A test-owned jump and destination with independent disposable server keys.
// Only the installed extension can establish a session or send site bytes.
const {record,report,cellSetup,waitFor,sleep,write,root,ui,waitText,start,text,sha256}=require('./stage-run');
const {execute,policy}=require('./installed-mcp');
const {setting}=require('./installed-remote');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {generateKeyPairSync,randomUUID,createHash}=require('node:crypto');
const {utils}=require('ssh2');
const sftp=require(path.join(root,'test/fixtures/sftpServer'));
function identity(){
  const key=generateKeyPairSync('ec',{namedCurve:'prime256v1',privateKeyEncoding:{type:'sec1',format:'pem'}}).privateKey;
  const fingerprint=createHash('sha256').update(utils.parseKey(key).getPublicSSH()).digest('base64').replace(/=+$/,'');
  return {key,fingerprint};
}
async function run(cell){
  record.case='T03 T05 T10 T12 Manual two-node SSH route, host identity and changed external alias';
  const pkg=await cellSetup(cell);
  const servers=new Set();
  const open=async(identity,port,forwardPorts=[])=>{
    const server=await sftp({hostKey:identity.key,port,forwardPorts});
    server.sandbox.credentials.password=randomUUID();
    servers.add(server);
    return server;
  };
  const close=async server=>{await server.close();servers.delete(server);};
  const authCount=server=>server.sandbox.operations.filter(row=>row.operation==='AUTH').length;
  const known=async()=>sha256(await fs.readFile(path.join(cell.env.HOME,'.vscode-sftp','known_hosts.json')));
  const first=identity(),last=identity();
  const file='route-test.txt';
  try {
    let end=await open(last);
    let jump=await open(first,0,[end.port]);
    const alternate=await open(identity(),0,[end.port]);
    const jumpLogin={...jump.sandbox.credentials},endLogin={...end.sandbox.credentials};
    const config=path.join(cell.workspace,'test-route.conf');
    const route=port=>fs.writeFile(config,'Host lab-alias\n  HostName 127.0.0.1\n  Port '+port+'\n');
    await route(jump.port);
    await fs.mkdir(path.dirname(cell.configFile));
    await write(cell.configFile,{name:'Two servers',protocol:'sftp',host:'lab-alias',sshConfigPath:'test-route.conf',
      ...jumpLogin,hop:{host:'127.0.0.1',port:end.port,...endLogin},
      remotePath:'/',uploadOnSave:true,conflictCheck:false,watcher:{files:false},backup:{enabled:false}});
    await fs.writeFile(path.join(cell.workspace,file),'First synthetic file');
    record.installation=await cell.launch();
    assert.equal(record.installation.sha256,pkg.sha);
    await cell.descriptor();
    const sdk=await cell.mcp('launcher',true);
    const ws=(await sdk.run('conflicts_workspaces',{})).workspaces[0];
    const id=ws.connections[0].connectionId;
    const base={workspace:ws.bucket,connectionId:id};
    const caps=()=>sdk.run('get_capabilities',base);
    const manual=async()=>{
      await setting(cell,id,'Connection Mode','Manual');
      await policy(cell,'On Connect','Read and Edit',id);
      assert.equal((await caps()).connectionMode,'manual');
    };
    const login=async(trust=[])=>{
      const job=await start(cell,'connectProject',id);
      await ui(cell,'Connect');
      for(const pin of trust){
        await waitFor(async()=>(await text(cell)).includes(pin.fingerprint),'verified fixture fingerprint');
        await ui(cell,'Accept');
      }
      await waitFor(async()=>{
        const result=await cell.probe({op:'job',id:job.id});
        if(result.status==='pending')return false;
        assert.equal(result.status,'done','Connect did not settle');
        return true;
      },'manual connection response',15000);
      return caps();
    };
    const upload=async content=>{
      await fs.writeFile(path.join(cell.workspace,file),content);
      await cell.command('sftpSyncAI.upload.file',[{file}]);
      await waitFor(async()=>String(await end.sandbox.read('/'+file).catch(()=>''))===content,'expected SFTP destination');
      assert.equal(await jump.sandbox.exists('/'+file),false);
    };
    const unavailable=async()=>waitFor(async()=>!(await caps()).sessionId,'retired Manual session');
    await manual();
    const firstUse=await login([first,last]);
    assert(firstUse.sessionId);
    await upload('First operation');
    const initial=await known();
    record.trusted={verifiedNodes:2,authenticated:[authCount(jump)>0,authCount(end)>0],destinationOnly:true};
    await report('Each node presented its own expected key');
    const oldRequest=()=>sdk.run('upload_files',{...base,sessionId:firstUse.sessionId,paths:[file],requestId:randomUUID()});
    const exercise=async which=>{
      const target=which==='jump'?jump:end;
      const port=target.port;
      await close(target);
      await unavailable();
      const different=await open(identity(),port,which==='jump'?[end.port]:[]);
      const previousEnd=end.sandbox.connectionCount;
      await cell.probe({op:'save',file,content:'Manual is offline '+which});
      assert.equal((await oldRequest()).ok,false);
      await sleep(900);
      assert.equal(different.sandbox.connectionCount,0);
      const denied=await login();
      assert(!denied.sessionId);
      assert.equal(different.sandbox.connectionCount,1);
      assert.equal(authCount(different),0);
      if(which==='jump')assert.equal(end.sandbox.connectionCount,previousEnd);
      assert.equal(await known(),initial);
      assert(!await different.sandbox.exists('/'+file));
      record[which]={oldRequestDenied:true,autoLogins:0,attempts:1,authenticationRequests:0,
        trustUnchanged:true,changedServerUntouched:true};
      await report('Changed '+which+' stopped before authentication');
      await cell.command('notifications.clearAll');
      await close(different);
      if(which==='jump'){
        jump=await open(first,port,[end.port]);
        Object.assign(jump.sandbox.credentials,jumpLogin);
      }else{
        end=await open(last,port);
        Object.assign(end.sandbox.credentials,endLogin);
      }
      await sleep(600);
      const result=await login();
      assert(result.sessionId&&result.sessionId!==firstUse.sessionId);
      await upload('Verified '+which+' restored');
      return result;
    };
    await exercise('target');
    const active=await exercise('jump');
    await route(alternate.port);
    await waitFor(async()=>{
      const current=await caps();
      return current.ok&&current.state==='blocked'&&!current.sessionId&&!jump.activeConnections;
    },'external alias change retired the old session',15000);
    await cell.probe({op:'save',file,content:'Not for another route'});
    const stale=await sdk.run('upload_files',{...base,sessionId:active.sessionId,paths:[file],requestId:randomUUID()});
    assert.equal(stale.ok,false);
    await sleep(1200);
    assert.equal(alternate.sandbox.connectionCount,0);
    assert.equal(await known(),initial);
    assert.equal(String(await end.sandbox.read('/'+file)),'Verified jump restored');
    record.alias={priorDisconnected:true,paused:true,alternateConnections:0,oldContextDenied:true,originalBytesKept:true};
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>[...servers].every(server=>!server.activeConnections),'closed two-node route');
    record.completed=new Date().toISOString();
    await report('Changed alias requires a new owner decision');
  }finally{await Promise.all([...servers].map(server=>server.close()));}
}
void execute(run);
