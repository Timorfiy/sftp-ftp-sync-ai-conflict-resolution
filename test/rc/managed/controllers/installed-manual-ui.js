'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');

const {waitFor,sleep,sha256,choose}=require('./stage-run');

const ensure=(test,why)=>{if(!test)throw Error('Manual: '+why);};
const allowed=['Replace from Local File','Upload Files','Download As','Review Matches','Review Files','Back to Transfer Options',
 'Replace Existing','Skip Existing','Cancel','Connected','Completed','uploaded','downloaded','error','failed','Offline',
 'Choose a file','Open File','Save As','Save File','Open','Save','File name','Manage AI Permissions','Connected','Settings',
 'Enable','Connection','regular file','ignored','protected','selected','replacement','unknown','available','remote','local','server'];
function control(ctx){
 const {cell}=ctx;
 ensure(cell.editor==='vscode'&&cell.cdp&&cell.process?.pid&&cell.process.exitCode===null&&
   path.dirname(cell.root)===path.join(__dirname,'profiles')&&cell.env.SFTP_RC_ROOT===cell.root,'wrong editor');
 return cell.cdp;
}
async function summary(ctx){
 const c=control(ctx);
 const result=await c.evaluate('(() => {'+
   'const current='+JSON.stringify([ctx.label,ctx.folder,ctx.pdfName,ctx.legacyName,...ctx.images.map(r=>r.name)])+';'+
   'const checks='+JSON.stringify(allowed)+';'+
   'const visible=n=>!!(n.offsetWidth&&n.offsetHeight);'+
   'const rows=Array.from(document.querySelectorAll(".monaco-list-row")).filter(visible);'+
   'const quick=document.querySelector(".quick-input-widget");'+
   'const shown=quick&&visible(quick);const text=document.body.innerText;'+
   'return {rows:rows.filter(n=>current.some(s=>(n.getAttribute("aria-label")||n.innerText).includes(s))).map(n=>({label:n.getAttribute("aria-label")||n.innerText,expanded:n.getAttribute("aria-expanded"),role:n.getAttribute("role"),className:n.className.slice(0,100)})),'+
   'rowCount:rows.length,menus:Array.from(document.querySelectorAll("[role=menuitem]")).filter(visible).map(n=>n.getAttribute("aria-label")||n.textContent).filter(v=>v&&checks.some(x=>v.includes(x))),'+
   'hasQuick:!!shown,quick:shown?{secret:!!quick.querySelector("input[type=password]"),choices:checks.filter(v=>quick.innerText.includes(v)),rowCount:quick.querySelectorAll(".monaco-list-row").length}:null,'+
   'labels:checks.filter(v=>text.includes(v))};})()');
 ensure(!result.quick?.secret,'unexpected secret prompt');
 return result;
}
async function shot(ctx,file) {
 const c=control(ctx);
 ensure(!await c.evaluate("Array.from(document.querySelectorAll('input[type=password]')).some(x=>x.offsetWidth&&x.offsetHeight)"),'private prompt visible');
 const target=path.join(ctx.cell.root,'manual-'+file+'.png');
 ensure(path.dirname(target)===ctx.cell.root,'untrusted capture name');
 await c.screenshot(target);
 const bytes=await fs.readFile(target);
 (ctx.out.screenshots??=[]).push({file:path.basename(target),bytes:bytes.length,sha256:sha256(bytes)});
 return path.basename(target);
}
async function point(ctx,label,twist=false) {
 const c=control(ctx);
 return c.evaluate('(() => {'+
    'const wanted='+JSON.stringify(label)+';'+
    'const rows=Array.from(document.querySelectorAll(".monaco-list-row[role=treeitem]")).filter(n=>n.offsetWidth&&n.offsetHeight&&(n.getAttribute("aria-label")||n.innerText).includes(wanted));'+
    'if(rows.length!==1)return null;const item=rows[0];item.scrollIntoView({block:"nearest"});'+
    'const node='+String(twist)+'?item.querySelector(".monaco-tl-twistie"):item;if(!node)return null;'+
    'const r=node.getBoundingClientRect();const x=r.x+('+String(twist)+'?r.width/2:Math.min(83,r.width*.52));const y=r.y+r.height/2;'+
    'if(!item.contains(document.elementFromPoint(x,y)))return null;return {x,y,expanded:item.getAttribute("aria-expanded")};})()');
}
async function mouse(c,x,y,button='left') {
 for(const type of ['mouseMoved','mousePressed','mouseReleased']){
   await c.send('Input.dispatchMouseEvent',{type,x,y,...(type==='mouseMoved'?{}:{button,clickCount:1})});
 }
}
async function resizePane(ctx,width){
 const c=control(ctx);
 const pane=()=>c.evaluate("(()=>{const e=document.getElementById('workbench.parts.sidebar');if(!e)return;const r=e.getBoundingClientRect();return {width:r.width,x:r.right,y:r.top+r.height*.7};})()");
 const p=await pane();
 ensure(p&&p.width>150,'missing Remote Explorer pane');
 const target=p.x+width-p.width;
 const event=(type,x,params)=>c.send('Input.dispatchMouseEvent',{type,x,y:p.y,...params});
 await event('mouseMoved',p.x,{});
 await event('mousePressed',p.x,{button:'left',clickCount:1});
 try{
   for(let i=1;i<=8;i++){await event('mouseMoved',p.x+(target-p.x)*i/8,{button:'left',buttons:1});await sleep(36);}
 }finally{await event('mouseReleased',target,{button:'left',clickCount:1});}
 await sleep(350);
 return (await pane()).width;
}
async function expand(ctx,label){
 const c=control(ctx);
 const p=await waitFor(()=>point(ctx,label,true),'Remote directory row',8500);
 if(p.expanded!=='true')await mouse(c,p.x,p.y);
 await sleep(600);
}
async function menu(ctx,label){
 const c=control(ctx);
 const p=await waitFor(()=>point(ctx,label),'Remote file row',8500);
 await mouse(c,p.x,p.y,'right');
 await sleep(450);
}
async function pickMenu(ctx,action){
 const c=control(ctx);
 const p=await waitFor(()=>c.evaluate('(() => {'+
   'const wanted='+JSON.stringify(action)+';'+
   'const rows=Array.from(document.querySelectorAll("[role=menuitem]")).filter(n=>n.offsetWidth&&n.offsetHeight&&(n.innerText||n.textContent||"").includes(wanted));'+
   'if(rows.length!==1)return null; const item=rows[0],r=item.getBoundingClientRect();const x=r.x+Math.min(90,r.width/2),y=r.y+r.height/2;'+
   'return item.contains(document.elementFromPoint(x,y))?{x,y}:null;})()'),'Remote context command',4500);
 await mouse(c,p.x,p.y);
 await sleep(500);
}
async function dialog(ctx,file){
 const c=control(ctx);
 ensure(path.dirname(file)===path.join(ctx.cell.root,'source')||path.dirname(file)===ctx.downloads,'unexpected dialog path');
 const input=()=>c.evaluate("(()=>{const q=document.querySelector('.quick-input-widget');const i=q?.querySelector('input');return !!(q?.offsetWidth&&i?.offsetWidth&&i.type!=='password');})()");
 await waitFor(input,'Simple file dialog',7000);
 await sleep(380);
 await c.key('a','KeyA',65,2);
 await c.send('Input.insertText',{text:file});
 await sleep(800);
 const matched=await c.evaluate('(() => {const i=document.querySelector(".quick-input-widget input");return !!i&&i.value.toLowerCase()==='+JSON.stringify(file.toLowerCase())+';})()');
 ensure(matched,'file dialog selection mismatch');
 await c.key('Enter','Enter',13);
 await sleep(800);
}
async function drop(ctx){
 const c=control(ctx);
 const p=await waitFor(()=>point(ctx,ctx.folder),'Remote drop folder',9000);
 const files=ctx.images.map(item=>item.file);
 ensure(files.every(file=>path.dirname(file)===path.join(ctx.cell.root,'source')),'invalid external files');
 // Passive observation only. The actual browser drop is initiated by CDP.
 await c.evaluate('(() => {window.__manualEvents=[];if(window.__manualMonitor)return true;window.__manualMonitor=true;for(const name of ["dragenter","dragover","dragleave","drop"])document.addEventListener(name, e=>{const d=e.dataTransfer;if(!d)return;const row=e.target.closest(".monaco-list-row");window.__manualEvents.push({name,types:[...d.types],files:d.files.length,target:row?.getAttribute("aria-label")?.trim(),allowed:d.effectAllowed,effect:d.dropEffect});},true);return true;})()');
 // Chromium's copy-only data source is rejected by this native tree. Offer
 // the same copy/link/move set as a general external desktop file source.
 const data={dragOperationsMask:19,items:[],files};
 for(const type of ['dragEnter','dragOver','drop']){
   await c.send('Input.dispatchDragEvent',{type,x:p.x,y:p.y,data});
   await sleep(type==='drop'?780:150);
 }
}
async function theme(ctx,kind,label) {
 const choices=await ctx.cell.probe({op:'activityThemes'});
 const selected=choices.find(row=>row.uiTheme===kind&&row.name===label)||choices.find(row=>row.uiTheme===kind);
 ensure(selected,'theme unavailable');
 await ctx.cell.probe({op:'activitySettings',theme:selected.name});
 const expected={'vs':1,'vs-dark':2,'hc-black':3}[kind];
 await waitFor(async()=>await ctx.cell.probe({op:'activityThemeKind'})===expected,'theme change',6000);
 await sleep(450);
 (ctx.out.themes??=[]).push({name:selected.name,kind:expected});
}

async function currentPicker(ctx){
 return control(ctx).evaluate('(() => {'+
   'const q=document.querySelector(".quick-input-widget");if(!q?.offsetWidth||q.querySelector("input[type=password]"))return null;'+
   'return {rows:Array.from(q.querySelectorAll(".monaco-list-row")).filter(n=>n.offsetHeight&&n.offsetWidth).map(n=>({label:n.getAttribute("aria-label")||n.innerText,focused:n.classList.contains("focused")})),title:q.innerText};})()');
}

async function waitPicker(ctx,label) {
 return waitFor(async()=>{
   const q=await currentPicker(ctx);
   return q?.rows.some(row=>row.label.startsWith(label))&&q;
 },'expected transfer review',11000);
}

async function keyboardPick(ctx,label){
 const c=control(ctx);
 const q=await waitPicker(ctx,label);
 const current=q.rows.findIndex(row=>row.focused), desired=q.rows.findIndex(row=>row.label.startsWith(label));
 ensure(current>=0&&desired>=0,'picker focus unavailable');
 for(let i=0;i<Math.abs(desired-current);i++){
   if(desired>current)await c.key('ArrowDown','ArrowDown',40);
   else await c.key('ArrowUp','ArrowUp',38);
   await sleep(120);
 }
 await waitFor(async()=>{
   const picker=await currentPicker(ctx);
   return picker?.rows.some(row=>row.focused&&row.label.startsWith(label));
 },'picker keyboard focus',4000);
 await c.key('Enter','Enter',13);await sleep(330);
}

async function contextAction(ctx,name,action,screenshot) {
 await waitFor(()=>point(ctx,name),'selected tree item',10000);
 await menu(ctx,name);
 const view=await summary(ctx);
 ensure(view.rows.some(item=>item.role==='treeitem'&&item.label.trim()===name&&item.className.includes('focused')),'wrong selected node');
 ensure(view.menus.some(item=>item.includes(action)),'menu action unavailable');
 if(screenshot)await shot(ctx,screenshot);
 await pickMenu(ctx,action);
 const c=control(ctx);
 await waitFor(()=>c.evaluate('(() => {'+
   'const d=document.querySelector(".quick-input-widget");if(!d?.offsetWidth||d.querySelector("input[type=password]"))return false;'+
   'return d.innerText.includes('+JSON.stringify(action)+')&&d.innerText.includes('+JSON.stringify(ctx.label)+');})()'),'file dialog owned by selected project',6500);
 (ctx.out.contextCommands??=[]).push({node:name,action,selected:true});
}

async function journal(ctx) {
 const parent=path.join(ctx.cell.storage,'access-v1','activity',ctx.connectionId);
 let names;
 try{names=await fs.readdir(parent);}catch(error){if(error.code==='ENOENT')return [];throw error;}
 const entries=[];
 for(const file of names.filter(n=>n.endsWith('.record'))){
   const data=await fs.readFile(path.join(parent,file));
   ensure(data.subarray(0,64).toString()===sha256(data.subarray(65)),'corrupt Activity record');
   const row=JSON.parse(data.subarray(65));
   if(['Upload Files','Replace from Local File','Download As'].includes(row.action)){
      ensure(!data.includes(ctx.cell.root)&&!data.includes(JSON.stringify(ctx.cell.root).slice(1,-1)),'local selection path in Activity');
      entries.push(row);
   }
 }
 return entries.sort((a,b)=>a.time-b.time);
}
async function waitJournal(ctx,count) {
 return waitFor(async()=>{
   const entries=await journal(ctx);
   ensure(entries.length<=count,'duplicate manual job');
   return entries.length===count&&entries.every(item=>item.status!=='pending')&&entries;
 },'confirmed Activity record',10000);
}

async function verifyServer(ctx,filename,bytes) {
 const file=ctx.folder+'/'+filename;
 const actual=ctx.hash(file),expected=sha256(bytes);
 ensure(actual===expected,'server bytes differ');
 return {name:filename,sha256:expected,bytes:bytes.length,serverMatches:true};
}

async function verifyBackup(ctx) {
 const catalog=path.join(ctx.cell.storage,'backup-catalog');
 const files=await fs.readdir(catalog,{recursive:true});
 const copies=files.filter(f=>f.endsWith('.bak'));
 ensure(copies.length===1,'unexpected backup count');
 const snapshot=await fs.readFile(path.join(catalog,copies[0]));
 ensure(snapshot.equals(ctx.original),'wrong backup bytes');
 const records=files.filter(f=>f.endsWith('.state'));
 const history=[];
 for(const file of records){
   const data=await fs.readFile(path.join(catalog,file));
   ensure(data.subarray(0,64).toString()===sha256(data.subarray(65)),'backup record integrity');
   const parsed=JSON.parse(data.subarray(65));
   history.push(...(parsed.entries||[]));
 }
 ensure(history.length===1&&history[0].sha256===sha256(ctx.original),'backup history mismatch');
 return {size:snapshot.length,sha256:sha256(snapshot),savedOriginal:true,verifiedIndex:true};
}

async function reviewPdf(ctx,first) {
 await contextAction(ctx,ctx.pdfName,'Replace from Local File',first?'01-pdf-menu':undefined);
 await dialog(ctx,ctx.sourceFile);
 const review=await waitPicker(ctx,'Replace Existing');
 const line=review.rows.find(row=>row.label.startsWith('Replace Existing'));
 ensure(line.label.includes(path.basename(ctx.sourceFile))&&line.label.includes(ctx.folder+'/'+ctx.pdfName),'wrong PDF assignment');
 ensure(line.label.includes('Verified backups required')&&line.label.includes(sha256(ctx.original)),'review missing digest or backup');
 ensure(review.rows.some(row=>row.focused&&row.label.startsWith('Cancel')),'unsafe default choice');
 if(first) {
   await shot(ctx,'02-pdf-review');
   await control(ctx).key('Escape','Escape',27);await sleep(700);
   ensure(!(await currentPicker(ctx)),'review remained after Escape');
   ensure((await journal(ctx)).length===0,'cancelled replacement was dispatched');
   await verifyServer(ctx,ctx.pdfName,ctx.original);
   ctx.out.cancelledReviewPreserved=true;
   return;
 }
 await keyboardPick(ctx,'Review Matches');
 const choices=await waitPicker(ctx,'Back to Transfer Options');
 ensure(choices.rows.some(row=>row.label.includes(ctx.folder+'/'+ctx.pdfName)&&row.label.includes(sha256(ctx.original))),'incorrect existing-file review');
 await keyboardPick(ctx,'Back to Transfer Options');
 await waitPicker(ctx,'Replace Existing');
 await choose(ctx.cell,'Replace Existing');
 const [row]=await waitJournal(ctx,1);
 ensure(row.action==='Replace from Local File'&&row.status==='completed'&&row.items.length===1&&!!row.items[0].backupId,'PDF transfer not confirmed');
 const target=await verifyServer(ctx,ctx.pdfName,ctx.replacement);
 ensure((await fs.readFile(ctx.sourceFile)).equals(ctx.replacement),'PDF source changed');
 ctx.out.pdf={...target,renamedSourceRetained:true,backup:await verifyBackup(ctx)};
}

async function dropImages(ctx) {
 await ctx.cell.command('notifications.clearAll');
 await drop(ctx);
 const events=await control(ctx).evaluate('window.__manualEvents');
 const deliveries=events.filter(event=>event.name==='drop');
 ensure(deliveries.length===1,'expected one renderer drop');
 const dropped=deliveries[0];
 ensure(dropped.files===2&&dropped.types.includes('Files')&&dropped.target===ctx.folder,'wrong FileList or drop target');
 await waitPicker(ctx,'Review Files');
 await keyboardPick(ctx,'Review Files');
 const choices=await waitPicker(ctx,'Back to Transfer Options');
 for(const image of ctx.images) {
   ensure(choices.rows.some(row=>row.label.includes(ctx.folder+'/'+image.name)&&row.label.includes('New')),'drop did not review both images');
 }
 await shot(ctx,'03-external-review');
 await keyboardPick(ctx,'Back to Transfer Options');
 await waitPicker(ctx,'Upload Files');
 await keyboardPick(ctx,'Upload Files');
 const rows=await waitJournal(ctx,2);
 const batch=rows.at(-1);
 ensure(batch.action==='Upload Files'&&batch.status==='completed'&&batch.items.length===2,'drop was not one group');
 const notice=await waitFor(async()=>{
   const state=await summary(ctx);
   return state.rows.filter(r=>r.role==='dialog'&&r.label.includes('2 uploaded.')).length===1&&state;
 },'single notification for two uploads',5000);
 ensure(!notice.rows.some(r=>r.role==='dialog'&&r.label.includes('1 uploaded.')),'individual upload notifications');
 await waitFor(async()=>(await Promise.all(ctx.images.map(item=>point(ctx,item.name)))).every(Boolean),'new Remote Explorer entries',7000);
 await shot(ctx,'04-uploaded-pair');
 const verified=[];
 for(const image of ctx.images) {
   ensure((await fs.readFile(image.file)).equals(image.bytes),'drag source modified');
   verified.push(await verifyServer(ctx,image.name,image.bytes));
 }
 ctx.out.drag={method:'CDP Input.dispatchDragEvent with native file paths',mask:19,event:dropped,
   images:verified,sourcesRetained:true,oneGroup:true,oneSummary:true,treeUpdated:true,
   limit:'The renderer receives real Files. This is not a physical drag by a Windows Explorer process.'};
}

async function uploadLegacy(ctx) {
 await contextAction(ctx,ctx.folder,'Upload Files','05-folder-upload-menu');
 await dialog(ctx,ctx.legacyFile);
 const q=await waitPicker(ctx,'Upload Files');
 ensure(q.rows.some(row=>row.label.includes(ctx.folder+'/'+ctx.legacyName)),'wrong Windows-1251 destination');
 await choose(ctx.cell,'Upload Files');
 const batch=(await waitJournal(ctx,3)).at(-1);
 ensure(batch.action==='Upload Files'&&batch.status==='completed','manual Windows-1251 upload');
 ctx.out.windows1251=await verifyServer(ctx,ctx.legacyName,ctx.legacyBytes);
}

async function download(ctx,name,as,bytes,count) {
 await contextAction(ctx,name,'Download As',count===4?'06-download-menu':undefined);
 const dest=path.join(ctx.downloads,as);
 await dialog(ctx,dest);
 const batch=(await waitJournal(ctx,count)).at(-1);
 ensure(batch.action==='Download As'&&batch.status==='completed'&&batch.items.length===1,'download not confirmed');
 const result=await fs.readFile(dest);
 ensure(result.equals(bytes),'download bytes differ');
 (ctx.out.downloads??=[]).push({source:name,output:as,bytes:result.length,sha256:sha256(result),identical:true});
}

async function manual(ctx) {
 const {cell,out}=ctx;
 const expected=async file=>point(ctx,file);
 await waitFor(()=>expected(ctx.folder),'fixture folder visible',10000);
 await expand(ctx,ctx.folder);
 await waitFor(()=>expected(ctx.pdfName),'fixture PDF visible',10000);
 await theme(ctx,'vs-dark','Dark Modern');
 await reviewPdf(ctx,true);
 await ctx.report('cancelled replacement preserved initial bytes');
 await reviewPdf(ctx,false);
 await ctx.report('replacement and private PDF backup verified');
 await theme(ctx,'vs','Light Modern');
 await dropImages(ctx);
 await ctx.report('real FileList drop and both image digests verified');
 await uploadLegacy(ctx);
 await ctx.report('Windows-1251 manual upload verified');
 await theme(ctx,'hc-black','Default High Contrast');
 await cell.command('notifications.clearAll');
 out.sidebarWidth=await resizePane(ctx,206);
 ensure(out.sidebarWidth>=150&&out.sidebarWidth<=220,'expected narrow sidebar');
 await download(ctx,ctx.pdfName,'retrieved.pdf',ctx.replacement,4);
 await download(ctx,ctx.images[0].name,'retrieved A.png',ctx.images[0].bytes,5);
 await download(ctx,ctx.images[1].name,'retrieved B.jpg',ctx.images[1].bytes,6);
 await download(ctx,ctx.legacyName,'retrieved legacy.txt',ctx.legacyBytes,7);
 await shot(ctx,'07-high-contrast-activity');
 const rows=await journal(ctx);
 ensure(rows.length===7&&rows.every(row=>row.source==='User'&&row.status==='completed'&&
   row.items.every(item=>item.state==='confirmed')),'unexpected manual Activity');
 out.activity=rows.map(({action,status,source,items})=>({action,status,source,confirmed:items.length}));
 ensure((await fs.readdir(cell.workspace)).length===0,'unexpected local mirror');
 ensure((await fs.readdir(ctx.downloads)).length===4,'unexpected download artifact');
 ensure(!(await fs.readdir(cell.storage,{recursive:true})).some(file=>file.endsWith('.work')),'manual files were cached as text');
 ensure((await verifyBackup(ctx)).savedOriginal,'backup lost');
 out.noMirror=true;out.noRemoteEditorCopy=true;out.keyboardReview=true;
 await ctx.report('four downloads matched exact source bytes');
}
module.exports={manual,summary,control,point,shot,expand,mouse,drop,dialog,currentPicker,
  waitPicker,keyboardPick,contextAction,journal,reviewPdf,resizePane};
