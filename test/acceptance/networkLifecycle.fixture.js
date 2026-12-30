'use strict';
// Reuse only the editor shell from the generation tests. All network fixtures,
// host keys and file operations below are local to this process.
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const {performance}=require('node:perf_hooks');
const {randomUUID,generateKeyPairSync}=require('node:crypto');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {utils}=require('ssh2');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
require('./generationMatrix.fixture');
const ui=require('vscode');
Object.assign(ui,{warnings:[],errors:[],panels:[]});
const ftp=require('../fixtures/ftpServer');
const sftp=require('../fixtures/sftpServer');
const {textReply}=require('../fixtures/mcpText');
const FileService=require('../../src/core/fileService').default;
const {Project}=require('../../src/access/project');
const {Projects}=require('../../src/access/registry');
const {FolderStore,newConnection,fileActions}=require('../../src/access/state');
const {serviceSecretKey}=require('../../src/access/transport');
const {digest}=require('../../src/access/storage');
const {initBackupCatalog}=require('../../src/core/backup');
const {McpHost}=require('../../src/mcp/host');
const {RemoteMcp}=require('../../src/mcp/remote');
const {listen}=require('../../src/mcp/ipc');
const {MCP_CONFIG_ENV}=require('../../src/mcp/conflictContract');
const {uploadFile}=require('../../src/fileHandlers/transfer');
const {default:watcher,_flushWatcherQueues}=require('../../src/modules/fileWatcher');
const key=generateKeyPairSync('ec',{namedCurve:'prime256v1',privateKeyEncoding:{type:'sec1',format:'pem'}}).privateKey;
const pin=digest(utils.parseKey(key).getPublicSSH());
require('../../src/core/remote-client/hostKeyStore').checkHostKey=async(host,_port,hex)=>host==='127.0.0.1' && hex===pin;
const now=()=>performance.now();
const long=process.env.SFTP_NETWORK_LONG==='1';
const rounds=long?20:1;
const output=process.env.SFTP_NETWORK_REPORT;

async function until(test,label='network transition',ms=6000) {
  const end=now()+ms;
  while(now()<end){if(await test())return;await delay(2);}
  throw new Error('Timed out waiting for '+label+'.');
}
function summarize(rows) {
  const summary={};
  if(rows.length)for(const k of Object.keys(rows[0])) {
    if(!rows.every(row=>Number.isFinite(row[k])))continue;
    const values=rows.map(row=>row[k]).sort((a,b)=>a-b),n=values.length;
    summary[k]={min:values[0],median:(values[Math.floor((n-1)/2)]+values[Math.floor(n/2)])/2,
      p95:values[Math.ceil(.95*n)-1],max:values.at(-1)};
  }
  return summary;
}
async function report(suffix,data) {
  if(output)await fs.writeFile(output+'.'+suffix+'.json',JSON.stringify(data,null,2),{flag:'wx',mode:0o600});
}

// A loopback-only data path for the disposable fixture's control socket.
// After cut() both directions silently drain. No FIN, reset or response is
// sent by the fixture. A later socket close is initiated by the tested client.
async function quietLink(fixture) {
  const sockets=new Set();
  const metrics={accepted:0,afterCut:0,closedAt:0};
  let cut=false;
  const server=net.createServer(local=>{
    const peer=net.createConnection({host:'127.0.0.1',port:fixture.port});
    ++metrics.accepted;
    for(const socket of [local,peer]) {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on('error',()=>socket.destroy());
      socket.once('close',()=>sockets.delete(socket));
    }
    local.once('close',()=>{metrics.closedAt=now();peer.destroy();});
    peer.once('close',()=>local.destroy());
    local.on('data',chunk=>{
      if(!cut)peer.write(chunk);
      else metrics.afterCut+=chunk.length;
    });
    peer.on('data',chunk=>{if(!cut)local.write(chunk);});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {port:server.address().port,metrics,cut(){cut=true;return now();},restore(){cut=false;},
    async close(){for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));}};
}

async function setup({mode='ftp',manual=true,remote=false,keepalive=0,timeout=4000,quiet=false,stall,legacyInterval,
  hooks,watch=false,backup=false,loadBackup=false,separateSsh,database,profiles,
  name='Network fixture',remotePath='/site'}={}) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'net-state-'));
  const storage=path.join(root,'private'),folder=path.join(root,'workspace');
  await fs.mkdir(folder);await fs.mkdir(storage);
  const ssh=mode==='sftp',secure=mode==='ftps';
  const server=ssh?await sftp({hostKey:key}):await ftp({secure,stallCommand:stall});
  const box=server.sandbox;
  const relay=quiet?await quietLink(server):undefined;
  const port=relay?.port||server.port;
  const metrics={lost:[],reads:0,secretHits:0};
  const owner={changed:(_p,event)=>{if(event==='lost')metrics.lost.push(now());},
    canUse:()=>true,legacyCredential:()=>false,secrets:{}};
  const state=new Map(),store=new FolderStore(storage,folder,{
    get:(key,fallback)=>state.get(key)||fallback,update:async(key,value)=>state.set(key,value),
  });
  const settings={protocol:ssh?'sftp':'ftp',...(name?{name}:{}),host:'127.0.0.1',port,
    ...(profiles?{profiles}:{}),
    username:box.credentials.username,password:'secretStorage',connectTimeout:timeout,keepalive,
    ...(separateSsh?{ssh:separateSsh}:{}),
    ...(legacyInterval===undefined?{}:{ftpKeepAliveInterval:legacyInterval}),
    ...(secure?{secure:true,secureOptions:{ca:await fs.readFile(require.resolve('../fixtures/ftp-test-cert.pem'),'utf8')}}:{}),
    // The Windows loopback SFTP fixture reports 0666 for regular files.
    // Production POSIX attribute preservation is exercised on OpenSSH.
    ...(remote && process.platform==='win32'?{filePerm:666}:{}),
    remotePath,uploadOnSave:watch,conflictCheck:false,useTempFile:false,concurrency:1,
    watcher:{files:watch?'**/*':false,autoUpload:watch,autoDelete:false,autoRename:false},
    backup:{enabled:backup,location:'local',versions:2,folder:'copies',onDelete:true},...(hooks?{hooks}:{})};
  const service=new FileService(folder,folder,settings);
  const saved=newConnection('Network fixture',remote?undefined:'a'.repeat(64));
  store.state.connections.push(saved);
  let p;
  try { p=new Project(service,store,saved,owner,false); }
  catch(error){
    await relay?.close();
    await server.close();
    await fs.rm(root,{recursive:true,force:true});
    throw error;
  }
  const expected=serviceSecretKey(p.targetId,JSON.stringify([0,'127.0.0.1',port,settings.username,'password']));
  owner.secrets.get=async name=>{
    ++metrics.reads;
    if(name===expected){++metrics.secretHits;return box.credentials.password;}
  };
  Object.assign(p.policy,{connectionMode:manual?'manual':'automatic',aiAccess:'onConnect',askChanges:false,
    files:[{path:'.',actions:[...fileActions]}],sshCommands:'fullAccess',autoServices:true});
  ui.services.push(service);
  if(watch)service.setWatcherService(watcher);
  if(backup||loadBackup)initBackupCatalog(storage);
  const clients=[];
  let host,ipc;
  const close=async()=>{
    for(const client of clients)await client.close().catch(()=>{});
    ipc?.close();host?.dispose();
    service.dispose();
    ui.services=ui.services.filter(item=>item!==service);
    await p.journal.flush();
    await store.flush();
    await relay?.close();
    await server.close();
    await fs.rm(root,{recursive:true,force:true});
  };
  try {
    await box.mkdir('/site');
    const base={workspace:store.bucket,connectionId:p.connectionId};
    const current=()=>({...base,sessionId:p.sessionId});
    async function sdk() {
      if(!host) {
        host=new McpHost({all:[p],stores:[store]},{database,
          remote:new RemoteMcp({assertClean(){},list:()=>[],changed:async()=>{}}),
        });
        ipc=await listen(host.invoke);
      }
      const transport=new StdioClientTransport({command:process.execPath,
        args:[process.env.SFTP_TEST_SERVER||path.resolve(__dirname,'../../dist/mcp-server.js')],
        env:{[MCP_CONFIG_ENV]:JSON.stringify(ipc.builtin),HOME:root,USERPROFILE:root,SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},stderr:'pipe'});
      const client=new Client({name:'lifecycle-test',version:'1'});
      clients.push(client);
      await client.connect(transport);
      const call=async(name,input={})=>{
        const reply=await client.callTool({name,arguments:input});
        const data=reply.structuredContent;
        const text=textReply(reply.content);
        expect(text.ok).toBe(data.ok);
        expect(reply.isError===true).toBe(data.ok===false&&data.terminal!==false);
        return data;
      };
      return {client,call,upload:(file,params={})=>call('upload_files',{...current(),requestId:randomUUID(),paths:[file],...params})};
    }
    const file=name=>path.join(folder,name);
    const uri=name=>ui.Uri.file(file(name));
    const write=async(name,text=name)=>{await fs.writeFile(file(name),text);return uri(name);};
    const access=async()=>p.run(p.config,'fixture','.',()=>service.getRemoteFileSystem(p.config));
    const connect=async()=>{await p.explicit('files');return access();};
    const event=async name=>{ui.watches.get(folder).change(uri(name));await _flushWatcherQueues();};
    const emergency=()=>Projects.prototype.emergency.call({folders:new Map([[folder,{release:()=>{},store,
      services:new Map([[p.connectionId,{project:p}]])}]])});
    const count=(...allowed)=>box.operations.filter(item=>allowed.includes(item.operation)).length;
    return {p,server,box,storage,folder,service,metrics,relay,base,current,file,uri,write,event,connect,access,
      sdk,emergency,count,close,get host(){return host;},manualUpload:name=>uploadFile(uri(name))};
  } catch(error) {await close();throw error;}
}

async function scenario(config,action){
  const f=await setup(config);
  try {return await action(f);} finally {await f.close();}
}

module.exports={setup,scenario,rounds,long,report,summarize,now,until,ui,quietLink};
