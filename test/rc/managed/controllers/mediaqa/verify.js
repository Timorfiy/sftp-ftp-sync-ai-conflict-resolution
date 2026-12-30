'use strict';
// Recheck one named, already closed T23 run without starting an editor or
// contacting the fixture. The original host observations remain in the JSON.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {digest,backup}=require('./support');
const {journal}=require('../installed-manual-ui');
async function verify(session){
 const root=path.dirname(__dirname);
 assert(/^manual-media-[a-zA-Z0-9._-]{1,60}-[a-f0-9-]{36}$/.test(session)&&!session.includes('..'));
 const profile=path.join(root,'profiles',session);
 const bytes=await fs.readFile(path.join(root,'evidence',session+'.json'));
 const out=JSON.parse(bytes);
 assert(out.complete&&out.closed&&!out.failure&&out.session===session);
 assert(/^[a-zA-Z0-9._-]{1,60}$/.test(out.stage)&&!out.stage.includes('..'));
 assert.equal(await digest(path.join(root,'builds',out.stage,'sftp-sync-ai-1.0.0.vsix')),out.sha256);
 assert(out.editor.sha256===out.sha256&&out.seed.sha256===out.sha256);
 assert(out.editor.isolated&&out.editor.storageIsolated&&out.editor.trustEnabled&&out.editor.trust);
 assert.equal((await fs.realpath(profile)).toLowerCase(),profile.toLowerCase());
 const storage=path.join(profile,'data/User/globalStorage/timorfiy.sftp-sync-ai');
 const owners=await fs.readdir(path.join(storage,'access-v1/activity'));
 assert.equal(owners.length,1);
 const files=Object.keys(out.corpus.revision);
 assert.equal(files.length,11);
 assert(out.corpus.revision['big.bin'].bytes>=33554432&&out.corpus.revision['empty.txt'].bytes===0);
 const ctx={connectionId:owners[0],cell:{root:profile,storage},files,out,folder:out.drag[0].event.target};
 assert.deepEqual(await backup(ctx),out.backupDigests);
 for(const name of files){
   assert(/^[a-z0-9]+\.[a-z0-9]+$/.test(name));
   const revised=out.corpus.revision[name].sha256;
   const before=out.corpus.original[name].sha256;
   assert.equal(out.serverDigests.initial[name],name==='doc.pdf'?revised:before);
   assert.equal(out.serverDigests.skipped[name],out.serverDigests.initial[name]);
   assert.equal(out.backupDigests[name].sha256,before);
   for(const stage of ['published','after-downloads','after-MCP'])assert.equal(out.serverDigests[stage][name],revised);
   assert.equal(await digest(path.join(profile,'downloads','received-'+name)),revised);
 }
 const entries=await journal(ctx);
 assert.equal(entries.length,17);
 assert.equal(entries.filter(r=>r.status==='cancelled').length,1);
 assert.equal(entries.filter(r=>r.status==='completed').length,16);
 assert.equal(entries.flatMap(r=>r.items).filter(i=>i.backupId).length,11);
 assert.equal(entries.flatMap(r=>r.items).filter(i=>i.state==='skipped').length,10);
 assert.deepEqual(out.drag.map(item=>item.files),[9,10,10]);
 assert(out.cancelledReviewPreserved&&out.cancelDownload.clicked&&out.cancelDownload.noTemporaryFile);
 assert(out.cancelDownload.partialBytes>0&&out.cancelDownload.partialBytes<out.corpus.revision['big.bin'].bytes);
 assert.equal(await fs.readFile(path.join(profile,'downloads','cancelled.bin'),'utf8'),'local content to preserve\n');
 assert.equal((await fs.readdir(path.join(profile,'downloads'))).length,12);
 assert.deepEqual(await fs.readdir(path.join(profile,'workspace')),[]);
 assert(out.positiveTextControl&&out.textRefusals.length===7&&out.localPathRefusal.length===4&&
   out.noMirror&&out.noUnexpectedPublish&&out.utf16KeptAsBytes&&out.revoked);
 for(const item of out.textRefusals)assert(item.read===item.write&&item.write===(item.name==='utf16.txt'?'encoding_unsupported':'binary_unsupported'));
 for(const item of out.screenshots){
   assert(/^manual-[a-z0-9-]+\.png$/.test(item.file));
   assert.equal(await digest(path.join(profile,item.file)),item.sha256);
 }
 assert(out.memory.valid&&out.memory.overall.samples>50);
 return {session,sha256:out.sha256,verified:true,files:files.length,backups:Object.keys(out.backupDigests).length,
    screenshots:out.screenshots.length,partialBytes:out.cancelDownload.partialBytes,peak:out.memory.overall.lifetimePeakBytes};
}
if(require.main===module)verify(process.argv[2]).then(v=>console.log(JSON.stringify(v))).catch(e=>{
 console.error('Verification failed at '+(e.stack?.match(/verify\.js:(\d+)/)?.[1]||e.code));process.exitCode=1;});
module.exports=verify;
