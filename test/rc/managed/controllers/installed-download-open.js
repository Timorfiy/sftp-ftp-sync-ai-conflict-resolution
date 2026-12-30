'use strict';
// Four Local contexts on separate loopback FTP fixtures. Exercise normal
// editor document-open events and count RETR on the selected server.
const {record,report,cellSetup,waitFor,sleep,write,root,ui,waitText,start,text}=require('./stage-run');
const {execute}=require('./installed-mcp');
const {setting,escape}=require('./installed-remote');
const {journal}=require('./installed-history');
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const startFTP=require(path.join(root,'test/fixtures/ftpServer'));
async function run(cell){
  record.case='T02 T10 T59 downloads on the editor open event';
  const pkg=await cellSetup(cell);
  const modes={never:false,automatic:true,review:'confirm',manual:true};
  const hosts={},definitions=[],ids={};
  const local=(context,file)=>path.join(cell.workspace,context,file);
  const fileNames={never:['disabled.txt'],automatic:['download.txt'],review:['refused.txt','accepted.txt','changed.txt'],
    manual:['offline.txt','online.txt']};
  const sent=(ctx,command)=>hosts[ctx].sandbox.operations.filter(o=>o.operation===command);
  try{
    await fs.mkdir(path.dirname(cell.configFile));
    for(const [context,downloadOnOpen] of Object.entries(modes)){
      const server=await startFTP();
      hosts[context]=server;
      await fs.mkdir(path.join(cell.workspace,context));
      await server.sandbox.mkdir('/site');
      for(const file of fileNames[context]){
        await fs.writeFile(local(context,file),'local '+file);
        await server.sandbox.seed('/site/'+file,'server '+file);
      }
      definitions.push({context,name:'Opening '+context,protocol:'ftp',host:'127.0.0.1',port:server.port,
        ...server.sandbox.credentials,remotePath:'/site',downloadOnOpen,
        uploadOnSave:false,conflictCheck:false,watcher:{files:false},backup:{enabled:false}});
    }
    await write(cell.configFile,definitions);
    record.installation=await cell.launch();
    assert.equal(record.installation.sha256,pkg.sha);
    await cell.descriptor();
    const client=await cell.mcp('launcher',true);
    const ws=(await client.run('conflicts_workspaces',{})).workspaces[0];
    const caps=context=>client.run('get_capabilities',{workspace:ws.bucket,connectionId:ids[context]});
    for(const context of Object.keys(hosts)){
      ids[context]=ws.connections.find(row=>row.name==='Opening '+context).connectionId;
      assert.equal((await caps(context)).automation.downloadOnOpen,modes[context]);
      assert.equal(hosts[context].sandbox.connectionCount,0);
    }
    await cell.command('notifications.clearAll');
    await setting(cell,ids.manual,'Connection Mode','Manual');
    assert.equal((await caps('manual')).automation.eligible,false);
    record.opened=[];
    async function open(context,file,replace,choice,change=false){
      const ftp=hosts[context];
      const count=sent(context,'RETR').length;
      await cell.command('vscode.open',[{file:context+'/'+file}]);
      if(choice) {
        await waitText(cell,'Do you want SFTP to download this file?');
        assert.equal(sent(context,'RETR').length,count);
        if(change)await fs.writeFile(local(context,file),'independent edit '+file);
        await ui(cell,choice);
      }
      const disk=()=>fs.readFile(local(context,file),'utf8');
      if(replace)await waitFor(async()=>await disk()==='server '+file,'accepted download',12000);
      await sleep(1100);
      assert.equal(await disk(),(change?'independent edit ':replace?'server ':'local ')+file);
      const transfers=sent(context,'RETR').slice(count);
      assert.deepEqual(transfers.map(op=>op.target),replace?['/site/'+file]:[]);
      if(!replace && count===0)assert.equal(ftp.sandbox.connectionCount,0);
      assert.equal(sent(context,'STOR').length,0);
      const history=await journal(cell,ids[context]);
      if(replace)assert(history.some(entry=>entry.source==='Open' && entry.status==='completed' &&
        entry.items.some(item=>item.path==='/site/'+file && item.state==='confirmed')),'Missing Open activity');
      record.opened.push({context,file,choice,change,downloads:transfers.length,connected:ftp.sandbox.connectionCount,
        diskVerified:true,opens:history.filter(entry=>entry.source==='Open').length});
      await report('Opened '+file);
    }
    await open('never','disabled.txt',false);
    await open('manual','offline.txt',false);
    await open('review','refused.txt',false,'No');
    await open('review','accepted.txt',true,'Yes');
    await open('review','changed.txt',false,'Yes',true);
    await open('automatic','download.txt',true);
    const login=await start(cell,'connectProject',ids.manual);
    await ui(cell,'Connect');
    await cell.done(login);
    await sleep(850);
    assert.equal(sent('manual','RETR').length,0);
    await open('manual','online.txt',true);
    record.labels={};
    for(const context of ['never','automatic','review']){
      const card=await start(cell,'projectAccess',ids[context]);
      const label='Download on open '+(modes[context]==='confirm'?'confirm':modes[context]?'on':'off');
      await waitText(cell,label);
      const description=await text(cell);
      assert(description.includes('Automatic file events'));
      record.labels[context]=label;
      await escape(cell);
      await cell.done(card);
    }
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>Object.values(hosts).every(server=>!server.activeConnections),'all download sessions closed');
    record.completed=new Date().toISOString();
    await report('All transfer decisions matched the settings');
  }finally{await Promise.all(Object.values(hosts).map(host=>host.close()));}
}
void execute(run);
