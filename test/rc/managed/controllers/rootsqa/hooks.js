'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {route,key,active}=require('./shared');
const {policy,sshPolicy}=require('../installed-mcp');
const {waitFor,sleep,ui,choose,start,waitText,text}=require('../stage-run');
// Benign local hook only, no network APIs and no arguments from the project.
async function script(file,letter) {
 assert(/^[ABC]$/.test(letter));
 await fs.writeFile(file('A','verify.js'),[
   "'use strict';",
   "const fs=require('node:fs'),path=require('node:path');",
   "const base=process.env.SFTP_RC_ROOT;",
   "if(!base||path.join(base,'workspace').toLowerCase()!==__dirname.toLowerCase())throw Error('wrong test root');",
   "fs.appendFileSync(path.join(base,'hook-calls.txt'),'"+letter+"');",
   "",
 ].join('\n'));
}
async function configure(changed,fixtures,option=''){
 await changed('A','A',{ssh:{host:'127.0.0.1',port:fixtures.A.port,username:'test'},uploadOnSave:false,
    hooks:{preUpload:'node verify.js'+option}});
}
async function testHooks(ctx){
 const {cell,file,saved,note,fixtures,changed,client,read,stores}=ctx;
 const calls=()=>fs.readFile(path.join(cell.root,'hook-calls.txt'),'utf8').catch(()=> '');
 const roots=await route(ctx,['A']);
 const target=key(roots.A);
 await policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',target.connectionId);
 await sshPolicy(cell,'Full Access',target.connectionId);
 const ready=await client.run('get_capabilities',target);
 assert.equal(ready.sshCommands,'fullAccess');
 saved.sshPolicy=ready.sshCommands;
 await note('file and SSH policies granted separately');
 const session=async()=>active(ctx,roots,'A');
 const waitNew=old=>waitFor(async()=>{const now=await session().catch(()=>undefined);return now&&now.sessionId&&now.sessionId!==old.sessionId&&now;},'reloaded new generation',12000);
 async function send(name,choice,label,changeDuring=false){
    const owner=await session();
    assert(owner.sessionId);
    const before=stores(fixtures.A).length;
    const pending=client.run('upload_files',{...owner,requestId:randomUUID(),paths:[name],timeoutSeconds:20});
    if(choice){
       await waitText(cell,'Trust This Action',11000);
       const page=await text(cell);
       assert(page.includes('preUpload')&&page.includes('verify.js'));
       await cell.shot('local-'+label);
       if(changeDuring)await script(file,'C');
       await ui(cell,choice);
    }
    const result=await pending;
    const flags={uploaded:result.uploaded||0,terminal:result.terminal,marker:await calls(),delta:stores(fixtures.A).length-before,
      requested:!!choice,changedDuring:changeDuring};
    (saved.hooks??={})[label]=flags;
    await note('hook '+label);
    if(choice==='Cancel'||changeDuring){
      assert(!flags.uploaded&&!flags.delta&&!await read('A',name));
    }else{
      assert(flags.uploaded===1&&flags.delta===1);
      assert.equal(await read('A',name),await fs.readFile(file('A',name),'utf8'));
    }
 }
 await send('file.txt','Trust This Action','approved');
 await send('old.txt',undefined,'reused');
 assert.equal(await calls(),'AA');
 await script(file,'B');
 await send('blocked.txt','Cancel','changed-script');
 assert.equal(await calls(),'AA');
 await send('ready.txt','Trust This Action','new-script');
 assert.equal(await calls(),'AAB');
 const prior=await session();
 await configure(changed,fixtures,' changed');
 await waitNew(prior);
 await send('blocked.txt','Cancel','changed-command');
 await send('test.txt','Trust This Action','changed-in-review',true);
 assert.equal(await calls(),'AAB');
 const initialCount=fixtures.A.sandbox.connectionCount;
 const firstTerminalCount=(await cell.state()).terminals;
 // Keep the synthetic ordinary FTP listener. The System SSH confirmation is
 // always dismissed before a terminal or system SSH process can be started.
 let previous=await session();
 for(const [index,extra] of ['-o ConnectTimeout=3','-o ConnectTimeout=9'].entries()){
    await changed('A','A',{protocol:'sftp',uploadOnSave:false,watcher:{files:false},sshCustomParams:extra});
    if(!index){
       await waitFor(async()=>{const r=await client.run('get_capabilities',target);
         return r.state==='blocked'&&r.transports&&!('ftp' in r.transports);},'changed destination');
       await sleep(850);
       await note('new automatic SFTP destination is inactive');
       const confirm=await start(cell,'projectAccess',target.connectionId);
       await choose(cell,'Confirm Destination');
       await ui(cell,'Confirm Destination');
       await cell.done(confirm);
       await policy(cell,'On Connect','No Files',target.connectionId);
       await sshPolicy(cell,'Full Access',target.connectionId);
    }
    previous=await waitNew(previous);
    assert.equal((await client.run('get_capabilities',target)).sshCommands,'fullAccess');
    const job=await start(cell,'systemSsh',target.connectionId);
    await waitText(cell,'Start System SSH');
    assert((await text(cell)).includes(extra));
    await cell.shot('system-settings-'+index);
    await ui(cell,'Cancel');
    await cell.done(job);
    assert.equal((await cell.state()).terminals,firstTerminalCount);
    assert.equal(fixtures.A.sandbox.connectionCount,initialCount);
    await note('cancelled preview of system settings '+index);
 }
 saved.systemSsh={previewed:2,newTerminals:0,newConnections:0,commandLaunched:false};
 await cell.command('sftpSyncAI.emergencyDisconnect');
}
testHooks.prepare=async({file,fixtures,changed})=>{await script(file,'A');await configure(changed,fixtures);};
module.exports=testHooks;
