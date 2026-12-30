'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {waitFor,sleep,sha256}=require('../stage-run');
const {source,digest,stageFiles,receipt,backup,server}=require('./support');
const {control,point,shot,mouse,drop,dialog,currentPicker,waitPicker,keyboardPick,
 contextAction,expand,reviewPdf,journal}=require('../installed-manual-ui');
async function batch(ctx,version,names,decision){
 const c=control(ctx);
 const replace=version==='revision';
 const {cell,out}=ctx;
 await cell.command('notifications.clearAll');
 await stageFiles(ctx,version,names);
 ctx.images=names.map(name=>({name,file:source(ctx,name)}));
 const primary=replace?'Replace Existing':'Upload Files';
 ctx.monitor.phase(decision==='Skip Existing'?'skip-existing':replace?'replace-and-backup':'add');
 await drop(ctx);
 const events=await c.evaluate('window.__manualEvents');
 const deliveries=events.filter(event=>event.name==='drop');
 assert.equal(deliveries.length,1);
 const event=deliveries[0];
 assert(event.files===names.length&&event.types.includes('Files')&&event.target===ctx.folder);
 const q=await waitPicker(ctx,primary);
 assert(q.rows.some(n=>n.focused&&n.label.startsWith('Cancel')));
 if(replace)assert(q.rows.some(n=>n.label.includes('Verified backups required')));
 const step=decision==='Skip Existing'?'skip':replace?'replace':'add';
 await shot(ctx,'media-'+step);
 if(decision!=='Skip Existing'){
   await keyboardPick(ctx,replace?'Review Matches':'Review Files');
   const choices=await waitPicker(ctx,'Back to Transfer Options');
   assert(choices.rows.some(row=>row.label.includes(ctx.folder+'/'+names[0])&&row.label.includes(replace?'Replace':'New')));
   if(replace)assert(choices.rows.some(row=>row.label.includes(out.corpus.original[names[0]].sha256)));
   await shot(ctx,'media-'+step+'-matches');
   await keyboardPick(ctx,'Back to Transfer Options');
 }
 await keyboardPick(ctx,decision);
 const group=await receipt(ctx,'Upload Files',names.length);
 const skip=decision==='Skip Existing';
 assert(group.items.every(row=>row.state===(skip?'skipped':'confirmed')));
 if(replace&&!skip)assert(group.items.every(row=>!!row.backupId));
 assert.deepEqual(group.items.map(row=>path.posix.basename(row.path)).sort(),[...names].sort());
 for(const item of ctx.images)assert.equal(await digest(item.file),out.corpus[version][item.name].sha256);
 (out.drag??=[]).push({event,decision,files:names.length,unchangedSources:true,oneGroup:true});
}
async function publish(ctx){
 const {cell,out}=ctx;
 const c=control(ctx);
 // The extra height keeps all 11 test files in the tree's visible region.
 await c.send('Emulation.setDeviceMetricsOverride',{width:1470,height:1310,deviceScaleFactor:1,mobile:false});
 await sleep(500);
 await expand(ctx,ctx.folder);
 await waitFor(()=>point(ctx,ctx.pdfName),'seeded PDF',10000);
 await reviewPdf(ctx,true);
 await reviewPdf(ctx,false);
 ctx.count=1;
 ctx.monitor.phase('small-upload');
 await ctx.report('review cancellation and differently named PDF replacement');
 await contextAction(ctx,ctx.folder,'Upload Files','media-unsupported-menu');
 await dialog(ctx,source(ctx,ctx.legacyName));
 const q=await waitPicker(ctx,'Upload Files');
 assert(q.rows.some(r=>r.label.includes(ctx.folder+'/'+ctx.legacyName)));
 await keyboardPick(ctx,'Upload Files');
 const upload=await receipt(ctx,'Upload Files',1);
 assert.equal(upload.items[0].state,'confirmed');
 assert.equal(ctx.hash(ctx.folder+'/'+ctx.legacyName),out.corpus.original[ctx.legacyName].sha256);
 await ctx.report('original UTF-16LE through Upload Files');
 const all=ctx.files.filter(name=>name!==ctx.pdfName);
 await batch(ctx,'original',all.filter(n=>n!==ctx.legacyName),'Upload Files');
 server(ctx,'initial','original',{[ctx.pdfName]:'revision'});
 await ctx.report('nine-file drop and eleven initial server digests');
 await batch(ctx,'revision',all,'Skip Existing');
 server(ctx,'skipped','original',{[ctx.pdfName]:'revision'});
 await ctx.report('all ten matches skipped unchanged');
 await batch(ctx,'revision',all,'Replace Existing');
 ctx.monitor.phase('verify-and-review');
 server(ctx,'published','revision');
 out.backupDigests=await backup(ctx);
 await ctx.report('eleven server digests and eleven original backups verified');
 await cell.command('notifications.clearAll');
 await shot(ctx,'media-published');
}
async function cancelDownload(ctx){
 const {cell,out}=ctx;
 const c=control(ctx),name='big.bin';
 const dest=path.join(ctx.downloads,'cancelled.bin'),sentinel=Buffer.from('local content to preserve\n');
 await fs.writeFile(dest,sentinel);
 await cell.command('notifications.clearAll');
 await contextAction(ctx,name,'Download As','media-cancel-menu');
 await dialog(ctx,dest);
 const modal=await c.evaluate("(()=>{const q=document.querySelector('.monaco-dialog-box');if(!q?.offsetWidth)return [];return Array.from(q.querySelectorAll('button,a[role=button]')).filter(n=>n.offsetWidth&&n.offsetHeight).map(n=>n.innerText.trim());})()");
 out.saveDialogConfirmation=modal.filter(t=>['Replace','Yes','Cancel','Overwrite'].includes(t));
 const replace=modal.find(n=>['Replace','Yes','Overwrite'].includes(n));
 if(replace){
   assert((await c.text()).includes('cancelled.bin'));
   assert(await c.click(replace));
 }else if((await currentPicker(ctx))?.title.includes('cancelled.bin already exists')){
   const selected=await c.evaluate("document.querySelector('.quick-input-widget input')?.value");
   assert.equal(selected?.toLowerCase(),dest.toLowerCase());
   out.saveDialogConfirmation=['OK'];
   await c.key('Enter','Enter',13);
 }
 const review=await waitPicker(ctx,'Replace Local File');
 assert(review.rows.some(r=>r.focused&&r.label.startsWith('Cancel')));
 assert(review.rows.some(r=>r.label.includes(sha256(sentinel))&&r.label.includes(out.corpus.revision[name].sha256)));
 await shot(ctx,'media-local-review');
 await c.key('ArrowDown','ArrowDown',40);
 await waitFor(async()=>(await currentPicker(ctx))?.rows.some(n=>n.focused&&n.label.startsWith('Replace Local File')),'local overwrite decision');
 const location=()=>c.evaluate("(()=>{const rows=Array.from(document.querySelectorAll('.notification-toast,.notifications-center .monaco-list-row'));for(const n of rows){if(!n.innerText.includes('Download As'))continue;const buttons=Array.from(n.querySelectorAll('button,a[role=button],.action-label'));const b=buttons.find(i=>i.offsetWidth&&i.offsetHeight&&((i.innerText||'').trim()==='Cancel'||(i.getAttribute('aria-label')||'')==='Cancel'));if(!b)continue;const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(b.contains(document.elementFromPoint(x,y)))return {x,y};}return null;})()");
 ctx.monitor.phase('cancel-in-flight');
 await c.key('Enter','Enter',13);
 let observed=0,clicked=false;
 const deadline=Date.now()+6500;
 while(Date.now()<deadline&&!clicked){
   const f=(await fs.readdir(ctx.downloads)).find(n=>/^\.sftp-sync-[a-f0-9-]+\.tmp$/.test(n));
   if(f){
      const size=(await fs.stat(path.join(ctx.downloads,f)).catch(()=>undefined))?.size||0;
      if(size>0&&size<out.corpus.revision[name].bytes){
         const button=await location();
         if(button){
            observed=size;
            await mouse(c,button.x,button.y);
            clicked=true;
         }
      }
   }
   if(!clicked)await sleep(12);
 }
 out.cancelDownload={partialBytes:observed,clicked};
 assert(clicked&&observed>0);
 const cancelled=await receipt(ctx,'Download As',1,'cancelled');
 assert(cancelled.items.every(n=>n.state!=='confirmed'));
 assert((await fs.readFile(dest)).equals(sentinel));
 assert.deepEqual(await fs.readdir(ctx.downloads),['cancelled.bin']);
 out.cancelDownload.oldFileIntact=true;out.cancelDownload.noTemporaryFile=true;
 await shot(ctx,'media-cancelled');
 await ctx.report('visible progress cancellation preserved the previous local file');
}
async function retrieve(ctx){
 const {cell,out}=ctx;
 const names=['big.bin',...ctx.files.filter(n=>n!=='big.bin')];
 out.downloads=[];
 for(const name of names){
   ctx.monitor.phase(name==='big.bin'?'large-download':'download-'+name);
   await cell.command('notifications.clearAll');
   await contextAction(ctx,name,'Download As');
   const file=path.join(ctx.downloads,'received-'+name);
   await dialog(ctx,file);
   const item=await receipt(ctx,'Download As',1);
   assert.equal(item.items[0].state,'confirmed');
   const reloaded={name,bytes:(await fs.stat(file)).size,sha256:await digest(file)};
   assert.equal(reloaded.sha256,out.corpus.revision[name].sha256);
   assert.equal(reloaded.bytes,out.corpus.revision[name].bytes);
   out.downloads.push(reloaded);
   await ctx.report('download matched '+name);
 }
 assert.equal((await fs.readdir(ctx.downloads)).length,12);
 assert.deepEqual(await fs.readdir(cell.workspace),[]);
 await sleep(900);
 server(ctx,'after-downloads','revision');
 assert.equal((await journal(ctx)).length,ctx.count);
 out.noMirror=true;out.noUnexpectedPublish=true;
 await shot(ctx,'media-downloaded');
}
module.exports={publish,cancelDownload,retrieve};
