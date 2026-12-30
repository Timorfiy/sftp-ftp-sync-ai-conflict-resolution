'use strict';
const {record,report,cellSetup,waitFor,sleep,write,Installed,editor,dir,root,evidence}=require('./stage-run');
const {policy}=require('./installed-mcp');

const {signIn}=require('./installed-duration');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const startFTP=require(path.join(root,'test/fixtures/ftpServer'));
const rule=process.argv[4]||'enabled';
assert(['enabled','false','null','other'].includes(rule));
const configured=rule==='enabled';
const mask=configured?'**/*.txt':rule==='false'?false:rule==='other'?'**/*.php':null;
const trials=['occupied','refused','missing','normal','lost','afterstop'];
const cell=new Installed(editor,dir);
const clientText=name=>'saved local bytes '+name+'\n';
const baseText=name=>'previous server '+name+'\n';
const before=name=>name+'-old.txt',after=name=>name+'-next.txt';
const remote=name=>'/site/'+name;
async function rename(name){
 const moved=await cell.probe({op:'renameSynthetic',old:before(name),next:after(name)});
 assert(moved&&await fs.readFile(path.join(cell.workspace,after(name)),'utf8')===clientText(name));
}
async function run(){
 record.case='T42 '+rule;
 const server=await startFTP();
 try{
   const sb=server.sandbox;
   await cellSetup(cell);
   await sb.mkdir('/site');
   for(const name of trials){
     await fs.writeFile(path.join(cell.workspace,before(name)),clientText(name));
     if(name!=='missing')await sb.seed(remote(before(name)),baseText(name));
   }
   await sb.seed(remote(after('occupied')),'different occupant');
   sb.denyWrite(remote(after('refused')));
   await fs.mkdir(path.dirname(cell.configFile));
   await write(cell.configFile,{protocol:'ftp',name:'Rename cases',host:'127.0.0.1',port:server.port,
      username:'test',password:'test',remotePath:'/site',watcher:{files:mask,autoUpload:true,autoRename:true,autoDelete:false},
      uploadOnSave:false,conflictCheck:false,backup:{enabled:false}});
   record.installation=await cell.launch();
   await cell.descriptor();
   const client=await cell.mcp();
   const ws=(await client.run('conflicts_workspaces',{})).workspaces[0];
   assert(ws.connections.length===1);
   const id=ws.connections[0].connectionId;
   const caps=()=>client.run('get_capabilities',{workspace:ws.bucket,connectionId:id});
   await policy(cell,'Disabled','No Files',id);
   const state=await caps();
   assert.equal(state.state,'disabled');
   assert.equal(state.connectionMode,'automatic');
   assert.equal(sb.connectionCount,0);
   record.automations=state.automation;
   await report('Active watcher mode '+rule);
   const outcomes=record.outcomes={};
   const read=name=>sb.read(remote(name)).then(r=>r.toString(),()=>undefined);
   const stores=name=>sb.operations.filter(row=>row.operation==='STOR'&&row.target===remote(name)).length;
   for(const name of trials){
     if(name==='afterstop') {
       await cell.command('sftpSyncAI.disconnectProject',[id]);
       assert.equal((await caps()).state,'blocked');
     }
     if(name==='lost')sb.disconnect('after-RNTO');
     const at=sb.operations.length;
     await rename(name);
     if(name!=='afterstop')await waitFor(()=>sb.operations.length>at,'FTP event for '+name,5000);
     await sleep(1450);
     const ops=sb.operations.slice(at),stor=stores(after(name));
     const from=await read(before(name)),to=await read(after(name));
     outcomes[name]={calls:ops.length,rename:ops.filter(row=>row.operation==='RNTO').length,stor,original:from===baseText(name),
       expectedMovedBytes:to===baseText(name),newUpload:to===clientText(name),occupied:to==='different occupant'};
     await report({name,...outcomes[name]});
   }
   const written=sb.operations.filter(x=>x.operation==='STOR').length;
   const count=sb.connectionCount;
   await signIn(cell,id);
   await sleep(1600);
   record.oldReplayed=sb.operations.filter(x=>x.operation==='STOR').length-written;
   record.beforeNewEvent=sb.connectionCount-count;
   await fs.writeFile(path.join(cell.workspace,'external.txt'),'external event');
   if(configured)await waitFor(()=>stores('external.txt')===1,'new external save');
   await sleep(1500);
   record.externalCount=stores('external.txt');
   record.finalStores=Object.fromEntries(trials.map(n=>[n,stores(after(n))]));
   assert.equal(record.oldReplayed,0);
   assert.equal(record.externalCount,configured?1:0);
   assert.equal(outcomes.occupied.occupied,true);
   assert.equal(outcomes.occupied.original,true);
   assert.equal(outcomes.refused.original,true);
   assert.equal(outcomes.refused.rename,1);
   assert.equal(outcomes.normal.expectedMovedBytes,true);
   assert.equal(outcomes.lost.expectedMovedBytes,true);
   assert.equal(outcomes.afterstop.original,true);
   assert.equal(outcomes.afterstop.calls,0);
   for(const name of trials)assert.equal(record.finalStores[name],name==='missing'&&configured?1:0,name+' unexpected upload count');
   if(configured)assert(outcomes.missing.newUpload);
   record.completed=new Date().toISOString();
   await report('Rename verification complete');
 } finally {await cell.close();await server.close();}
}
run().catch(e=>{record.error=e.message.slice(0,120); console.log('Failure',record.error,e.stack?.match(/installed-watcher.js:\d+/)?.[0]);process.exitCode=1;})
 .finally(async()=>{await write(evidence,record);});
