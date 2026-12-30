'use strict';
// Two independent Local services share the same remote folder and file name.
const {record,report,cellSetup,waitFor,sleep,write,root,choose,text,waitText,start}=require('./stage-run');
const {execute,policy}=require('./installed-mcp');
const {escape}=require('./installed-remote');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));

async function anonymousRoot(cell){
  record.case='T43 T47 anonymous relative root and personal download after AI revocation';
  const candidate=await cellSetup(cell);
  const server=await ftp();
  const name='chosen-file.txt',file=path.join(cell.workspace,name);
  const count=()=>server.sandbox.operations.filter(o=>o.operation==='RETR').length;
  try{
    await fs.mkdir(path.dirname(cell.configFile));
    await write(cell.configFile,{protocol:'ftp',host:'127.0.0.1',port:server.port,
      ...server.sandbox.credentials,remotePath:'.',uploadOnSave:false,downloadOnOpen:false,
      conflictCheck:false,watcher:{files:false},backup:{enabled:false}});
    await fs.writeFile(file,'local original');
    await server.sandbox.seed('/'+name,'chosen bytes');
    record.installation=await cell.launch();
    assert.equal(record.installation.sha256,candidate.sha);
    await cell.descriptor();
    const client=await cell.mcp('launcher',true);
    const ws=(await client.run('conflicts_workspaces',{})).workspaces[0];
    const id=ws.connections[0].connectionId;
    await policy(cell,'On Connect','Read and Search',id);
    const caps=()=>client.run('get_capabilities',{workspace:ws.bucket,connectionId:id});
    // The local filename is already visible in Explorer. Wait for a row
    // unique to the actual picker before sending Escape or revoking access.
    const picker=async action=>{
      const visit=await start(cell,action);
      await waitText(cell,'choose current folder');
      await sleep(350);
      await report('Opened file choices for '+action);
      return visit;
    };
    for(const action of ['list','listAll']){
      const visit=await picker(action);
      await escape(cell);
      await waitFor(async()=>!(await text(cell)).includes('choose current folder'),'dismiss the file list');
      await cell.done(visit);
      assert.equal(count(),0);
      assert.equal(await fs.readFile(file,'utf8'),'local original');
      await report('Cancelled '+action+' without any transfer');
    }
    record.cancelledWithoutReads=2;
    const visit=await picker('list');
    assert.equal((await caps()).state,'granted');
    await cell.command('sftpSyncAI.revokeAiAccess',[id]);
    assert.equal((await caps()).state,'revoked');
    await choose(cell,name);
    await cell.done(visit);
    assert.equal(count(),1);
    assert.equal(await fs.readFile(file,'utf8'),'chosen bytes');
    assert.equal((await caps()).state,'revoked');
    record.personalReads=count();
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>!server.activeConnections,'close anonymous root session');
    record.completed=new Date().toISOString();
    await report('Both cancellations and the personal download were verified');
  }finally{await server.close();}
}

async function run(cell){
  if(process.argv[4]==='root')return anonymousRoot(cell);
  record.case='T41 T43 T44 List selection across Local services with the same remote path';
  const candidate=await cellSetup(cell);
  const boxes=[];
  const file=(site,name)=>path.join(cell.workspace,site,name);
  const read=(site,name)=>fs.readFile(file(site,name),'utf8');
  try{
    await fs.mkdir(path.dirname(cell.configFile));
    const config=[];
    for(const site of ['North','South']){
      const server=await ftp();
      boxes.push(server);
      await fs.mkdir(path.join(cell.workspace,site));
      for(const name of ['same.txt',site+'.txt','active.txt']){
        await fs.writeFile(file(site,name),'original');
        await server.sandbox.seed('/site/'+name,site+' '+name);
      }
      config.push({name:'Catalogue '+site,context:site,protocol:'ftp',host:'127.0.0.1',
        port:server.port,...server.sandbox.credentials,remotePath:'/site',
        uploadOnSave:false,downloadOnOpen:false,conflictCheck:false,watcher:{files:false},backup:{enabled:false}});
    }
    await write(cell.configFile,config);
    record.installation=await cell.launch();
    assert.equal(record.installation.sha256,candidate.sha);
    const job=await start(cell,'list');
    await choose(cell,'Catalogue North');
    await waitText(cell,'North.txt');
    await choose(cell,'..');
    await choose(cell,'Catalogue South');
    await waitText(cell,'South.txt');
    await choose(cell,'same.txt');
    await cell.done(job);
    assert.equal(await read('North','same.txt'),'original');
    assert.equal(await read('South','same.txt'),'South same.txt');
    await report('Back and a different service kept the chosen destination');
    const all=await start(cell,'listAll');
    await choose(cell,'Catalogue North');
    await choose(cell,'same.txt');
    await cell.done(all);
    assert.equal(await read('North','same.txt'),'North same.txt');
    await cell.command('vscode.open',[{file:'South/same.txt'}]);
    const active=await start(cell,'listActiveFolder');
    await choose(cell,'active.txt');
    await cell.done(active);
    assert.equal(await read('South','active.txt'),'South active.txt');
    assert.equal(await read('North','active.txt'),'original');
    record.transfers=boxes.map(server=>server.sandbox.operations
      .filter(o=>['RETR','STOR','DELE'].includes(o.operation)).map(o=>o.operation+' '+o.target));
    assert.deepEqual(record.transfers,[['RETR /site/same.txt'],['RETR /site/same.txt','RETR /site/active.txt']]);
    // The active editor belongs to South. The explicit project choice wins.
    const project=await start(cell,'upload.project');
    await choose(cell,'Catalogue North');
    await cell.done(project);
    record.projectUploads=boxes.map(server=>server.sandbox.operations
      .filter(o=>o.operation==='STOR').map(o=>o.target).sort());
    assert.deepEqual(record.projectUploads,[['/site/North.txt','/site/active.txt','/site/same.txt'],[]]);
    assert.equal(String(await boxes[0].sandbox.read('/site/active.txt')),'original');
    assert.equal(String(await boxes[1].sandbox.read('/site/active.txt')),'South active.txt');
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>boxes.every(server=>!server.activeConnections),'close picker transports');
    record.completed=new Date().toISOString();
    await report('Three downloads and a project selection with verified bytes on the selected sites');
  }finally{await Promise.all(boxes.map(server=>server.close()));}
}
void execute(run);
