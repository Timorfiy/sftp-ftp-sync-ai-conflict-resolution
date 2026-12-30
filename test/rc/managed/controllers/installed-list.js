'use strict';
// Two independent Local services share the same remote folder and file name.
const {record,report,cellSetup,waitFor,write,root,choose,waitText,start}=require('./stage-run');
const {execute}=require('./installed-mcp');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));

async function run(cell){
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
