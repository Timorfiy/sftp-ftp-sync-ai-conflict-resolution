'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {start,waitText}=require('../stage-run');
const {input,escape}=require('../installed-remote');
const {policy,keyFor}=require('../installed-mcp');
const {shot,journal}=require('../installed-manual-ui');
const {source,server,backup}=require('./support');
module.exports=async function check(ctx,client,base){
 const {cell,out}=ctx;
 const name=ctx.folder+'/'+ctx.legacyName;
 await cell.command('notifications.clearAll');
 const job=await start(cell,'openRemoteFile',ctx.connectionId);
 await input(cell,'File path relative',name);
 await waitText(cell,'Reopen saved bytes');
 await shot(ctx,'media-encoding');
 await escape(cell);await cell.done(job);
 assert(!(await cell.probe({op:'remoteState'})).found);
 assert(!(await fs.readdir(cell.storage,{recursive:true})).some(file=>file.endsWith('.work')));
 out.utf16KeptAsBytes=true;
 const noRights=await client.run('get_capabilities',base);
 assert(noRights.fileMode==='remote'&&!noRights.sessionId&&noRights.state==='policyRequired');
 await policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',ctx.connectionId,true);
 const ready=await client.run('get_capabilities',base);
 assert(ready.sessionId&&ready.state==='granted'&&ready.fileMode==='remote'&&ready.files.some(n=>n.actions.includes('write')));
 const rights=keyFor(ready);
 const denied=[];
 for(const local of [source(ctx,'image.png'),path.join(ctx.downloads,'received-photo.jpg')]){
   for(const [tool,args,expected] of [
      ['upload_files',{requestId:randomUUID(),paths:[local]},'local_files_disabled'],
      ['remote_read',{path:local},'invalid_path']
   ]){
     const result=await client.run(tool,{...rights,...args});
     assert.equal(result.error?.code,expected);
     assert(!result.ok&&!result.result?.content&&result.terminal);
     if(tool==='upload_files')assert(!result.operationId);
     assert(!JSON.stringify(result).includes(JSON.stringify(local).slice(1,-1)));
     denied.push({tool,code:result.error.code,operationCreated:!!result.operationId});
   }
 }
 out.localPathRefusal=denied;
 const text=await client.run('remote_read',{...rights,path:ctx.folder+'/page.php'});
 assert(text.ok&&text.result.content.includes('Макет 2'));
 out.positiveTextControl=true;
 out.textRefusals=[];
 for(const file of ['image.png','photo.jpg','doc.pdf','archive.zip','font.woff2','clip.mp4','utf16.txt']){
    const relative=ctx.folder+'/'+file;
    const stat=await client.run('remote_stat',{...rights,path:relative,hash:true});
    assert(stat.ok&&stat.result.revision&&stat.result.sha256===out.corpus.revision[file].sha256);
    const read=await client.run('remote_read',{...rights,path:relative});
    const write=await client.run('remote_write',{...rights,path:relative,mode:'replace',
       expectedRevision:stat.result.revision,requestId:randomUUID(),content:'Synthetic text only'});
    const expected=file==='utf16.txt'?'encoding_unsupported':'binary_unsupported';
    out.textRefusals.push({name:file,read:read.error?.code,write:write.error?.code,metaHashVerified:true});
    assert(!read.ok&&!read.result?.content&&read.error?.code===expected);
    assert(!write.ok&&write.error?.code===expected);
 }
 server(ctx,'after-MCP','revision');
 assert.deepEqual(await backup(ctx),out.backupDigests);
 assert.equal((await journal(ctx)).length,ctx.count);
 await cell.command('sftpSyncAI.revokeAiAccess',[ctx.connectionId]);
 const after=await client.run('get_capabilities',base);
 assert(after.state==='revoked'&&!after.sessionId);
 out.revoked=true;
};
