'use strict';
// A synthetic Local operation waits in its own approved preUpload hook. The
// trusted QA editor enters new, unsaved text during that pause. The second
// case checks a real multi-selection across two connection contexts.
const {record, report, cellSetup, waitFor, sleep, write, root, ui, waitText}=require('./stage-run');
const {execute,policy,keyFor}=require('./installed-mcp');
const {journal}=require('./installed-history');
const {randomUUID}=require('node:crypto');
const path=require('node:path');
const fs=require('node:fs/promises');
const assert=require('node:assert/strict');
const start=require(path.join(root,'test/fixtures/ftpServer'));

async function run(cell){
  record.case='T48 late editor input and T59 one activity group per target';
  await cellSetup(cell);
  const server=await start();
  const box=server.sandbox;
  const file='one/pending.txt', target='/one/pending.txt';
  const trigger=path.join(cell.root,'observed-hook'),resume=path.join(cell.root,'release-hook');
  const config=context=>({protocol:'ftp',name:'Studio '+context,context,host:'127.0.0.1',port:server.port,
    username:'test',password:'test',remotePath:'/'+context,uploadOnSave:false,conflictCheck:false,
    watcher:{files:false},backup:{enabled:false},...(context==='one'?{hooks:{preUpload:'node delay.js'}}:{})});
  const names=['one/alpha.txt','one/bravo.txt','two/charlie.txt'];
  try {
    await fs.mkdir(path.dirname(cell.configFile));
    for (const context of ['one','two']){
      await box.mkdir('/'+context);
      await fs.mkdir(path.join(cell.workspace,context));
    }
    await write(cell.configFile,[config('one'),config('two')]);
    await fs.writeFile(path.join(cell.workspace,'delay.js'),[
      "const fs=require('node:fs'),path=require('node:path');",
      "const base=process.env.SFTP_RC_ROOT;",
      "if(!base||path.join(base,'workspace').toLowerCase()!==__dirname.toLowerCase())throw Error('Wrong root');",
      "if(path.basename(process.env.SFTP_LOCAL_PATH)==='pending.txt'){",
      " fs.writeFileSync(path.join(base,'observed-hook'),'1',{flag:'wx'});",
      " const end=Date.now()+15000;",
      " const timer=setInterval(()=>{if(fs.existsSync(path.join(base,'release-hook')))clearInterval(timer);",
      "   else if(Date.now()>end)process.exit(1);},50);",
      "}"
    ].join('\n'));
    await fs.writeFile(path.join(cell.workspace,file),'saved version');
    await box.seed(target,'old server version');
    for(const n of names)await fs.writeFile(path.join(cell.workspace,n),n);
    record.installation=await cell.launch();
    await cell.descriptor();
    const sdk=await cell.mcp('launcher',true);
    const ws=(await sdk.run('conflicts_workspaces',{})).workspaces[0];
    const byName=ctx=>ws.connections.find(c=>c.name==='Studio '+ctx).connectionId;
    const one=byName('one'),two=byName('two');
    await policy(cell,'On Connect','Read and Edit',one);
    const scope=keyFor(await sdk.run('get_capabilities',{workspace:ws.bucket,connectionId:one}));
    const requestId=randomUUID();
    const pending=sdk.run('upload_files',{...scope,requestId,paths:[file],timeoutSeconds:20});
    await waitText(cell,'Trust This Action');
    await ui(cell,'Trust This Action');
    await waitFor(()=>fs.access(trigger).then(()=>true,()=>false),'pending hook');
    assert.deepEqual(await cell.probe({op:'lateLocalEdit',edit:true}),{dirty:true,retained:true});
    await fs.writeFile(resume,'1',{flag:'wx'});
    const result=await pending;
    const state=await cell.probe({op:'lateLocalEdit'});
    const row=result.files?.[0];
    record.late={terminal:result.terminal,uploaded:result.uploaded,status:row?.status,
      message:/dirty editor|unsaved editor/i.test(row?.message||''),...state,
      saved:(await fs.readFile(path.join(cell.workspace,file),'utf8'))==='saved version',
      server:(await box.read(target)).toString()==='old server version',
      stores:box.operations.filter(o=>o.operation==='STOR').length};
    await report(record.late);
    assert.deepEqual(record.late,{terminal:true,uploaded:0,status:'failed',message:true,dirty:true,
      retained:true,saved:true,server:true,stores:0});
    await cell.command('workbench.action.files.revert');
    await cell.command('notifications.clearAll');
    const before=(await journal(cell,one)).length;
    const selection=names.map(file=>({file}));
    await cell.command('sftpSyncAI.upload.file',[selection[0],selection]);
    const stores=box.operations.filter(o=>o.operation==='STOR');
    for(const name of names)assert.equal((await box.read('/'+name)).toString(),name);
    const a=(await journal(cell,one)).slice(before);
    const b=await journal(cell,two);
    record.selection={stores:stores.length,one:a.length,two:b.length,
      commonBatch:!!a[0]?.batchId&&a[0].batchId===b[0]?.batchId,
      confirmed:[...a,...b].flatMap(e=>e.items.filter(item=>item.state==='confirmed')).length};
    await report(record.selection);
    assert.deepEqual(record.selection,{stores:3,one:1,two:1,commonBatch:true,confirmed:3});
    assert([...a,...b].every(e=>e.status==='completed' && e.source==='User'));
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>!server.activeConnections,'close selected sites');
    await sleep(600);
    assert.equal(box.operations.filter(o=>o.operation==='STOR').length,3);
    record.completed=new Date().toISOString();
    await report('Closed both contexts without replay');
  } finally {
    await fs.writeFile(resume,'1').catch(()=>undefined);
    await server.close();
  }
}
void execute(run);
