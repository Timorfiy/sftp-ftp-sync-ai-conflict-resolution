'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const {stage,editor,write,cellSetup,waitFor,sleep}=require('./stage-run');
const {RootEditor}=require('./rootsqa/editor');
const startFTP=require('../../test/fixtures/ftpServer');
const guid=process.argv[4], mode=process.argv[5];
assert(/^[a-zA-Z0-9._-]{1,60}$/.test(stage)&&!stage.includes('..')&&/^[a-f0-9-]{36}$/.test(guid));
assert(['vscode','cursor'].includes(editor)&&['multi','trust','disabled','hooks'].includes(mode));
const session=['roots',stage,editor,mode,guid].join('-');
const output=path.join(__dirname,'evidence',session+'.json');
const saved={stage,editor,mode,session,started:new Date().toISOString(),editorStates:{},checks:[],findings:[]};
const profile=path.join(__dirname,'profiles',session);
const cell=new RootEditor(editor,profile,mode,saved);
const fixtures={};
const file=(slot,name)=>path.join(cell.slots[slot],name);
const configFile=slot=>file(slot,'.vscode/sftp.json');
const names={A:'Root Ember',B:'Root Rain',C:'Root Fern',E:'Root Dawn'};
const config=(slot,target=slot)=>({name:names[slot],host:'127.0.0.1',port:fixtures[target].port,username:'test',password:'test',
  protocol:'ftp',remotePath:'/site',uploadOnSave:true,downloadOnOpen:false,conflictCheck:false,
  watcher:{files:'**/*.watch',autoUpload:true}});
const stores=f=>f.sandbox.operations.filter(o=>o.operation==='STOR').map(o=>o.target);
const metrics=()=>Object.fromEntries(Object.entries(fixtures).map(([k,f])=>[k,{connections:f.sandbox.connectionCount,
    active:f.activeConnections,uploads:stores(f).length}]));
const snapshot=async()=>{saved.metrics=metrics();await write(output,saved);};
const note=async text=>{saved.checks.push(text);await snapshot();};
const changed=async(slot,target=slot,extra={})=>write(configFile(slot),{...config(slot,target),...extra});
const save=async(slot,name,content)=>cell.probe({op:'rootSave',slot,file:name,content});
const upload=async(slot,name)=>cell.probe({op:'rootUpload',slot,file:name});
const read=async(target,name)=>fixtures[target].sandbox.read('/site/'+name).then(b=>b.toString(),()=>undefined);
const expect=async(target,name,value)=>waitFor(async()=>await read(target,name)===value,'fixture '+target+' '+name,13000);
async function exercise(){
 if(editor==='cursor'){
   assert.equal(process.env.SFTP_CURSOR_QA_DESKTOP,'SftpEditorTest_'+guid.replace(/-/g,''));
   await exec(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),[
    '-NoProfile','-NonInteractive','-File',path.join(__dirname,'cursorqa/identity.ps1')],{cwd:__dirname,windowsHide:true,timeout:14000});
   saved.privateDesktop=true;
 }
 await note('isolated process');
 const candidate=await cellSetup(cell);
 for(const name of ['TEMP','TMP','TMPDIR'])process.env[name]=cell.env.TEMP;
 saved.sha256=candidate.sha;
 const targets=mode==='multi'?['A','B','C','D','E']:['A'];
 for(const alias of targets){
   const f=fixtures[alias]=await startFTP();
   await f.sandbox.mkdir('/site');
   if(alias==='D')continue;
   await fs.mkdir(path.dirname(configFile(alias)),{recursive:true});
   await changed(alias);
   for(const name of ['file.txt','old.txt','blocked.txt','ready.txt','test.txt'])
      await fs.writeFile(file(alias,name),'synthetic '+alias+' '+name+'\n');
 }
 if(mode!=='multi')await require('./rootsqa/hooks').prepare({cell,file,fixtures,changed});
 if(mode==='trust')await write(file('A','.vscode/settings.json'),{'sftp.externalMcp.enable':true});
 await note('installed candidate and loopback fixtures');
 saved.audit=await cell.launch();
 saved.editorPid=cell.process.pid;
 await sleep(650);
 const initial=await cell.capture('initial');
 await note('verified editor');
 const client=await cell.mcp('launcher',false);
 const listed=()=>client.run('conflicts_workspaces',{});
 const ctx={cell,client,saved,initial,fixtures,config,changed,configFile,file,metrics,stores,read,save,upload,expect,
   listed,names,note};
 await require('./rootsqa/'+(mode==='disabled'?'trust':mode))(ctx);
 saved.complete=true;
}
async function main(){
 try{await exercise();}
 catch(e){
   if(cell.process&&cell.info){
     saved.lastButtons=await cell.allowedLabels().catch(()=>[]);
     await cell.capture('interrupted').catch(()=>{});
     await cell.shot('interrupted').catch(()=>{});
   }
   throw e;
 }finally{
   try {await cell.close();}
   finally {
     saved.disconnected=metrics();
     await Promise.all(Object.values(fixtures).map(f=>f.close()));
   }
   saved.closed=true;
 }
}
main().catch(e=>{saved.issue={step:saved.checks.at(-1),code:e.code,
  reason:/^Owned UI: [a-z_0-9]+$|^Timed out: [a-zA-Z0-9 ._-]+$/.test(e.message)?e.message:'operation failed',
  kind:e.name,cause:e.cause?.code,location:e.stack?.match(/(installed-roots-worker|editor|multi|trust|hooks|shared|harness|cdp|stage-run)\.js:(\d+)/)?.[0]};process.exitCode=1;})
 .finally(async()=>{saved.finished=new Date().toISOString();await snapshot();});
