'use strict';
const assert=require('node:assert/strict');
const {waitFor,sleep,text}=require('../stage-run');
async function folderState(ctx,expected,phase,options={}){
 const {cell,saved,note}=ctx;
 const expectedNames=expected.join('/');
 const old=options.before;
 const choices=[];
 let last;
 const at=Date.now();
 await waitFor(async()=>{
  last=await cell.state().catch(()=>undefined);
  if(Date.now()-at>700){
    const labels=await cell.buttons().catch(()=>[]);
    let ok=labels.find(n=>/^(Yes, I trust (the authors|these folders)|Trust Folder|Trust Workspace|Trust and Open|Yes, I trust|Open and Trust|Trust and Continue|Trust and Reload|Restart Extensions|Reload Window|Restart Extension Host)/.test(n));
    if(labels.includes('Yes')&&labels.includes('No')){
       const body=await text(cell).catch(()=>'');
       if(/adding files that are not currently trusted|trust the authors of these new files/i.test(body)){
         if(!saved.pendingTrust?.[phase]){
           const available=await ctx.listed().catch(()=>undefined);
           (saved.pendingTrust??={})[phase]={trusted:last?.trusted,observedPid:last?.pid,
             callerError:available?.error?.code,listed:available?.workspaces?.length};
           await cell.shot('permission-'+phase);
         }
         ok=options.deny?'No':'Yes';
       }
    }
    if(ok&&options.accept!==false&&choices.length<4){
      if(await cell.click(ok).catch(()=>false))choices.push(ok);
      await sleep(350);
      return false;
    }
  }
  if(Date.now()-at>700&&last&&last.roots.join('/')===expectedNames&&(!options.newHost||last.pid!==old?.pid)&&
      (options.trust===undefined||last.trusted===options.trust))return true;
  return false;
 },'state '+phase,35000);
 await sleep(650);
 const state=await cell.capture(phase);
 (saved.changes??={})[phase]={choices,hostsChanged:old?state.pid!==old.pid:undefined,
    windowStayed:cell.process.pid===saved.editorPid,elapsedMs:Date.now()-at};
 await note(phase);
 return state;
}
async function setFolders(ctx,keys,phase){
 const {cell,saved}=ctx;
 const before=await cell.state();
 const action=await cell.probe({op:'rootChange',roots:keys});
 (saved.folderActions??={})[phase]=action;
 // Removing the first root restarts the Extension Host. Its predecessor
 // can already report the new folder list while its probe is closing.
 return folderState(ctx,keys,phase,{before,trust:true,newHost:before.roots[0]!==keys[0]});
}
async function route(ctx,expected,options={}){
 const {cell,listed}=ctx;
 const result=await waitFor(async()=>{
  const discovery=await listed().catch(()=>undefined);
  if(!discovery?.ok||!Array.isArray(discovery.workspaces))return;
  const roots=Object.fromEntries(discovery.workspaces.map(w=>{
     const slot=Object.keys(cell.slots).find(k=>cell.slots[k].toLowerCase()===w.root.toLowerCase());
     assert(slot);
     return [slot,w];
  }));
  if(Object.keys(roots).length!==expected.length||!expected.every(k=>roots[k]&&
      (options.invalid?.includes(k)?roots[k].connections.length===0:roots[k].connections.length===1)))return;
  return roots;
 },'MCP discovery '+expected.join('-'),17000);
 return result;
}
const key=w=>({workspace:w.bucket,connectionId:w.connections[0].connectionId});
async function active(ctx,roots,slot){
 const target=key(roots[slot]);
 const data=await ctx.client.run('get_capabilities',target);
 assert(data.ok&&data.name===ctx.names[slot]);
 return {...target,sessionId:data.sessionId};
}
module.exports={folderState,setFolders,route,key,active};
