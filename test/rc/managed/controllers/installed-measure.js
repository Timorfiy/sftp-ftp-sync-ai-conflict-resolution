const {Installed,write,root,waitFor,sleep,sha256}=require('./harness');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const net = require('node:net');
const startFTP=require(path.join(root,'test/fixtures/ftpServer'));
const {dir,evidence,record,cellSetup,ui,choose,start,editor}=require('./stage-run');
const {policy,keyFor}=require('./installed-mcp');
record.measurement='Local FTP';
const {workingSet,summary,profile}=require('./baseline-run');
async function main(){
 const cell=new Installed(editor,dir,{trust:!process.argv.includes('disableTrust'),restricted:process.argv.includes('restricted')});

 const report=async msg=>{await write(evidence,record);console.log(new Date().toISOString(),msg);};
 let ftp;
 const sockets=[];
 const raw=net.createServer;
 net.createServer=(...args)=>{const s=raw(...args);s.on('connection',conn=>sockets.push(conn));return s;};
 const counts=()=>sockets.reduce((v,s)=>[v[0]+s.bytesRead,v[1]+s.bytesWritten],[0,0]);
 try {
   await cellSetup(cell);
   ftp=await startFTP();
   const sb=ftp.sandbox;
   const stamps=[];
   const note=sb.noteOperation;
   sb.noteOperation=(...args)=>{stamps.push(performance.now());return note(...args);};
   for (const ctx of ['one','two']){
     await fs.mkdir(path.join(cell.workspace,ctx));
     await fs.writeFile(path.join(cell.workspace,ctx,'save.txt'),'seed');
     for(const p of ['DEV','PROD','base']) await sb.mkdir('/'+ctx+'/'+p);
   }
   await fs.mkdir(path.dirname(cell.configFile));
   await write(cell.configFile,[profile(ftp.port,'one','DEV'),profile(ftp.port,'two','PROD')]);
   record.configHash=sha256(await fs.readFile(cell.configFile));
   record.installation=await cell.launch();
   await report(record.installation);
   await sleep(1200);
   cell.info=await cell.probe({op:'info'});
   record.installation=cell.audit();
   await report('activated');
   if (!cell.info.trust) {
     record.trustText=(await cell.cdp.text()).split('\n').filter(l=>/trust|restricted mode/i.test(l)).slice(0,8);
     record.restrictedConnections=sb.connectionCount;
     if(!cell.opts.restricted) throw Error('Workspace not explicitly trusted');
     return;
   }
   record.preflight=sb.connectionCount;
   const descriptor=await cell.descriptor();
   record.externalKeys=Object.keys(descriptor);
   const sdk=await cell.mcp();
   const pin=await cell.mcp('external',true);
   const ws=(await sdk.run('conflicts_workspaces',{})).workspaces[0];
   const workspace=ws.bucket;
   const byName=ctx=>ws.connections.find(c=>c.name==='Site '+ctx).connectionId;
   const id=byName('one');
   for(const name of ['one','two']){
     const job=await start(cell,'projectAccess',byName(name));
     await choose(cell,'Confirm Destination');
     await ui(cell,'Confirm Destination');
     await cell.done(job);
   }
   await policy(cell,'On Connect','Read and Edit',id);
   const capabilities=()=>sdk.run('get_capabilities',{workspace,connectionId:id});
   const initial=await capabilities();
   assert.equal(initial.state,'readyToConnect');
   assert.equal(initial.automation.uploadOnSave,true);
   assert.equal(sb.connectionCount,0);
   record.configuredState=initial.state;
   record.destinations={};
   for(const ctx of ['one','two']) {
     for(const kind of ['save','watcher']){
       const name=kind==='save'?'save.txt':'auto.watch';
       const file=ctx+'/'+name;
       const start=sb.operations.length;
       if(kind==='save') await cell.probe({op:'save',file,content:'changed '+ctx});
       else await fs.writeFile(path.join(cell.workspace,file),'external '+ctx);
       const match=await waitFor(()=>sb.operations.slice(start).find(op=>op.operation==='STOR'&&op.target.endsWith(name)),kind+' '+ctx,12000).catch(()=>null);
       record.destinations[kind+'-'+ctx]=match?.target??'no transfer';
       if(match) await waitFor(async()=> (await sb.read(match.target).catch(()=>Buffer.alloc(0))).equals(await fs.readFile(path.join(cell.workspace,file))),'matching bytes');
       await sleep(450);
     }
   }
   await report(record.destinations);
   const file='one/measure.bin';
   record.measure=[];
   const pids=[cell.info.pid,sdk.transport.pid];
   record.processMemoryBegin=await workingSet(pids);
   for(const [kind,size,count] of [['cold',10240,20],['warm',10240,20],['warm',102400,20],['warm',1048576,20],['warm',33554432,20]]){
     const rows=[],timeline=[];
     const buf=Buffer.alloc(size,0x68);
     for(let i=0;i<count;i++){
       if(kind==='cold'){await ftp.disconnectClients(); await sleep(100);}
       buf.writeUInt32LE(i,0);
       await fs.writeFile(path.join(cell.workspace,file),buf);
       const active=await capabilities();
       const key=keyFor(active);
       assert.equal(active.profile,'DEV');
       assert(key.sessionId);
       const requestId=require('node:crypto').randomUUID();
       const before=counts(), calls=sb.operations.length, connections=sb.connectionCount;
       const t=performance.now();
       const first=await sdk.run('upload_files',{...key,requestId,paths:[file],timeoutSeconds:10});
       const firstMs=performance.now()-t;
       let res=first;
       while(!res.terminal)res=await sdk.run('uploads_wait',{...key,operationId:first.operationId,timeoutSeconds:10});
       const duration=performance.now()-t;
       const after=counts(),ops=sb.operations.slice(calls);
       const stores=ops.filter(o=>o.operation==='STOR');
       if(res.uploaded!==1){record.failure={status:res.status,error:res.error?.code,files:res.files?.map(f=>f.status)};throw Error('Missing publication');}
       assert.equal(stores.length,1);
       assert.equal(stores[0].target,'/one/DEV/measure.bin');
       assert.equal(ops.filter(o=>o.operation==='RETR').length,0);
       record.lastCommands=ops.map(o=>o.operation);
       timeline.push({times:stamps.slice(calls).map(v=>+(v-t).toFixed(2)),commands:ops.map(o=>o.operation),elapsed:+duration.toFixed(2)});
       assert(buf.equals(await sb.read(stores[0].target)));
       rows.push({durationMs:+duration.toFixed(2),firstMs:+firstMs.toFixed(2),calls:ops.length,
        reads:ops.filter(o=>o.operation==='RETR').length,stores:stores.length,networkIn:after[0]-before[0],networkOut:after[1]-before[1],connections:sb.connectionCount-connections});
     }
     const stats=Object.fromEntries(Object.keys(rows[0]).map(k=>[k,summary(rows.map(r=>r[k]))]));
     record.measure.push({kind,size,stats,rows,timeline,workingSet:await workingSet(pids)});
     await report({kind,size,duration:stats.durationMs});
   }
   record.configUnchanged=record.configHash===sha256(await fs.readFile(cell.configFile));
   const current=keyFor(await capabilities());
   const last=await sdk.run('upload_files',{...current,requestId:require('node:crypto').randomUUID(),paths:['one/save.txt']});
   record.crossClient=(await pin.run('uploads_wait',{...current,operationId:last.operationId})).error?.code;
   assert.equal(record.crossClient,'not_owned');
   record.filesBeforeClose=(await fs.readdir(cell.storage,{recursive:true})).reduce((acc,file)=>{
     const ext=path.extname(file)||'other';acc[ext]=(acc[ext]||0)+1;return acc;},{});
   record.completed=new Date().toISOString();
   await report('complete');
 } catch(e) {
   record.error=String(e.message).split('\n')[0].slice(0,160);
   if(cell.cdp)await cell.cdp.screenshot(path.join(dir,'failure.png')).catch(()=>{});
   throw e;
 } finally {
   await write(evidence,record);
   try{await cell.close();}finally{if(ftp)await ftp.close();}
 }
}
if(require.main===module)main().catch(e=>{console.error(e.message.slice(0,240),e.stack?.split('\n').slice(-2));process.exitCode=1;});
