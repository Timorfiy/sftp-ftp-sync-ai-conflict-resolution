'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {Installed,resource,write,read,waitFor,sleep,sha256,choose,start,text}=require('./stage-run');
const {saveKey,remoteDigest}=require('./installed-remote');
const id=process.argv[4];
assert(/^editor-[a-z\d-]+-cursor-[a-f0-9-]{36}$/.test(id));
const evidenceFile=path.join(__dirname,'evidence',id+'.json');
const dir=path.join(__dirname,'profiles',id+'-remote');
const resume={at:new Date().toISOString()};
const cell=new Installed('cursor',dir);
const base="<?php\r\n$текст = 'Второй';\n$число = 44;\r\necho $текст;";
const normalized=x=>sha256(Buffer.from(x.replace(/\r\n/g,'\n')));
const encode=text=>require('iconv-lite').encode(text,'windows-1251');
async function main(){
 const previous=await read(evidenceFile);
 const row=previous.cases.at(-1);
 assert.equal(row.codec,'windows-1251');
 const archive=path.join(__dirname,'builds',previous.stage,'sftp-sync-ai-1.0.0.vsix');
 cell.candidate=await resource(archive,previous.sha256,'1.0.0');
 cell.version=previous.installation.release;
 try{
   resume.audit=await cell.launch();await cell.descriptor();await sleep(1250);
   const sdk=await cell.mcp('launcher',true);
   const ws=(await sdk.run('conflicts_workspaces',{})).workspaces[0];
   const project=ws.connections.find(c=>c.fileMode==='remote');
   const caps=await sdk.run('get_capabilities',{workspace:ws.bucket,connectionId:project.connectionId});
   resume.serverOffline=caps.transports.ssh==='disconnected';
   const doc=()=>cell.probe({op:'remoteState'});
   const describe=async()=>{
      const active=await doc();
      return {found:active.found,dirty:active.dirty,hasSaved:active.normalizedHash===normalized(base.replace('44;','45;')),hasRestored:active.normalizedHash===normalized(base.replace('44;','46;'))};
   };
   resume.initial=await describe();
   const tabs=await cell.probe({op:'tabs'});
   resume.editorTabs=tabs.map(t=>({remote:t.uri?.startsWith('sftp-sync-remote:'),dirty:t.dirty,type:t.type}));
   await cell.command('workbench.action.focusActiveEditorGroup');await sleep(800);
   resume.afterFocus=await describe();
   if(!resume.afterFocus.found){
      const job=await start(cell,'unpublishedChanges',project.connectionId);
      await choose(cell,row.file);
      await choose(cell,'Open Working Copy');await cell.done(job);
      await sleep(1450);
   }
   resume.afterOpen=await describe();
   assert(resume.afterOpen.found);
   assert(resume.serverOffline);
   assert(resume.afterOpen.hasSaved||resume.afterOpen.hasRestored);
   if(resume.afterOpen.dirty&&resume.afterOpen.hasRestored){
     await cell.command('workbench.action.focusActiveEditorGroup');await sleep(600);
     resume.focused=(await cell.native()).filter(n=>n.focused).map(n=>n.type);
     try { await saveKey(cell); }
     catch(error){resume.keyError=/changing_foreground/.test(error.message)?'foreground changed':'key failed';}
     await sleep(900);
     resume.afterKey=await describe();
     if(resume.afterKey.dirty && resume.afterKey.hasRestored){
       const page=await text(cell);
       resume.messages=['Failed to save','could not be read','Local save failed','Keep this editor','Offline','Check the destination','This document belongs','Reopen the working copy','The document changed','encoding_unrepresentable'].filter(msg=>page.includes(msg));
       await cell.command('sftpSyncAI.remoteSave');
       resume.afterCommand=await describe();
     }
     await waitFor(async()=>!(await doc()).dirty,'forced recovery save',5000);
     const folder=path.join(cell.storage,'access-v1','remote-cache',project.connectionId);
     let matches=false;
     for(const file of (await fs.readdir(folder)).filter(f=>f.endsWith('.work'))){
        const bytes=await fs.readFile(path.join(folder,file));const start=40+bytes.readUInt32BE(4);
        const header=JSON.parse(bytes.subarray(40,start));
        if(header.path===row.file)matches=bytes.subarray(start,start+header.localSize).equals(encode(base.replace('44;','46;')));
     }
     resume.offlineLocalSave=matches;
   }
   resume.unchangedServer=remoteDigest(row.file,'dev')===sha256(encode(base));
   assert(resume.unchangedServer);
   assert.deepEqual(await fs.readdir(cell.workspace),[]);
   resume.finished=true;
 }finally{await cell.close();}
}
main().catch(e=>{resume.error={code:e.code,reason:e.message.startsWith('Timed out:')?e.message.slice(0,128):'operation',at:e.stack?.match(/editor-recovery\.js:(\d+)/)?.[1]};process.exitCode=1;}).finally(async()=>{await write(path.join(__dirname,'evidence',id+'-recovery-'+Date.now()+'.json'),resume);console.log({...resume,audit:undefined});});
