'use strict';
// Observe only redacted result files produced by two isolated test workers.
// Run after the first enters the 5-minute consent window and the second starts.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const root=path.join(path.dirname(__dirname),'evidence');
const [main,other]=process.argv.slice(2);
const file=name=>path.join(root,name+'.json');
const started=Date.now();
const read=async name=>{
 const evidence=JSON.parse(await fs.readFile(file(name),'utf8'));
 assert.equal(evidence.session,name);
 return evidence;
};
async function run(){
 for(const value of [main,other])assert(/^cursor-ui-[a-zA-Z0-9._-]{1,60}-[0-9a-f-]{36}$/.test(value)&&!value.includes('..'));
 assert.notEqual(main,other);
 let previous,identities,proof;
 const moments=[];
 while(Date.now()-started<350000){
  let a,b;
  try {[a,b]=await Promise.all([read(main),read(other)]);}
  catch(e){if(!(e instanceof SyntaxError))throw e;}
  if(a&&b&&b.process){
   assert(a.privateDesktop&&b.privateDesktop&&b.mode==='neighbor'&&a.sha256===b.sha256);
   assert(a.process.editorPid!==b.process.editorPid&&a.process.hostPid!==b.process.hostPid);
   identities={first:a.process.editorPid,second:b.process.editorPid};
   const sample=a['dark-expire']?.samples?.at(-1);
   if(sample){
    const moment={utc:new Date().toISOString(),...sample,otherLogin:!!b.afterLogin,otherStopped:!!b.emergency};
    const tag=[sample.elapsedMs,moment.otherLogin,moment.otherStopped].join('/');
    if(previous!==tag){moments.push(moment);previous=tag;}
    if(b.emergency&&!proof)proof={stopUtc:b.emergency.utc,active:b.emergency.sockets.active,
      applied:b.emergency.state==='blocked',at:moment.elapsedMs};
    if(proof&&moment.elapsedMs>proof.at&&moment.activeSockets===1){
      assert(moments.some(m=>m.otherLogin&&!m.otherStopped&&m.activeSockets===1));
      assert(proof.active===0&&proof.applied&&moment.status==='awaitingApproval'&&!moment.terminal);
      const output={main,other,sha256:a.sha256,identities,moments,proof,mainStillAwaiting:true};
      const name='cursor-ui-scope-'+other.slice(-36);
      await fs.writeFile(file(name),JSON.stringify(output,null,2)+'\n',{flag:'wx'});
      console.log(path.basename(file(name)));return;
    }
   }
   if(a.issue||b.issue)throw Error('interrupted');
  }
  await new Promise(resolve=>setTimeout(resolve,1300));
 }
 throw Error('no overlap');
}
run().catch(e=>{console.error('Scope overlap not verified: '+(e.code||e.message).slice(0,35));process.exitCode=1;});
