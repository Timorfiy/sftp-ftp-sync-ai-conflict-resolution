'use strict';
const assert=require('node:assert/strict');
const {sleep}=require('../stage-run');

// Count rendered workbench notifications and new prompt surfaces. Observe only
// the isolated renderer. Keep classes and counts, never input or command text.
module.exports=async function notices(context,phase,work){
 const {cell,view,record}=context;
 await cell.command('notifications.clearAll');await sleep(600);
 await view.call(()=>{
   const seen=new WeakSet(),actions=new WeakSet();
   let wasQuick=false,wasDialog=false;
   const counts={all:0,product:0,hints:0,hintActions:0,prompts:0,dialogs:0,errors:0,actionable:0};
   const visible=n=>!!(n?.offsetWidth&&n?.offsetHeight);
   function scan(){
     const q=visible(document.querySelector('.quick-input-widget'));
     const d=visible(document.querySelector('.monaco-dialog-box'));
     if(q&&!wasQuick)counts.prompts++;
     if(d&&!wasDialog)counts.dialogs++;
     wasQuick=q;wasDialog=d;
     for(const n of document.querySelectorAll('.notification-toast')){
       const body=n.innerText;
       if(!body||!visible(n))continue;
       if(!seen.has(n)){counts.all++;seen.add(n);}
       if(!/SFTP Sync AI|SFTP ·|SFTP:|Orchid Books|Ledger Press|Choose AI access to allow project tools/i.test(body))continue;
       const item=n.querySelector('.notifications-list')||n;
       if(!actions.has(item)){
         counts.product++;
         if(body.includes('Choose AI access to allow project tools'))counts.hints++;
         if(n.querySelector('.codicon-error,.codicon-warning'))counts.errors++;
         actions.add(item);
       }
       for(const button of n.querySelectorAll('button,.monaco-button')){
         if(actions.has(button)||!visible(button)||!button.innerText.trim())continue;
         actions.add(button);counts.actionable++;
         if(button.innerText.includes('Manage AI Permissions'))counts.hintActions++;
       }
     }
   }
   const observer=new MutationObserver(scan);
   observer.observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});
   window.__qaSftpNoticeStop=()=>{scan();observer.disconnect();delete window.__qaSftpNoticeStop;return counts;};
   scan();
 });
 try{
   await work();
   await sleep(600);
 }finally{
   const counts=await view.call(()=>window.__qaSftpNoticeStop());
   record.notices[phase]=counts;
 }
 return record.notices[phase];
};
module.exports.quiet=counts=>{
 assert.equal(counts.product,0);
 assert.equal(counts.prompts,0);
 assert.equal(counts.dialogs,0);
};
