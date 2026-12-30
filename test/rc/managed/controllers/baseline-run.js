const {Installed,resource,write,legacy,legacySha,root,waitFor,sleep,sha256}=require('./harness');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const net = require('node:net');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const startFTP=require(path.join(root,'test/fixtures/ftpServer'));
const editor=process.argv[2]||'vscode';
const session=process.argv[3]||('b-'+editor+'-'+Date.now());
const dir=path.join(__dirname,'profiles','baseline-'+session);
const evidence=path.join(__dirname,'evidence',session+'.json');
const record={phase:'0.10.0',started:new Date().toISOString(),session};
function profile(port,context,def){
  return {name:'Site '+context,context,protocol:'ftp',host:'127.0.0.1',port,username:'test',password:'test',
    remotePath:'/'+context+'/base',uploadOnSave:true,conflictCheck:false,backup:{enabled:false},
    watcher:{autoUpload:true,files:'**/*.watch'},profiles:{DEV:{remotePath:'/'+context+'/DEV'},PROD:{remotePath:'/'+context+'/PROD'}},defaultProfile:def};
}
function summary(a){
 const sort=[...a].sort((a,b)=>a-b),n=a.length;
 return {n,median:(sort[Math.floor((n-1)/2)]+sort[Math.floor(n/2)])/2,p95:sort[Math.ceil(.95*n)-1],max:sort[n-1]};
}
async function workingSet(pids) {
 const r=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',
   '$p=@('+pids.map(Number).join(',')+'); foreach($i in $p){$pinfo=Get-Process -Id $i; "$($pinfo.WorkingSet64) $($pinfo.PeakWorkingSet64)"}'],{windowsHide:true});
 return r.stdout.trim().split(/\r?\n/).map(x=>x.split(' ').map(Number));
}
async function main(){
 assert.match(session,/^[a-z0-9][a-z0-9-]{0,59}$/);
 const cell=new Installed(editor,dir,{trust:!process.argv.includes('disableTrust'),restricted:process.argv.includes('restricted')});
 const candidates=await resource(legacy,legacySha,'0.10.0');
 const report=async msg=>{await write(evidence,record);console.log(new Date().toISOString(),msg);};
 let ftp;
 const sockets=[];
 const raw=net.createServer;
 net.createServer=(...args)=>{const s=raw(...args);s.on('connection',conn=>sockets.push(conn));return s;};
 const counts=()=>sockets.reduce((v,s)=>[v[0]+s.bytesRead,v[1]+s.bytesWritten],[0,0]);
 try {
   await cell.prepare(candidates);
   ftp=await startFTP();
   const sb=ftp.sandbox;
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
   record.configKeys=Object.keys(descriptor.configuration);
   const sdk=await cell.mcp();
   const pin=await cell.mcp('external',true);
   const internal=await cell.mcp('builtin',false,{SFTP_SYNC_AI_MCP_CONFIG:JSON.stringify(descriptor.configuration)});
   const schemas=await sdk.client.listTools();
   assert.equal(schemas.tools.length,15);
   const w=await sdk.run('conflicts_workspaces',{});
   assert(w.ok);
   const workspace=w.workspaces[0].bucket;
   record.oldSchemas=schemas.tools.map(t=>t.name);
   record.commands=candidates.manifest.contributes.commands.length;
   await write(path.join(__dirname,'baseline','contract-'+editor+'.json'),{
     tools:schemas.tools,commands:candidates.manifest.contributes.commands,
     dependencies:candidates.manifest.dependencies,engines:candidates.manifest.engines});
   record.sdk={external:true,pinned:(await pin.run('conflicts_workspaces',{})).workspaces[0].bucket===workspace,
     providerEquivalent:(await internal.run('conflicts_workspaces',{})).workspaces[0].bucket===workspace};
   await report(record.sdk);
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
     const rows=[];
     const buf=Buffer.alloc(size,0x68);
     for(let i=0;i<count;i++){
       if(kind==='cold'){await ftp.disconnectClients(); await sleep(100);}
       buf.writeUInt32LE(i,0);
       await fs.writeFile(path.join(cell.workspace,file),buf);
       const before=counts(), calls=sb.operations.length, connections=sb.connectionCount;
       const t=performance.now();
       const first=await sdk.run('upload_files',{workspace,paths:[file],timeoutSeconds:10});
       const firstMs=performance.now()-t;
       let res=first;
       while(!res.terminal)res=await sdk.run('uploads_wait',{workspace,operationId:first.operationId,timeoutSeconds:10});
       const duration=performance.now()-t;
       const after=counts(),ops=sb.operations.slice(calls);
       const stores=ops.filter(o=>o.operation==='STOR');
       if(res.uploaded!==1){record.failure={status:res.status,error:res.error?.code,files:res.files?.map(f=>f.status)};throw Error('Missing publication');}
       assert.equal(stores.length,1);
       assert(buf.equals(await sb.read(stores[0].target)));
       rows.push({durationMs:+duration.toFixed(2),firstMs:+firstMs.toFixed(2),calls:ops.length,
        reads:ops.filter(o=>o.operation==='RETR').length,stores:stores.length,networkIn:after[0]-before[0],networkOut:after[1]-before[1],connections:sb.connectionCount-connections});
     }
     const stats=Object.fromEntries(Object.keys(rows[0]).map(k=>[k,summary(rows.map(r=>r[k]))]));
     record.measure.push({kind,size,stats,rows,workingSet:await workingSet(pids)});
     await report({kind,size,duration:stats.durationMs});
   }
   record.configUnchanged=record.configHash===sha256(await fs.readFile(cell.configFile));
   record.sdk.crossClient=(await pin.run('uploads_wait',{workspace,operationId:(await sdk.run('upload_files',{workspace,paths:['two/save.txt']})).operationId})).uploaded===1;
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
module.exports={workingSet,summary,profile};
