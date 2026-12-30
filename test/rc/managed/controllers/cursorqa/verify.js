'use strict';
// Offline integrity + behavioral checks for one completed private editor run.
// Only explicitly named evidence and screenshots are read, never profile storage.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const root=path.dirname(__dirname);
const sha256=data=>createHash('sha256').update(data).digest('hex');
async function verify(session){
 assert(/^cursor-ui-[a-zA-Z0-9._-]{1,60}-[0-9a-f-]{36}$/.test(session)&&!session.includes('..'));
 const result=JSON.parse(await fs.readFile(path.join(root,'evidence',session+'.json'),'utf8'));
 assert.equal(result.session,session);
 assert(/^[a-zA-Z0-9._-]{1,60}$/.test(result.stage)&&!result.stage.includes('..'));
 const archive=await fs.readFile(path.join(root,'builds',result.stage,'sftp-sync-ai-1.0.0.vsix'));
 assert.equal(sha256(archive),result.sha256);
 assert(result.complete&&result.privateDesktop&&result.closed&&!result.issue);
 const profile=path.join(root,'profiles',session);
 const files=new Set();
 assert.equal((await fs.realpath(profile)).toLowerCase(),profile.toLowerCase());
 for(const shot of result.screenshots){
  assert(shot.captured&&/^[a-zA-Z0-9_-]+\.png$/.test(shot.file)&&!files.has(shot.file));
  const file=path.join(profile,shot.file);
  assert((await fs.lstat(file)).isFile());
  const png=await fs.readFile(file);
  assert.equal(sha256(png),shot.sha256);
  assert.equal(png.toString('hex',0,8),'89504e470d0a1a0a');
  assert.equal(png.length,shot.bytes);
  assert.equal(png.readUInt32BE(16),shot.width);
  assert.equal(png.readUInt32BE(20),shot.height);
  assert(shot.colors>20);
  files.add(shot.file);
 }
 const expect=(value,reason)=>assert(value,reason);
 const {audit,startup,offline,preLoginSockets,afterLogin,notifications,revoked,emergency,end}=result;
 expect(audit.isolated&&audit.storageIsolated&&audit.trust&&audit.trustEnabled&&audit.editor==='cursor','isolated installed host');
 expect(audit.productVersion==='1.0.0'&&audit.sha256===result.sha256,'installed release');
 const hintVerified=notifications?.attempts===5&&notifications.noOperations&&notifications.hints===1&&
       notifications.actions===1&&notifications.sockets.connected===0&&files.has('policy-notice.png');
 if(result.mode==='notice'){
   expect(hintVerified,'policy hint deduplication');
   return {verified:true,session,sha256:result.sha256,pngCount:files.size,noticeOnly:true};
 }
 expect(result.connectionCount>=7&&result.initial.sockets.connected===0,'initial service inventory');
 expect([1,2,3].every(kind=>result.themes.find(t=>t.kind===kind)),'verified three theme kinds');
 for(const [name,card] of Object.entries(result.keyboard)){
  expect(files.has(name+'.png')&&card.before.length===1&&card.down.length===1&&card.up.length===1&&
   card.down[0]!==card.before[0]&&card.up[0]===card.before[0]&&card.escapeClosed,'keyboard '+name);
 }
 for(const name of ['light-narrow','contrast-narrow']){
  const rows=result.tree[name];
  expect(rows.length===7&&rows.every(r=>r.w>=150&&r.w<=230),'narrow pane '+name);
  expect(rows.some(r=>/Local Stud/.test(r.name)&&/DEV/.test(r.name)&&/AI/.test(r.name)),'Local accessible label');
  expect(rows.some(r=>/Remote Stud/.test(r.name)&&/PROD/.test(r.name)&&/AI/.test(r.name)),'Remote accessible label');
 }
 for(const category of [startup,offline]) for(const side of ['local','remote']){
   expect(!category[side].hasSession&&category[side].transports.ssh==='disconnected'&&
    category[side].transports.sftp==='disconnected','no live access before login');
 }
 expect(preLoginSockets.connected===0&&!offline.operationCreated&&offline.blocked==='session_required','no pre-login SSH attempt');
 expect(hintVerified,'policy hint deduplication');
 expect(afterLogin.local.hasSession&&afterLogin.sockets.connected===1&&afterLogin.sockets.active===1&&
  !afterLogin.remote.hasSession&&afterLogin.local.sshCommands==='askEveryTime','positive control for socket counter');
 const neighbor=result.mode==='neighbor';
 for(const name of ['approval','light-close',...(neighbor?[]:['dark-expire']),'dark-cancel','pending-revocation','contrast-emergency']){
  const question=result[name];
  expect(files.has(name+'.png')&&question.deduplicated&&question.tabs===1&&question.rejectFocused&&question.runOnce&&
    question.untrusted&&question.enabled&&question.commandPreview&&question.target&&question.directory&&question.environment,
    'complete consent review '+name);
  expect(question.before.phase==='awaitingApproval'&&question.before.mutations===0&&!question.before.containsCommand,'before send '+name);
  const journal=(question.after|| (name==='pending-revocation'?revoked:emergency)).journal;
  expect(journal.ended&&journal.source==='AI'&&!journal.containsCommand&&journal.mutations===0,'no dispatch '+name);
 }
 const denied=result.approval.after;
 expect(denied.error==='approval_rejected'&&denied.sameId&&!denied.outputAvailable&&denied.outputCode==='output_unavailable',
   'denial retained');
 expect(result['light-close'].after.code==='approval_rejected','dismissal retained');
 const elapsed=result['dark-expire']?.after?.elapsedMs;
 if(!neighbor){
  expect(result['dark-expire'].after.code==='approval_expired'&&elapsed>=299000&&elapsed<=305000&&
     result['dark-expire'].after.state==='granted','real expiry without access loss');
 }
 const cancelled=result['dark-cancel'].after;
 expect(cancelled.terminal&&cancelled.state==='granted','cancelled without access loss');
 const findings=[];
 if(cancelled.code!=='cancelled'||cancelled.status!=='cancelled'||cancelled.journal.status!=='cancelled'){
   findings.push('ssh_cancel was reported as '+cancelled.code+' / '+cancelled.status+' / '+cancelled.journal.status);
 }
 expect(revoked.staleCode==='session_revoked'&&!revoked.hasSession&&revoked.sockets.active===1,'revocation leaves personal connection open');
 expect(emergency.state==='blocked'&&emergency.other==='blocked'&&!emergency.sockets.active,'window-wide emergency');
 expect(!end.hasSession&&!end.sockets.active&&end.transports.ssh==='disconnected','no surviving managed access');
 return {verified:findings.length===0,findings,session,sha256:result.sha256,pngCount:files.size,neighbor,approvalExpiryMs:elapsed,
   activeAfter:end.sockets.active};
}
if(require.main===module)verify(process.argv[2]).then(report=>{
 console.log(JSON.stringify(report));if(!report.verified)process.exitCode=2;
}).catch(e=>{
  console.error('Verification failed: '+(e.code==='ERR_ASSERTION'?e.message.split('\n')[0]:e.code));process.exitCode=1;});
module.exports=verify;
