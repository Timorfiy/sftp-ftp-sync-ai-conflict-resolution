'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {waitFor,sleep,sha256}=require('../stage-run');
const {mouse,currentPicker}=require('../installed-manual-ui');

function surface(cell,record){
 const c=cell.cdp;
 assert(c&&cell.editor==='vscode'&&cell.info.isolated&&cell.info.storageIsolated);
 const call=(fn,...params)=>c.evaluate('('+fn.toString()+')(...'+JSON.stringify(params)+')');
 const key=async (name,code,number,mods=0)=>{await c.key(name,code,number,mods);await sleep(210);};
 const escape=()=>key('Escape','Escape',27);
 const picker=()=>currentPicker({cell});
 const size=async(width,height)=>{
    await c.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await sleep(420);
 };
 async function status(){
   return call(()=>Array.from(document.querySelectorAll('.statusbar-item')).filter(n=>n.offsetWidth&&n.offsetHeight)
    .map(n=>{
      const label=n.querySelector('.statusbar-item-label')||n;
      const text=label.innerText.trim().replace(/\s+/g,' ');
      const bounds=label.getBoundingClientRect();
      return {text,x:Math.round(bounds.x),w:Math.round(bounds.width),
       clipped:label.scrollWidth>label.clientWidth+1||bounds.right>innerWidth+1,
       accessible:!!(label.getAttribute('aria-label')||n.getAttribute('aria-label')||text)};
    }).filter(row=>/projects ·|· (Local|Remote) ·|Ctrl\+S|SFTP · (Blocked|Restricted)/.test(row.text)));
 }
 // Measure the visible range of a critical phrase. A long trailing project name
 // can be clipped even when its identifying prefix and the rights are visible.
 async function visibleInBar(phrase){
   return call(phrase=>{
     for(const item of document.querySelectorAll('.statusbar-item')){
       if(!item.offsetWidth||!item.offsetHeight)continue;
       const label=item.querySelector('.statusbar-item-label')||item;
       const text=document.createTreeWalker(label,NodeFilter.SHOW_TEXT);
       while(text.nextNode()){
         const node=text.currentNode;
         const start=node.data.indexOf(phrase);if(start<0)continue;
         const range=document.createRange();range.setStart(node,start);range.setEnd(node,start+phrase.length);
         const r=range.getBoundingClientRect(),a=label.getBoundingClientRect(),b=item.getBoundingClientRect();
         if(r.width>0&&r.height>0&&r.left>=Math.max(0,a.left,b.left)-1&&r.right<=Math.min(a.right,b.right,innerWidth)+1&&
           item.contains(document.elementFromPoint(r.right-1,r.top+r.height/2)))return true;
       }
     }
     return false;
   },phrase);
 }
 async function roots(){
   return call(()=>Array.from(document.querySelectorAll('.monaco-list-row[role=treeitem]')).filter(n=>n.offsetWidth&&n.offsetHeight)
     .map(n=>({label:n.getAttribute('aria-label')||'',text:n.innerText.trim().replace(/\s+/g,' '),
        width:n.offsetWidth,expanded:n.getAttribute('aria-expanded'),selected:n.getAttribute('aria-selected')==='true'}))
     .filter(row=>/· (Local|Remote) ·/.test(row.label)));
 }
 async function shot(name){
   assert(/^[a-z0-9-]+$/.test(name)&&cell.process.exitCode===null&&!cell.process.signalCode);
   assert(cell.process.spawnargs.includes(cell.data)&&cell.process.spawnargs.includes(cell.extensions));
   await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:3,y:3});
   await sleep(440);
   assert(await call(title=>document.title.includes(title)&&!Array.from(document.querySelectorAll('input[type=password]'))
      .some(n=>n.offsetWidth&&n.offsetHeight),cell.opts.settings['window.title']));
   const file=name+'.png',where=path.join(cell.root,file);
   await c.screenshot(where);
   const png=await fs.readFile(where);
   const screen={file,sha256:sha256(png),bytes:png.length,width:png.readUInt32BE(16),height:png.readUInt32BE(20)};
   assert(screen.width>=960&&screen.height>=640);
   record.screens.push(screen);
 }
 async function theme(kind,uiTheme,preferred){
   const choices=(await cell.probe({op:'activityThemes'})).filter(t=>t.uiTheme===uiTheme);
   const selection=choices.find(t=>t.name===preferred)||choices[0];
   assert(selection);
   await cell.probe({op:'activitySettings',theme:selection.name});
   await waitFor(async()=>await cell.probe({op:'activityThemeKind'})===kind,'theme activation',9000);
   record.themes.push({kind,name:selection.name});await sleep(500);
 }
 async function keyboardCheck(stage,expected){
   const activeRow=async()=>call(()=>{
     const q=document.querySelector('.quick-input-widget');
     const row=q?.querySelector('.monaco-list-row.focused');
     const input=q?.querySelector('input');
     if(!q?.offsetWidth||!row?.offsetWidth||!input||input.type==='password')return null;
     const name=row.getAttribute('aria-label')||row.innerText;
     return {index:row.getAttribute('data-index'),id:row.id,
       named:!!name,role:row.getAttribute('role'),inputFocused:document.activeElement===input,
       focusLinked:!!row.id&&Array.from(q.querySelectorAll('[aria-activedescendant]')).some(n=>n.getAttribute('aria-activedescendant')===row.id),
       focusVisible:getComputedStyle(row).visibility==='visible'&&row.getBoundingClientRect().height>0};
   });
   const first=await waitFor(activeRow,'focused first action',5000);
   const q=await picker();
   assert(q.title.includes(expected)||q.rows.some(n=>n.label.includes(expected)));
   await key('ArrowDown','ArrowDown',40);
   const down=await waitFor(async()=>{const r=await activeRow();return r&&r.index!==first.index&&r;},'keyboard next item',5000);
   await shot(stage);
   await key('ArrowUp','ArrowUp',38);
   const back=await activeRow();
   const proof=record.focus[stage]={first,down,returned:back?.index===first.index};
   assert(proof.returned&&[first,down].every(r=>r.named&&r.inputFocused&&r.focusVisible&&r.focusLinked));
 }
 async function fileOptions(which,fields,screen){
   await c.send('Input.insertText',{text:'Files'});
   const row=await waitFor(async()=>{
     const q=await picker();
     return q?.rows.find(r=>r.label.includes('Files · '+which));
   },'file options for '+which,6000);
   (record.options??={})[which]=Object.fromEntries(fields.map(key=>[key,row.label.includes(key)]));
   await shot(screen);
   assert(fields.every(k=>row.label.includes(k)));
 }
 async function palette(title,screen){
   await key('P','KeyP',80,10);
   await waitFor(()=>call(()=>{const q=document.querySelector('.quick-input-widget');const i=q?.querySelector('input');
       return q?.offsetWidth&&i?.type!=='password'&&i?.value.startsWith('>');}),'command palette');
   await c.send('Input.insertText',{text:'SFTP: '+title});
   const selected=await waitFor(async()=>{
      const q=await picker();
      return q?.rows.find(r=>r.focused&&r.label.includes(title)&&r.label.includes('SFTP'));
   },'exact SFTP palette entry',6500);
   record.palette.push({title,focused:selected.focused});
   if(screen)await shot(screen);
   await key('Enter','Enter',13);
 }
 async function context(name,stage){
   const p=await waitFor(()=>call(name=>{
      const rows=Array.from(document.querySelectorAll('.monaco-list-row[role=treeitem]')).filter(n=>{
         const title=(n.getAttribute('aria-label')||n.innerText).trim();
         // Dated Activity rows can mention the same project in their description.
         return n.offsetWidth&&n.offsetHeight&&(title===name||title.startsWith(name+' · '));
      });
      if(rows.length!==1)return null;
      const n=rows[0];n.scrollIntoView({block:'nearest'});
      const r=n.getBoundingClientRect();const x=r.left+Math.min(90,r.width/2),y=r.top+r.height/2;
      if(!n.contains(document.elementFromPoint(x,y)))return null;
      return {x,y};
   },name),'matching target tree node',9000);
   await mouse(c,p.x,p.y,'right');
   const menu=await waitFor(()=>call(name=>{
     const list=Array.from(document.querySelectorAll('[role=menuitem]')).filter(n=>n.offsetWidth&&n.offsetHeight&&!n.closest('.menubar'))
       .map(n=>(n.innerText||n.textContent||'').trim().replace(/\s+/g,' ')).filter(Boolean);
     if(!list.length)return null;
     return {items:list,targetFocused:Array.from(document.querySelectorAll('.monaco-list-row[role=treeitem].focused')).some(
        n=>(n.getAttribute('aria-label')||n.innerText).includes(name))};
   },name),'target context menu',5000);
   record.menus[stage]=menu;
   assert(menu.targetFocused);
   await shot(stage);
   return menu.items.join('\n');
 }
 async function selectMenu(title){
   const p=await waitFor(()=>call(title=>{
      const items=Array.from(document.querySelectorAll('[role=menuitem]')).filter(n=>n.offsetWidth&&n.offsetHeight&&
        (n.innerText||n.textContent||'').trim().includes(title));
      if(items.length!==1)return null;
      const n=items[0],r=n.getBoundingClientRect(),x=r.left+Math.min(80,r.width/2),y=r.top+r.height/2;
      return n.contains(document.elementFromPoint(x,y))?{x,y}:null;
   },title),'menu item hit test',4500);
   await mouse(c,p.x,p.y);
   await waitFor(()=>call(()=>!Array.from(document.querySelectorAll('[role=menuitem]'))
     .some(n=>n.offsetWidth&&n.offsetHeight&&!n.closest('.menubar'))),'context menu closed',5000);
   await sleep(350);
 }
 return {call,key,escape,picker,size,status,visibleInBar,roots,shot,theme,keyboardCheck,fileOptions,palette,context,selectMenu};
}
module.exports=surface;
