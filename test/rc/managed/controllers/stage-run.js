const {Installed,resource,envFor,read,write,legacy,legacySha,root,freePort,waitFor,sleep,sha256}=require('./harness');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const startFTP = require(path.join(root,'test/fixtures/ftpServer'));

const lab=require('./netlab/lab');
const stage=process.argv[2]||'rc',editor=process.argv[3]||'vscode';
assert.match(stage,/^[a-z0-9][a-z0-9-]{0,49}$/);
assert(['vscode','cursor'].includes(editor));
const session=stage+'-'+editor+'-'+Date.now()+'-'+process.pid;
const dir=path.join(__dirname,'profiles',session);
const evidence=path.join(__dirname,'evidence',session+'.json');
const record={phase:stage,started:new Date().toISOString(),session};
const report=async msg=>{await write(evidence,record);console.log(new Date().toISOString(),msg);};
async function setUp(cell,upgrade=false) {
  await fs.mkdir(path.dirname(cell.root),{recursive:true});
  const archive=path.join(__dirname,'builds',stage,'sftp-sync-ai-1.0.0.vsix');
  const bytes=await fs.readFile(archive);
  record.bytes=bytes.length;
  const candidate=await resource(archive,sha256(bytes),'1.0.0');
  await cell.prepare(upgrade ? await resource(legacy,legacySha,'0.10.0') : candidate);
  return candidate;
}
async function ui(cell,label) {
 if(cell.cdp) return waitFor(async()=> {
    const clicked=await cell.cdp.click(label);
    if(clicked)await sleep(330);
    return clicked;
  },'button '+label,12000);
 return waitFor(async()=>{
    const items=await cell.native();
    if(items.some(i=>i.type==='ControlType.Button'&&i.name===label)){
      return cell.native('click',label);
    }
  },'button '+label,15000);
}
async function text(cell) {
 return cell.cdp ? await cell.cdp.text() : (await cell.native()).map(i=>i.name).join('\n');
}
async function waitText(cell,label,timeout=14000){
 return waitFor(async()=>(await text(cell)).includes(label),label,timeout);
}
async function choose(cell,label) {
 if(cell.cdp){await cell.cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:5,y:5});await cell.cdp.pick(label);await sleep(220);return;}
 await waitFor(async()=>{try{return await cell.native('pick',label,{partial:true});}catch{}},'pick '+label,12000);await sleep(450);
}
async function enter(cell,value){
 if(!cell.cdp){await cell.native('enter',value);await sleep(350);return;}
 await cell.cdp.key('a','KeyA',65,2);
 await cell.cdp.send('Input.insertText',{text:value});
 await cell.cdp.key('Enter','Enter',13);await sleep(320);
}
async function typeConfirm(cell,value) {
 if(cell.cdp)await ui(cell,value);else await ui(cell,value);
}
async function selectConnection(cell,command,connection,decision) {
 const job=await cell.start('sftpSyncAI.'+command,connection?[connection]:[]);
 if(decision)await ui(cell,decision);
 await cell.done(job);
}
async function start(cell,command,...args){return cell.start('sftpSyncAI.'+command,args);}
async function screenshot(cell,name) {
 if(cell.cdp)await cell.cdp.screenshot(path.join(cell.root,name+'.png'));
}
async function smoke(cell) {
 const candidate=await setUp(cell);
 const fixture=await startFTP();
 try {
  await fs.mkdir(path.dirname(cell.configFile));
  await write(cell.configFile,{name:'Studio Local',host:'127.0.0.1',port:fixture.port,protocol:'ftp',username:'test',password:'test',
    remotePath:'/site',uploadOnSave:true,watcher:{files:'**/*.watch',autoUpload:true},backup:{enabled:true,location:'local',versions:2,folder:'.history',onDelete:true}});
  await fixture.sandbox.mkdir('/site');
  await fs.writeFile(path.join(cell.workspace,'test.txt'),'seed');
  record.installation=await cell.launch();
  record.registered=cell.info.commands.filter(c=>c.startsWith('sftpSyncAI.'));
  record.missing=candidate.manifest.contributes.commands.filter(c=>!record.registered.includes(c.command)).map(c=>c.command);
  await report({install:record.installation,missing:record.missing});
  await sleep(1000);
  assert.equal(fixture.sandbox.connectionCount,0,'unexpected startup connection');
  const save=async content=>cell.probe({op:'save',file:'test.txt',content});
  const equals=async(name,value)=>(await fixture.sandbox.read('/site/'+name).catch(()=>Buffer.alloc(0))).equals(Buffer.from(value));
  await save('alpha upload');
  await waitFor(()=>equals('test.txt','alpha upload'),'Local uploadOnSave',10000);
  await fs.writeFile(path.join(cell.workspace,'note.watch'),'external');
  await waitFor(()=>equals('note.watch','external'),'watcher',10000);
  record.filesUploaded=true;
  const before=fixture.sandbox.operations.filter(o=>o.operation==='STOR').length;
  record.noDuplicate=before===2;
  await sleep(600);
  record.activityCount=(await fs.readdir(path.join(cell.storage,'access-v1/activity'),{recursive:true})).filter(f=>f.endsWith('.record')).length;
  await report({uploads:before,history:record.activityCount});
  await cell.command('workbench.view.extension.sftp');
  await sleep(850);
  await screenshot(cell,'local');
  await cell.command('sftpSyncAI.emergencyDisconnect');
  await waitFor(()=>fixture.activeConnections===0,'close');
  await save('not sent');
  await sleep(850);
  const stores=()=>fixture.sandbox.operations.filter(o=>o.operation==='STOR').length;
  assert.equal(stores(),before);
  await cell.closeEditor();
  await sleep(1100);
  record.restart=await cell.launch();
  await save('still blocked');
  await sleep(950);
  record.emergencyPersists=stores()===before;
  assert(record.emergencyPersists);
  await selectConnection(cell,'clearEmergencyBlock',undefined,'Clear Block');
  await save('after clear still blocked');
  await sleep(650);
  assert.equal(stores(),before);
  await selectConnection(cell,'connectProject',undefined,'Connect');
  await waitFor(()=>fixture.activeConnections===1,'manual sign in',9000);
  assert.equal(stores(),before);
  await save('new event');
  await waitFor(()=>equals('test.txt','new event'),'upload after explicit connect',10000);
  record.resumedWithNoReplay=stores()===before+1;
  await sleep(900);
  const close=await start(cell,'disconnectProject');
  await sleep(425);
  if((await text(cell)).includes('· Disconnect?')) await ui(cell,'Disconnect');
  await cell.done(close);
  await waitFor(()=>fixture.activeConnections===0,'voluntary disconnect');
  await report('local and stop passed');
 }finally{await fixture.close();}
}
async function main(){
 const cell=new Installed(editor,dir);
 try {
   await smoke(cell);
   record.complete=true;
 } catch(e) {
   record.error=String(e.message).split('\n')[0].slice(0,128);
   await screenshot(cell,'failure').catch(()=>{});
   throw e;
 } finally {
   await write(evidence,record);await cell.close();
 }
}
if(require.main===module)main().catch(e=>{console.error(e.message.slice(0,180),e.stack?.split('\n').slice(-2),session);process.exitCode=1;});
module.exports={Installed,resource,envFor,read,write,legacy,legacySha,root,freePort,waitFor,sleep,sha256,stage,editor,dir,session,record,report,cellSetup:setUp,ui,text,waitText,choose,enter,typeConfirm,selectConnection,start,screenshot,lab,evidence};
