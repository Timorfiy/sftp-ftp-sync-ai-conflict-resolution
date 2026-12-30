'use strict';
// Local-only qualification of an installed package. The QA extension uses real
// editor APIs. All initial bytes are published by the installed Local extension.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const iconv=require('iconv-lite');
const {Installed,resource,root,write,waitFor,sleep,sha256,stage,editor,choose,text,lab,ui,start}=require('./stage-run');
const {setRemote,remoteLogin,setting,openFile,remoteDigest,saveKey}=require('./installed-remote');
const {connect}=require('./installed-mcp');
const {readArchive,writeArchive}=require(path.join(root,'test/rc/artifacts'));
const session='editor-'+stage+'-'+editor+'-'+randomUUID();
const profile=kind=>path.join(__dirname,'profiles',session+'-'+kind);
const output=path.join(__dirname,'evidence',session+'.json');
const record={stage,editor,session,started:new Date().toISOString(),level:'Installed VSIX, scoped renderer actions, synthetic PHP formatter, OpenSSH and real workspace bytes',checks:[],cases:[]};
const initial="<?php\r\n$текст = 'Первый';\n$число =  41;\r\necho $текст;";
const normalized=text=>sha256(Buffer.from(text.replace(/\r\n/g,'\n')));
const encode=(value,codec)=>codec==='windows-1251'?iconv.encode(value,'windows-1251'):
  Buffer.concat([codec==='bom'?Buffer.from([239,187,191]):Buffer.alloc(0),Buffer.from(value)]);
const cases=['utf-8','bom','windows-1251'].map(codec=>({name:'e20-'+randomUUID()+'.php',codec}));
cases[0].name='folder-'+randomUUID()+'/'+cases[0].name;
const report=async point=>{record.checks.push(point);await write(output,record);console.log(point);};
const expectServer=(row,source)=>assert.equal(remoteDigest(row.name,'dev'),sha256(encode(source,row.codec)),'Unexpected server bytes');
const waitServer=async(row,source)=>waitFor(()=>remoteDigest(row.name,'dev')===sha256(encode(source,row.codec)),row.codec+' confirmed publication',12000);
const extra=[
 "let addHeading=false;",
 "context.subscriptions.push(vscode.languages.registerDocumentFormattingEditProvider({scheme:'sftp-sync-remote',language:'php'}, {",
 " provideDocumentFormattingEdits(d) {",
 "   const text=d.getText();",
 "   if(!d.uri.path.split('/').pop().startsWith('e20-'))return [];",
 "   if(addHeading)return [vscode.TextEdit.replace(new vscode.Range(d.positionAt(0),d.positionAt(text.length)),'<!-- Heading -->'+(d.eol===vscode.EndOfLine.CRLF?'\\r\\n':'\\n')+text)];",
 "   return [vscode.TextEdit.replace(new vscode.Range(d.positionAt(0),d.positionAt(text.length)),text.replace('  41;', ' 41;'))];",
 " }}));",
].join('\n');
class EditorProfile extends Installed {
 async install(file) {
   if(path.basename(file)==='probe.vsix'){
     const entries=await readArchive(file);
     let source=entries.get('extension/extension.js').toString('utf8');
     source=source.replace('  const token = crypto.randomBytes(32)',extra+'\n  const token = crypto.randomBytes(32)');
     source=source.replace("if (request.op === 'info') return info();",[
       "if (request.op === 'info') return info();",
       "if(request.op==='nativeEditCommand'){",
       " const d=vscode.window.activeTextEditor?.document;",
       " if(!d || d.uri.scheme!=='sftp-sync-remote'||!['undo','redo','editor.action.formatDocument','workbench.action.files.saveAll'].includes(request.command))throw Error('Missing fixture document');",
       " await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');",
       " addHeading=request.command==='editor.action.formatDocument'&&request.addHeading===true;",
       " try {await vscode.commands.executeCommand(request.command);return true;}finally{addHeading=false;}",
       "}",
       "if(request.op==='editorDiagnostics'){",
       " const d=vscode.window.activeTextEditor?.document;",
       " return {active:d?.uri.scheme==='sftp-sync-remote', nameMatches:d?.uri.path==='/'+request.name, opaque:/^[a-f0-9]{64}$/.test(d?.uri.authority||''),",
       " encoding:d?.encoding,eol:d?.eol===vscode.EndOfLine.CRLF?'CRLF':'LF',autoSave:vscode.workspace.getConfiguration('files').get('autoSave'),",
       " autoSaveDelay:vscode.workspace.getConfiguration('files').get('autoSaveDelay'),",
       " history:vscode.workspace.getConfiguration('workbench.localHistory').get('enabled')};",
       "}",
     ].join('\n'));
     assert(source.includes('registerDocumentFormattingEditProvider'));
     entries.set('extension/extension.js',Buffer.from(source));
     const mine=path.join(this.root,'qa-editor.vsix');
     await writeArchive(mine,entries);
     return super.install(mine);
   }
   return super.install(file);
 }
}
async function seed(candidate) {
  const cell=new Installed('vscode',profile('seed'),{external:false});
  try {
    await cell.prepare(candidate);
    const ssh=lab.ssh('full','none');
    assert.equal(ssh.host,'127.0.0.1');
    await fs.mkdir(path.dirname(cell.configFile));
    await write(cell.configFile,{protocol:'sftp',name:'Editor Seed',host:ssh.host,port:ssh.port,username:ssh.username,
      privateKeyPath:lab.file('client'),remotePath:lab.paths('dev').root,uploadOnSave:false,conflictCheck:false,watcher:{files:false}});
    for(const row of cases){
       const file=path.join(cell.workspace,row.name);
       await fs.mkdir(path.dirname(file),{recursive:true});
       await fs.writeFile(file,encode(initial,row.codec));
    }
    record.seed=await cell.launch();
    await report('seed install');
    await connect(cell);
    for(const row of cases){
       await cell.command('sftpSyncAI.upload.file',[{file:row.name}]);
       await waitServer(row,initial);
    }
    await cell.command('sftpSyncAI.disconnectProject');
    await report('seed via installed Local commands');
  } finally {await cell.close();}
}
async function cached(cell,row) {
 const dir=path.join(cell.storage,'access-v1','remote-cache',cell.connectionId);
 for(const name of (await fs.readdir(dir)).filter(n=>n.endsWith('.work'))){
    const value=await fs.readFile(path.join(dir,name));
    assert.equal(value.subarray(0,4).toString(),'RMC1');
    const start=40+value.readUInt32BE(4);
    const header=value.subarray(40,start);
    assert.equal(sha256(header),value.subarray(8,40).toString('hex'));
    const meta=JSON.parse(header.toString());
    if(meta.path!==row.name)continue;
    const bytes=value.subarray(start,start+meta.localSize);
    assert.equal(sha256(bytes),meta.localHash);
    return {hash:meta.localHash,base:meta.baseHash,status:meta.status,bytes:meta.localSize,bom:meta.bom,encoding:meta.encoding};
 }
 return null;
}
const current=cell=>cell.probe({op:'remoteState'});
const edit=(cell,before,after)=>cell.probe({op:'remoteEdit',before,after});
const auto=(cell,mode)=>cell.probe({op:'autoSave',mode});
const action=(cell,command)=>cell.probe({op:'nativeEditCommand',command});
async function waitSaved(cell,row,source,step){
 const hex=sha256(encode(source,row.codec));
 return waitFor(async()=>{
  const state=await current(cell), copy=await cached(cell,row);
  return state.found&&!state.dirty&&state.normalizedHash===normalized(source)&&copy?.hash===hex&&copy;
 },row.codec+' '+step,10000);
}
async function key(cell){
 await cell.command('workbench.action.focusActiveEditorGroup');
 await sleep(220);
 await saveKey(cell);
}
async function runCase(cell,row) {
 const id=cell.connectionId;
 const result={codec:row.codec,file:row.name,checks:[]};
 const check=async(step,source)=>{
   const copy=await waitSaved(cell,row,source,step);expectServer(row,initial);
   result.checks.push({step,copy});await write(output,record);
 };
 record.cases.push(result);
 await report(row.codec+' starting');
 if(row.codec==='windows-1251')await setting(cell,id,'Text Encoding','Windows-1251');
 await auto(cell,'afterDelay');
 const opened=await openFile(cell,id,row.name);
 assert.equal(opened.lang,'php');assert.equal(opened.normalizedHash,normalized(initial));
 const diagnostics=await cell.probe({op:'editorDiagnostics',name:row.name});
 assert(diagnostics.nameMatches&&diagnostics.opaque&&diagnostics.autoSave==='afterDelay');
 result.editor=diagnostics;
 await check('open',initial);
 await auto(cell,'off');
 assert((await edit(cell,'41;','39;')).dirty);
 const reload=await start(cell,'reloadFromServer');
 await ui(cell,'Reload from Server');
 await cell.done(reload);
 await check('Reload editor-only draft, unchanged server',initial);
 await auto(cell,'afterDelay');
 const updated=initial.replace('Первый','Второй');
 await edit(cell,'Первый','Второй');
 await check('Auto Save',updated);
 await action(cell,'undo');await check('Undo',initial);
 await action(cell,'redo');await check('Redo',updated);
 const formatted=updated.replace('  41;', ' 41;');
 await action(cell,'editor.action.formatDocument');await check('Format Document',formatted);
 const headed='<!-- Heading -->'+(diagnostics.eol==='CRLF'?'\r\n':'\n')+formatted;
 await cell.probe({op:'nativeEditCommand',command:'editor.action.formatDocument',addHeading:true});
 await check('Formatter adds a line before mixed endings',headed);
 await action(cell,'undo');await check('Undo formatter heading',formatted);
 await action(cell,'redo');await check('Redo formatter heading',headed);
 await action(cell,'undo');await check('Remove heading before publication',formatted);
 await auto(cell,'off');
 const programmed=formatted.replace('41;','42;');
 await edit(cell,'41;','42;');await cell.probe({op:'remoteSave'});await check('Document.save',programmed);
 const savedAll=programmed.replace('42;','43;');
 await edit(cell,'42;','43;');await action(cell,'workbench.action.files.saveAll');await check('Save All',savedAll);
 await auto(cell,'afterDelay');
 const final=savedAll.replace('43;','44;');
 await edit(cell,'43;','44;');await check('Auto Save before key',final);
 await key(cell);await waitServer(row,final);
 const sent=await waitFor(async()=>{const copy=await cached(cell,row);return copy?.status==='clean'&&copy.hash===sha256(encode(final,row.codec))&&copy;},'confirmed clean');
 result.saved=sent;
 await report(row.codec+' published');
 await cell.command('workbench.action.closeActiveEditor');await sleep(450);
 const restored=await openFile(cell,id,row.name);
 assert.equal(restored.normalizedHash,normalized(final));
 expectServer(row,final);result.reopened=true;
 if(row.codec!=='windows-1251'){await cell.command('workbench.action.closeActiveEditor');return;}
 const invalid=final.replace('Второй','Второй😀');
 await edit(cell,'Второй','Второй😀');await sleep(1450);
 const refused=await current(cell);
 assert.equal(refused.normalizedHash,normalized(invalid));assert.equal(refused.dirty,true);
 assert.deepEqual(await cached(cell,row),sent);expectServer(row,final);
 result.unrepresentable={preservedInput:true,untouchedCache:true,untouchedServer:true};
 await report('invalid code point kept');
 await cell.command('notifications.clearAll').catch(()=>{});
 await edit(cell,'Второй😀','Второй');
 await cell.probe({op:'remoteSave'});await waitSaved(cell,row,final,'repaired');
 const local=final.replace('44;','45;');
 await edit(cell,'44;','45;');const before=await waitSaved(cell,row,local,'persisted edit');
 expectServer(row,final);
 await auto(cell,'off');
 const unsaved=local.replace('45;','46;');
 await edit(cell,'45;','46;');await sleep(5400);
 const dirty=await current(cell);assert(dirty.dirty);assert.equal(dirty.normalizedHash,normalized(unsaved));
 assert.deepEqual(await cached(cell,row),before);
 await report('ready for actual forced restart');
 await cell.closeEditor();await sleep(1350);
 record.restarted=await cell.launch();
 assert.equal(record.restarted.sha256,record.installation.sha256);
 await cell.descriptor();
 assert.deepEqual(await cached(cell,row),before);
 expectServer(row,final);
 await sleep(1750);
 const direct=await current(cell);
 const reopenedThroughList=!direct.found;
 if(reopenedThroughList){
    const restoredTabs=await cell.probe({op:'tabs'});
    result.restoredDirtyTab=restoredTabs.some(tab=>tab.dirty&&tab.uri?.startsWith('sftp-sync-remote:'));
    const job=await cell.start('sftpSyncAI.unpublishedChanges',[id]);
    await choose(cell,row.name);await choose(cell,'Open Working Copy');await cell.done(job);
    await sleep(1100);
 }
 const after=await waitFor(async()=>{const info=await current(cell);return info.found&&info;},'restored Remote editor',13000);
 result.recovery={savedCache:true,restoredDirty:after.dirty,restoredText:after.normalizedHash===normalized(unsaved),reopenedThroughList};
 await report('restarted offline');
 assert(result.recovery.restoredText&&result.recovery.restoredDirty,'Hot Exit did not restore pending input');
 await key(cell);await waitSaved(cell,row,unsaved,'offline local save');
 expectServer(row,final);
 result.recovery.offlineNoPublish=true;
 await report('recovered and saved without server login');
}
async function main(){
 console.log(session);
 const file=path.join(__dirname,'builds',stage,'sftp-sync-ai-1.0.0.vsix'),bytes=await fs.readFile(file);
 const candidate=await resource(file,sha256(bytes),'1.0.0');
 record.sha256=candidate.sha;
 await seed(candidate);
 const cell=new EditorProfile(editor,profile('remote'),{settings:{'editor.formatOnSave':false,'workbench.localHistory.enabled':true,'php.validate.enable':false,'chat.disableAIFeatures':true}});
 try{
    await cell.prepare(candidate);
    record.installation=await cell.launch();
    await cell.descriptor();await report('Remote install');
    const {base,paths}=await setRemote(cell,'dev','Review '+randomUUID().slice(-6));
    cell.connectionId=base.connectionId;
    await report('Remote setup');
    record.auth=await remoteLogin(cell,cell.connectionId,false);
    await report('Remote authenticated');
    await setting(cell,cell.connectionId,'Private Staging Directory',paths.private,'Confirm Private Directory');
    await setting(cell,cell.connectionId,'Ctrl+S','Save to server');
    await report('Settings confirmed');
    for(const row of cases)await runCase(cell,row);
    assert.equal((await fs.readdir(cell.workspace)).length,0);
    record.noMirror=true;record.complete=true;await report('all cases verified');
 } catch(error) {
    if(cell.process) {
      record.observed=await current(cell).catch(()=>undefined);
      const screen=await text(cell).catch(()=>'');
      record.messages=['encoding_unrepresentable','Offline','Local changes','Could not save','Failed to save','unsupported','Check','Conflict','Needs verification','Set Up Project Access','Connection name','SSH server name','TCP port','SSH username','Authentication','Use Once','Confirm Private Directory','Open Working Copy'].filter(x=>screen.includes(x));
    }
    throw error;
 }finally{await cell.close();}
}
main().catch(e=>{
 record.failure={code:e.code,step:record.checks.at(-1),reason:e.message.startsWith('Timed out:')?e.message.slice(0,128):'Assertion or operation failed',at:e.stack?.match(/remote-editor-run\.js:(\d+)/)?.[1]};
 console.error(record.failure,record.messages);
 process.exitCode=1;
}).finally(async()=>{record.finished=new Date().toISOString();await write(output,record);});
