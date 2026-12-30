'use strict';
// Dedicated T23 route, independent from installed-manual.js (journey B).
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {Installed,write,sleep,stage,editor,cellSetup,lab}=require('./stage-run');
const {setRemote,remoteLogin,setting}=require('./installed-remote');
const {seed,serverHash,safeError}=require('./installed-manual');
const {summary,shot}=require('./installed-manual-ui');
const {prepare}=require('./mediaqa/support');
const {publish,cancelDownload,retrieve}=require('./mediaqa/ui');
const observe=require('./mediaqa/memory');
async function run(){
 assert(/^[a-zA-Z0-9._-]+$/.test(stage)&&!stage.includes('..')&&editor==='vscode');
 assert.equal(lab.paths('bench').root,'/home/lab/bench/public');
 assert.equal(lab.ssh('full','none').host,'127.0.0.1');
 assert(/^synclab-[a-f0-9]{12}$/.test(lab.read().id));
 const id=randomUUID(),prefix=id.slice(0,12);
 const session='manual-media-'+stage+'-'+id;
 const dir=path.join(__dirname,'profiles',session);
 const evidence=path.join(__dirname,'evidence',session+'.json');
 const out={session,stage,started:new Date().toISOString(),checks:[],method:'Installed VSIX, Remote Explorer and loopback OpenSSH bench. Real renderer FileList via CDP.'};
 const cell=new Installed(editor,dir,{settings:{
   'files.simpleDialog.enable':true,'window.dialogStyle':'custom','window.titleBarStyle':'custom','window.menuStyle':'custom',
   'workbench.list.openMode':'singleClick','chat.disableAIFeatures':true,'files.autoSave':'off',
 }});
 const ctx={cell,out,prefix,session,folder:'00-aa-media-'+prefix,pdfName:'doc.pdf',hash:serverHash,
   report:async step=>{out.checks.push(step);await write(evidence,out);console.log(step);}};
 console.log(session);
 try{
    ctx.candidate=await cellSetup(cell);
    out.sha256=ctx.candidate.sha;out.bytes=(await fs.stat(ctx.candidate.file)).size;
    await prepare(ctx,process.argv[4]||'corpus1');
    await ctx.report('verified two original media sets');
    await seed(ctx);
    out.editor=await cell.launch();
    assert(out.editor.isolated&&out.editor.storageIsolated&&out.editor.trust&&out.editor.trustEnabled&&out.editor.sha256===out.sha256);
    await cell.descriptor();
    const remote=await setRemote(cell,'bench',ctx.label='Media '+prefix);
    ctx.connectionId=remote.base.connectionId;
    assert.equal(remote.paths.root,lab.paths('bench').root);
    out.login=await remoteLogin(cell,ctx.connectionId,false);
    await setting(cell,ctx.connectionId,'Private Staging Directory',remote.paths.private,'Confirm Private Directory');
    const before=await remote.client.run('get_capabilities',remote.base);
    assert(before.fileMode==='remote'&&before.state==='policyRequired'&&!before.sessionId);
    ctx.monitor=await observe(ctx);
    ctx.monitor.phase('PDF and review cancellation');
    await cell.command('workbench.view.extension.sftp');await sleep(850);
    await ctx.report('isolated Remote ready');
    await publish(ctx);
    await cancelDownload(ctx);
    await retrieve(ctx);
    ctx.monitor.phase('MCP rejections');
    await require('./mediaqa/protection')(ctx,remote.client,remote.base);
    await ctx.report('MCP restrictions and all final digests verified');
    out.complete=true;
 }catch(error){
    out.failure={reason:safeError(error),location:error.stack?.match(/(installed-manual(?:-media|-ui)?|ui|support|protection|memory)\.js:(\d+)/)?.[0],
       code:/^[a-z_0-9]+$/i.test(error.code)?error.code:undefined};
    if(cell.cdp&&out.login){
       try{
         const view=await summary(ctx);
         out.lastView={labels:view.labels,quick:view.quick,menus:view.menus};
         await shot(ctx,'media-interrupted');
       }catch{}
    }
    throw Error('Media acceptance failed at '+String(out.checks.at(-1))+': '+out.failure.reason+' '+out.failure.location);
 }finally{
    try {
      if(ctx.monitor)await ctx.monitor.stop();
      if(cell.process&&out.login){
       try{await cell.cdp.key('Escape','Escape',27);await sleep(240);await cell.command('sftpSyncAI.disconnectProject',[ctx.connectionId]);}
       catch{}
      }
    } finally {
      await cell.close();
      out.closed=true;out.finished=new Date().toISOString();await write(evidence,out);
    }
 }
 assert(out.memory.valid);
 console.log(JSON.stringify(await require('./mediaqa/verify')(session)));
}
run().catch(e=>{console.error(e.message.slice(0,144));process.exitCode=1;});
