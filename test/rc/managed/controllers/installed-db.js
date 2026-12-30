'use strict';
const {record,report,cellSetup,waitFor,sleep,write,lab,start,screenshot,ui,text,choose}=require('./stage-run');
const {execute,policy,connect,keyFor,login}=require('./installed-mcp');
const {input,setting}=require('./installed-remote');
const {cli}=require('./installed-cli');
const {openThroughTunnel}=require('./dbclient/client.cjs');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const net=require('node:net');
function localMysql(sql){
  // Read only from this run's labelled Docker fixture. The password stays
  // inside the disposable container. Never output rows or error bodies.
  assert(/^SELECT\s+[\w\W]{1,2048}$/i.test(sql) && !sql.includes(';'));
  const name=lab.read().id+'-db';
  assert(/^synclab-[a-f0-9]{12}-db$/.test(name));
  assert.equal(lab.docker('inspect','--format','{{index .Config.Labels "synclab"}}',name),lab.read().id);
  return lab.docker('exec',name,'sh','-c','MYSQL_PWD="$(cat /lab/root)" exec mysql --batch --skip-column-names -uroot synclab -e "$1"','fixture',sql);
}
async function secretInput(cell,label,value){
 if(cell.cdp)await waitFor(async()=>!!await cell.cdp.evaluate("!!document.querySelector('.quick-input-widget input[type=password]')"),'protected password entry',8000);
 else await waitFor(async()=>(await cell.native()).some(n=>n.protected),'protected password entry',12000);
 await input(cell,label,value,true);
}
async function addDatabase(cell,id,alias='Inventory',role='writer',mode='Full Access'){
 const spec=lab.db(role);
 const job=await start(cell,'manageDatabaseConnections',id);
 await choose(cell,'New Database Connection');
 await input(cell,'Database alias',alias);
 await input(cell,'MySQL host as seen by SSH',spec.host);
 await input(cell,'TCP port',String(spec.port));
 await input(cell,'Default schema',spec.database);
 await input(cell,'MySQL username',spec.user);
 await input(cell,'CA certificate path',lab.file('ssh','ca.pem'));
 await secretInput(cell,'Database password',spec.password);
 await choose(cell,mode);
 await screenshot(cell,'db-apply-'+mode.replace(/\s+/g,'-'));
 await ui(cell,'Save Database');
 await cell.done(job);
 await sleep(250);
 const bindings=path.join(cell.storage,'access-v1','bindings');
 for(const name of await fs.readdir(bindings)) {
   const bytes=await fs.readFile(path.join(bindings,name));
   assert(!bytes.includes(Buffer.from(spec.password)),'A private binding contained a password');
 }
 await report('Saved database binding');
}
async function changeDbPolicy(cell,id,mode='Disabled',alias='Inventory'){
 const job=await start(cell,'manageDatabaseConnections',id);
 await choose(cell,alias);
 await choose(cell,'AI Access Policy');
 await choose(cell,mode);
 await ui(cell,'Apply Policy');
 await cell.done(job);
}
async function testDb(cell,id,alias='Inventory'){
 const job=await start(cell,'manageDatabaseConnections',id);
 await choose(cell,alias);
 await choose(cell,'Test Connection');
 await ui(cell,'Test Database');
 await cell.done(job);
}
async function startTunnel(cell,id,name='Account report',remember=false,saved=false){
 const job=await start(cell,'startSshTunnel',id);
 await choose(cell,saved?name:'New Tunnel');
 if(saved)await choose(cell,'Start Tunnel');
 if(!saved) {
   await input(cell,'Tunnel name',name);
   await input(cell,'Destination host as seen by SSH','mysql.test');
   await input(cell,'TCP port','3306');
   await choose(cell,'127.0.0.1');
   await input(cell,'TCP port','0');
 }
 await ui(cell,saved?'Start Tunnel':remember?'Save and Start':'Start Once');
 await cell.done(job);
 const port=await waitFor(async()=>{
  const visible=await text(cell);
  const match=visible.match(/Listening on 127\.0\.0\.1:(\d{4,5})/g)?.map(v=>Number(v.split(':')[1])).filter(p=>p>=1024&&!Object.values(lab.read().ports).includes(p));
  return match?.at(-1);
 },'actual ephemeral port',10000);
 assert(port>=1024&&port<65536);
 await screenshot(cell,'tunnel-live');
 return port;
}
async function stopTunnel(cell,id){
 const job=await start(cell,'stopSshTunnel',id);
 await ui(cell,'Stop Tunnel');
 await cell.done(job);
}
async function deniedPort(port) {
 return new Promise((resolve,reject)=>{
  const conn=net.createConnection({host:'127.0.0.1',port});
  const done=ok=>{conn.destroy(); resolve(ok);};
  conn.setTimeout(3000,()=>done(false));
  conn.once('connect',()=>done(false));
  conn.once('error',e=>done(e.code==='ECONNREFUSED'));
 });
}
async function runDBeaver(cell,id,client,base,key,db,peer){
 const port=await startTunnel(cell,id);
 record.tunnel={port:port>1024,loopback:true};
 await report('Personal forwarding active');
 const c=await openThroughTunnel(port);
 try {
   record.dbeaver=c.history;
   await report('External MySQL client verified');
   const clients=[client,peer];
   const sql=agent=>agent.run('db_query',{...key,databaseId:db.databaseId,requestId:randomUUID(),sql:'SELECT 6 * 7'});
   const terminals=(await cell.probe({op:'counts'})).terminals;
   for(const agent of clients)assert.equal(Number((await sql(agent)).result.rows[0][0]),42);
   await cell.command('sftpSyncAI.revokeAiAccess',[id]);
   for(const agent of clients)assert.equal((await sql(agent)).error?.code,'session_revoked');
   assert.equal(await c.select(),42);
   assert.equal((await cell.probe({op:'counts'})).terminals,terminals);
   record.tunnel.revokedClients=clients.length;
   record.tunnel.retainedTerminals=terminals;
   record.tunnel.afterRevoke=true;
   await c.beginSleep();
   assert(/^\d+$/.test(String(c.connectionId)));
   const running="SELECT COUNT(*) FROM information_schema.processlist WHERE id="+c.connectionId+" AND command='Query' AND info LIKE '%SLEEP%'";
   await waitFor(async()=>localMysql(running)==='1','DBeaver query in flight',12500);
   record.tunnel.activeQuery=true;
   await stopTunnel(cell,id);
   await c.expectInterrupted();
   assert(await deniedPort(port),'Port still accepts clients');
   record.tunnel.stopClosedClient=true;
   await report('External connection interrupted, port closed');
 } finally {await c.terminate();}
 const grant=await start(cell,'grantAiAccess',id);
 await ui(cell,'Grant Access');
 await cell.done(grant);
 const next=keyFor(await client.run('get_capabilities',base));
 assert(next.sessionId&&next.sessionId!==key.sessionId);
 return next;
}
async function checkDatabase(client,second,key,db){
 const query=(target,sql,extra={})=>target.run('db_query',{...key,sql,databaseId:db.databaseId,requestId:randomUUID(),...extra});
 const tx=(target,action,transactionId)=>target.run('db_transaction',{...key,databaseId:db.databaseId,action,transactionId,requestId:randomUUID()});
 const id=3000000+require('node:crypto').randomInt(900000);
 const check=()=>Number(localMysql('SELECT COUNT(*) FROM cells WHERE id IN ('+id+','+(id+1)+')'));
 assert.equal(check(),0);
 const requestId=randomUUID();
 const sql='INSERT INTO cells (id,score,label) VALUES (?,11,?),(?,12,?)';
 const values=[id,'synthetic',id+1,'second'];
 try {
   const begin=await tx(client,'begin');
   if (!begin.ok)throw Error('Database begin failed '+begin.error?.code);
   const {transactionId}=begin.result;
   assert.equal(begin.result.transactionState,'active');
   const [a,b]=await Promise.all([query(client,sql,{requestId,values,transactionId}),query(client,sql,{requestId,values,transactionId,timeoutSeconds:4})]);
   assert.equal(a.operationId,b.operationId);
   assert.equal(a.result.affectedRows,2);
   assert.equal(check(),0);
   const foreign=await tx(second,'commit',transactionId);
   assert.equal(foreign.ok,false);
   const finish=await tx(client,'commit',transactionId);
   assert.equal(finish.result.transactionState,'committed');
   assert.equal(check(),2);
   record.commit={affected:a.result.affectedRows,otherClient:foreign.error.code,verified:true,duplicateSameOperation:true};
   const next=await tx(second,'begin');
   const tid=next.result.transactionId;
   const update=await query(second,'UPDATE cells SET score=score+20 WHERE id IN (?,?)',{values:[id,id+1],transactionId:tid});
   assert.equal(update.result.affectedRows,2);
   const rollback=await tx(second,'rollback',tid);
   assert.equal(rollback.result.transactionState,'rolledBack');
   assert.equal(Number(localMysql('SELECT SUM(score) FROM cells WHERE id IN ('+id+','+(id+1)+')')),23);
   record.rollback={affected:2,verified:true};
   const results=await query(client,'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<57) SELECT n FROM seq ORDER BY n');
   assert.equal(results.result.rowCount,50);
   const arg={...key,operationId:results.operationId,cursor:results.result.cursor};
   const refused=await second.run('db_wait',arg);
   assert.equal(refused.error.code,'not_owned');
   const page=await client.run('db_wait',arg);
   assert.equal(page.result.rowCount,7);
   record.pages={rows:[50,7],refused:refused.error.code};
 } finally {
   if(check()) {
     const deleted=await query(client,'DELETE FROM cells WHERE id IN (?,?)',{values:[id,id+1]});
     assert.equal(deleted.ok,true);
     assert.equal(check(),0);
   }
 }
}
async function run(cell){
 await cellSetup(cell);
 await fs.mkdir(path.dirname(cell.configFile));
 await write(cell.configFile,login());
 record.installation=await cell.launch();
 await cell.descriptor();
 const client=await cell.mcp('launcher',true),second=await cell.mcp('external');
 const ws=(await client.run('conflicts_workspaces',{})).workspaces[0];
 const id=ws.connections[0].connectionId;
 const base={workspace:ws.bucket,connectionId:id};
 await report('Installed');
 await setting(cell,id,'Environment','DEV');
 await connect(cell,'full',id);
 if(cell.cdp)await cli(cell,id);
 await addDatabase(cell,id);
 await testDb(cell,id);
 await policy(cell,'On Connect','No Files',id);
 const caps=await client.run('get_capabilities',base);
 let key=keyFor(caps);
 assert.equal(caps.sshCommands,'disabled');
 const list=await client.run('db_list',key);
 const db=list.databases.find(row=>row.alias==='Inventory');
 assert(db&&db.policy==='fullAccess','Missing alias');
 assert(!JSON.stringify(list).includes('mysql.test'));
 assert.equal((await client.run('ssh_actions',key)).error?.code,'ssh_disabled');
 const select=await client.run('db_query',{...key,databaseId:db.databaseId,requestId:randomUUID(),sql:'SELECT 42'});
 if(!select.ok)throw Error('Query failed '+select.error?.code);
 assert.equal(Number(select.result.rows[0][0]),42);
 record.sshDenied=true;
 await report('Database only, without listener or PTY');
 if(cell.cdp)key=await runDBeaver(cell,id,client,base,key,db,second);
 await checkDatabase(client,second,key,db);
 await changeDbPolicy(cell,id);
 assert.equal((await client.run('db_query',{...key,databaseId:db.databaseId,requestId:randomUUID(),sql:'SELECT 7'})).error?.code,'db_disabled');
 record.disabled=true;
 await cell.command('sftpSyncAI.emergencyDisconnect');
 record.completed=new Date().toISOString();
 await report('Database completed');
}
if(require.main===module)void execute(run);
module.exports={addDatabase,changeDbPolicy,testDb,startTunnel,stopTunnel,runDBeaver,checkDatabase,deniedPort,localMysql};
