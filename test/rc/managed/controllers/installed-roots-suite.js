'use strict';
// Run with node installed-roots-suite.js <build> or add --verify followed by
// eight exact result file stems, one for each editor and scenario.
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const stage=process.argv[2]||'rc';
const evidence=path.join(__dirname,'evidence');
const profiles=path.join(__dirname,'profiles');
const modes=['disabled','trust','hooks','multi'],editors=['vscode','cursor'];
const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
const valid=s=>typeof s==='string'&&/^[a-zA-Z0-9._-]{1,140}$/.test(s)&&!s.includes('..');
async function drive(editor,mode){
 const res=await exec(process.execPath,[path.join(__dirname,'installed-roots.js'),stage,editor,mode],
   {windowsHide:true,cwd:__dirname,encoding:'utf8'}).catch(error=>({stdout:error.stdout||''}));
 const name=res.stdout.split(/\r?\n/)[0].replace(/\.json$/,'');
 assert(valid(name),'missing controlled worker output');
 console.log(name);
 return name;
}
async function inspect(stem,sha){
 assert(valid(stem));
 const raw=await fs.readFile(path.join(evidence,stem+'.json'));
 const d=JSON.parse(raw);
 const {editor,mode,audit}=d;
 assert(modes.includes(mode)&&editors.includes(editor)&&d.stage===stage&&d.session===stem);
 assert(stem.startsWith(['roots',stage,editor,mode,''].join('-')));
 assert(d.closed&&d.complete&&!d.issue&&!d.findings.length,'unfinished case '+stem);
 assert(sha===d.sha256&&sha===audit.sha256&&audit.productVersion==='1.0.0'&&audit.editor===editor);
 assert(audit.isolated&&audit.storageIsolated&&audit.hotExit==='onExitAndWindowClose'&&audit.restore==='all');
 assert(editor!=='cursor'||d.privateDesktop);
 const folder=path.join(profiles,stem);
 assert.equal((await fs.realpath(folder)).toLowerCase(),folder.toLowerCase());
 const checked=new Set();
 for(const image of d.screenshots){
   assert(/^[a-z0-9-]+\.png$/.test(image.file)&&!checked.has(image.file));
   const file=path.join(folder,image.file);
   assert((await fs.lstat(file)).isFile());
   const bytes=await fs.readFile(file);
   assert.equal(digest(bytes),image.sha256);assert.equal(bytes.length,image.bytes);
   assert.equal(bytes.toString('hex',0,8),'89504e470d0a1a0a');checked.add(image.file);
 }
 let checks;
 if(mode==='multi'){
   const states=d.editorStates;
   for(const [name,keys] of Object.entries({initial:'A','added-second':'AB','added-third':'ABC',reordered:'ACB',
      'removed-third':'AB','removed-first':'B',restarted:'B','trust-denied':'BE'})){
     const actual=states[name];
     assert.equal(actual.roots.join(''),keys);
     assert.equal(actual.trusted,name!=='trust-denied');
     assert(actual.homeIsolated&&actual.trustEnabled&&actual.hotExit===audit.hotExit&&actual.restore===audit.restore);
   }
   for(const name of ['removed-first','restarted','trust-denied']){
      assert(d.changes[name].hostsChanged&&d.changes[name].windowStayed);
   }
   assert(d.reorder.A.sameSession&&d.reorder.B.sameSession&&d.reorder.C.sameTarget);
   assert(states.broken.diagnostics.B>0&&states.repaired.diagnostics.B===0);
   assert(d.rebound.oldSocketClosed&&d.rebound.oldWatchSkipped&&d.rebound.newWatchOnNewPort);
   assert.deepEqual(d.tree['two-roots'].seen,['Root Ember','Root Rain']);
   assert.deepEqual(d.tree['three-roots'].seen,['Root Ember','Root Fern','Root Rain']);
   assert.deepEqual(d.tree['bad-config'].seen,['Root Ember','Root Fern']);
   for(const k of ['broken','retired','removed'])assert(d.oldUri[k].noUpload);
   assert.equal(d.pinnedAfterRemoval.listed,0);
   for(const k of ['broken','repaired','removed','first','survivor','explicitRestart'])assert(!d.rejections[k].accepted);
   for(const k of ['repaired','survivor','explicitRestart'])assert.equal(d.rejections[k].code,'session_revoked');
   for(const k of ['removed','first'])assert.equal(d.rejections[k].code,'wrong_workspace');
   assert.equal(d.trustDenied.code,'editor_required');
   const metrics=d.trustDenied.connections;
   assert.deepEqual(Object.values(metrics).map(t=>t.active),[0,0,0,0,0]);
   assert.deepEqual(Object.values(metrics).map(t=>t.uploads),[4,7,2,1,0]);
   assert.equal(metrics.E.connections,0);
   checks={hostChanges:Object.fromEntries(Object.entries(d.changes).map(([k,v])=>[k,v.hostsChanged])),
     uploads:Object.fromEntries(Object.entries(metrics).map(([k,v])=>[k,v.uploads])),oldCommandsNoTransfers:true};
 }else if(mode==='hooks'){
   assert(d.sshPolicy==='fullAccess'&&d.hooks.approved.marker==='A'&&d.hooks.reused.marker==='AA');
   assert(d.hooks['changed-script'].marker==='AA'&&d.hooks['new-script'].marker==='AAB');
   for(const n of ['changed-script','changed-command','changed-in-review']){
      const test=d.hooks[n];assert(test.requested&&!test.uploaded&&!test.delta);
   }
   assert.equal(d.hooks['changed-in-review'].marker,'AAB');
   assert(d.systemSsh.previewed===2&&!d.systemSsh.commandLaunched&&!d.systemSsh.newTerminals&&!d.systemSsh.newConnections);
   checks={scriptAndCommandChangesStopped:true,systemSshPreviews:2,noSystemSshLaunch:true};
 }else{
   const r=d.restricted;
   assert(r.discovery==='editor_required'&&!r.connections&&!r.offered&&r.hookRan===false);
   assert.equal(audit.trustEnabled,mode==='trust');assert.equal(audit.trust,mode==='disabled');
   checks={isTrusted:audit.trust,trustEnabled:audit.trustEnabled,openedConnections:r.connections};
   if(mode==='trust'){
     assert.equal(d.workspaceOnly.code,'editor_required');
     assert.equal(d.workspaceOff,'editor_required');
     assert.equal(d.userOff,'editor_required');
     assert(!d.programmaticGrant.session&&d.programmaticGrant.after==='revoked'&&d.programmaticGrant.during==='revoked');
     assert(!d.editorStates.removed.trusted&&d.removed.noUploads&&d.removed.active===0);
     assert(d.editorStates.restored.trusted&&d.restored.oldCode==='session_revoked'&&d.restored.different);
     checks.revocationRestart=d.changes.removed.hostsChanged;
     checks.grantedRestart=d.changes.trusted.hostsChanged;
     checks.regrantRestart=d.changes.restored.hostsChanged;
   }
 }
 return {editor,release:audit.release,mode,session:stem,reportSha256:digest(raw),test:mode==='multi'?'T57':'T16',screenshots:checked.size,checks};
}
async function run(){
 assert(valid(stage));
 const file=path.join(evidence,'roots-suite-'+stage+'-'+crypto.randomUUID()+'.json');
 console.log(path.basename(file));
 const sha=digest(await fs.readFile(path.join(__dirname,'builds',stage,'sftp-sync-ai-1.0.0.vsix')));
 const input=process.argv.slice(3);
 const sessions=[];
 if(input.length){assert.equal(input.shift(),'--verify');assert.equal(input.length,8);sessions.push(...input);}
 else for(const mode of modes)sessions.push(...await Promise.all(editors.map(name=>drive(name,mode))));
 const output={stage,sha256:sha,checks:[],failed:[],screenshots:0};
 for(const session of sessions){
  try{
   const result=await inspect(session,sha);
   assert(!output.checks.some(v=>v.editor===result.editor&&v.mode===result.mode));
   output.checks.push(result);output.screenshots+=result.screenshots;
  }catch(error){output.failed.push({session,kind:error.name,location:error.stack?.match(/installed-roots-suite.js:(\d+)/)?.[1]});}
 }
 output.passed=output.checks.length===8&&!output.failed.length;
 output.verifiedAt=new Date().toISOString();
 await fs.writeFile(file,JSON.stringify(output,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({passed:output.passed,checks:output.checks.length,failed:output.failed,screenshots:output.screenshots}));
 if(!output.passed)process.exitCode=1;
}
run().catch(e=>{console.error(e.code||e.name);process.exitCode=1;});
