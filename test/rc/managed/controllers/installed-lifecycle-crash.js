'use strict';
// A separate disposable VS Code process. Do not pass an editor profile.
// No raw credentials, messages or request payloads go into the evidence.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks');
const {randomUUID}=require('node:crypto');
const {Installed,root,write,waitFor,sleep,sha256,resource}=require('./harness');
const {ui,waitText,choose,enter,start}=require('./stage-run');
const {policy}=require('./installed-mcp');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));
const stage=process.argv[2]||'rc';
assert(/^[a-z0-9-]+$/.test(stage));
const label='lifecycle-crash-'+randomUUID();
const dir=path.join(__dirname,'filelab',label);
const record={stage,started:new Date().toISOString(),checks:[]};
const log=path.join(dir,'audit.json');
const cell=new Installed('vscode',path.join(dir,'editor'));
const now=()=>performance.now();

async function main() {
  const pkg=path.join(__dirname,'builds',stage,'sftp-sync-ai-1.0.0.vsix');
  const candidate=await resource(pkg,sha256(await fs.readFile(pkg)),'1.0.0');
  await fs.mkdir(dir);
  await fs.mkdir(path.join(dir,'temp'));
  for(const key of ['TEMP','TMP','TMPDIR'])process.env[key]=path.join(dir,'temp');
  const fixture=await ftp(),sb=fixture.sandbox;
  sb.credentials.password=randomUUID();
  let hold,client,base,id;
  const original=fs.writeFile;
  const stores=()=>sb.operations.filter(row=>row.operation==='STOR').map(row=>row.target);
  const mark=async step=>{record.checks.push({step,stores:stores(),sessions:fixture.activeConnections,
    logins:sb.connectionCount});await write(log,record);};
  const discover=async()=>{
    await cell.descriptor();
    client=await cell.mcp('launcher',true);
    const [scope]=(await client.run('conflicts_workspaces',{})).workspaces;
    const connectionId=scope.connections[0].connectionId;
    if(id)assert.equal(connectionId,id);
    id=connectionId;
    base={workspace:scope.bucket,connectionId:id};
  };
  const capabilities=()=>client.run('get_capabilities',base);
  async function login(save) {
    const job=await start(cell,'connectProject',id);
    await ui(cell,'Connect');
    if(save) {
      await waitText(cell,'Enter your password');
      await enter(cell,sb.credentials.password);
      await choose(cell,'Save in Secret Storage');
    }
    await waitFor(async()=>{
      if(!save && (await cell.cdp.text()).includes('Enter your password'))throw Error('Missing fixture secret.');
      const result=await cell.probe({op:'job',id:job.id});
      if(result.status==='pending')return false;
      assert.equal(result.status,'done');
      return true;
    },'connected',18000);
    const caps=await capabilities();
    assert.equal(caps.state,'granted');
    assert(caps.sessionId);
    return {...base,sessionId:caps.sessionId};
  }
  async function offline(tag) {
    const caps=await capabilities(),logins=sb.connectionCount,count=stores().length;
    assert.equal(caps.connectionMode,'manual');
    assert.equal(caps.state,'disconnected');
    assert(!caps.sessionId);
    assert((await client.run('get_documentation',{})).ok);
    const denied=await client.run('upload_files',{...base,requestId:randomUUID(),paths:['offline.txt']});
    assert.equal(denied.error.code,'session_required');
    await cell.probe({op:'save',file:'offline.txt',content:tag});
    await fs.writeFile(path.join(cell.workspace,tag+'.watch'),'watch '+tag);
    await sleep(900);
    assert.equal(sb.connectionCount,logins);
    assert.equal(stores().length,count);
    assert(!fixture.activeConnections);
    await mark(tag);
  }
  async function journal(requestId) {
    const dir=path.join(cell.storage,'access-v1','activity',id);
    for(const entry of await fs.readdir(dir)) {
      if(!entry.endsWith('.record'))continue;
      const body=await fs.readFile(path.join(dir,entry),'utf8');
      assert.equal(sha256(Buffer.from(body.slice(65))),body.slice(0,64));
      const data=JSON.parse(body.slice(65));
      if(data.requestId===requestId)return {status:data.status,states:data.items.map(row=>row.state)};
    }
  }
  try {
    await cell.prepare(candidate);
    await mark('installed');
    await sb.mkdir('/site');
    await fs.mkdir(path.dirname(cell.configFile));
    await write(cell.configFile,{name:'Loss check',host:'127.0.0.1',port:fixture.port,protocol:'ftp',
      username:sb.credentials.username,password:'prompt',remotePath:'/site',uploadOnSave:true,
      watcher:{files:'**/*.watch',autoUpload:true},connectTimeout:45000,conflictCheck:false,backup:{enabled:false}});
    const configHash=sha256(await fs.readFile(cell.configFile));
    for(const file of ['offline.txt','first.txt','cut.txt','after.txt'])await fs.writeFile(path.join(cell.workspace,file),file);
    record.initial=await cell.launch();
    assert(record.initial.trust && record.initial.trustEnabled && record.initial.isolated && record.initial.storageIsolated);
    await discover();
    await mark('startup');
    const settings=await start(cell,'projectSettings',id);
    await choose(cell,'Connection Mode');
    await choose(cell,'Manual');
    await cell.done(settings);
    await mark('manual');
    await policy(cell,'On Connect','Read and Edit',id);
    await mark('permissions');
    await offline('cold');
    const first=await login(true);
    await mark('saved in isolated SecretStorage');
    assert.equal((await client.run('upload_files',{...first,requestId:randomUUID(),paths:['first.txt']})).uploaded,1);
    assert.equal((await sb.read('/site/first.txt')).toString(),'first.txt');
    await sleep(5500);
    const loss=now();
    await fixture.disconnectClients();
    await waitFor(async()=> (await capabilities()).state==='disconnected','network loss',5000);
    record.lossObservedByMcpMs=now()-loss;
    await offline('network-loss');
    const live=await login(false);
    assert.notEqual(live.sessionId,first.sessionId);
    await mark('explicit saved login');
    let release;
    const blocked=new Promise(done=>{release=done;});
    hold={release};
    const destination=sb.resolve('/site/cut.txt').localPath;
    // The test FTP fixture has finished the actual STOR. Delay the fixture's
    // 226 reply, leaving all other writes and every process unaffected.
    fs.writeFile=async(name,...args)=>{
      const result=await original(name,...args);
      if(name===destination && !hold.reached){hold.reached=true;await blocked;}
      return result;
    };
    const requestId=randomUUID();
    const pending=client.run('upload_files',{...live,requestId,paths:['cut.txt']}).then(
      result=>!!result.uploaded,()=>false);
    await waitFor(()=>hold.reached,'pending upload',13000);
    record.beforeCrash=await journal(requestId);
    assert.deepEqual(record.beforeCrash,{status:'pending',states:['sending']});
    assert.equal((await sb.read('/site/cut.txt')).toString(),'cut.txt');
    await mark('sent without acknowledgement');
    const crash=now();
    const socketGone=waitFor(()=>!fixture.activeConnections,'owned FTP socket released',12000).then(()=>now()-crash);
    await cell.closeEditor();
    record.editorExitMs=now()-crash;
    record.releasedByServerMs=await socketGone;
    hold.release();
    fs.writeFile=original;
    assert.equal(await pending,false);
    for(const client of cell.clients)await client.close().catch(()=>{});
    cell.clients=[];
    await mark('owned editor process closed');
    await sleep(850);
    const restarted=now();
    record.restart=await cell.launch();
    record.restartMs=now()-restarted;
    assert.equal(record.restart.sha256,record.initial.sha256);
    assert(record.restart.trust && record.restart.trustEnabled && record.restart.isolated && record.restart.storageIsolated);
    await discover();
    record.recovered=await journal(requestId);
    assert.deepEqual(record.recovered,{status:'unknown',states:['unknown']});
    await offline('restarted');
    const current=await login(false);
    assert.notEqual(current.sessionId,live.sessionId);
    const repeated=await client.run('upload_files',{...current,requestId,paths:['cut.txt']});
    assert.equal(repeated.error.code,'verification_required');
    record.repeat=repeated.error.code;
    assert.equal((await client.run('upload_files',{...current,requestId:randomUUID(),paths:['after.txt']})).uploaded,1);
    assert.equal((await sb.read('/site/after.txt')).toString(),'after.txt');
    assert.deepEqual(stores(),['/site/first.txt','/site/cut.txt','/site/after.txt']);
    assert.equal(sha256(await fs.readFile(cell.configFile)),configHash);
    record.settingsUnchanged=true;
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>fixture.activeConnections===0,'disconnect',8000);
    await mark('clean');
    record.verified=true;
  } finally {
    hold?.release();
    fs.writeFile=original;
    await fixture.close();
    await cell.close();
    record.closed=!cell.process;
    record.finished=new Date().toISOString();
    await write(log,record);
  }
}
console.log(label);
main().then(()=>console.log('Verified and closed.')).catch(error=>{
  console.log('Isolated test failed at',record.checks.at(-1)?.step,error.code||error.name,error.stack?.split('\n').filter(line=>line.includes('installed-lifecycle-crash.js')).at(0));
  process.exitCode=1;
});
