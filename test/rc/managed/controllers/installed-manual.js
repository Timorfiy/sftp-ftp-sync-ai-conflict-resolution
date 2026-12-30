'use strict';
// Run separately from the other B steps:
//   node installed-manual.js <candidate-directory> vscode
// Only the installed extension publishes. sha256sum provides independent,
// read-only verification against the isolated bench account.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const {Installed,write,waitFor,sleep,sha256,stage,editor,cellSetup,lab}=require('./stage-run');
const {setRemote,remoteLogin,setting,remoteDigest}=require('./installed-remote');
const {connect}=require('./installed-mcp');

function pdf(text) {
  const section='BT /F1 14 Tf 25 100 Td ('+text+') Tj ET\n';
  const lines=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length '+Buffer.byteLength(section)+' >>\nstream\n'+section+'endstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let output='%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const xref=['0000000000 65535 f '];
  for (const [index,object] of lines.entries()) {
    xref.push(String(output.length).padStart(10,'0')+' 00000 n ');
    output+=(index+1)+' 0 obj\n'+object+'\nendobj\n';
  }
  const position=output.length;
  output+='xref\n0 '+xref.length+'\n'+xref.join('\n')+'\ntrailer\n<< /Size '+xref.length+
    ' /Root 1 0 R >>\nstartxref\n'+position+'\n%%EOF\n';
  return Buffer.from(output,'latin1');
}

async function makeFixtures(ctx){
  const {cell,prefix}=ctx;
  const dir=path.join(cell.root,'source');
  await fs.mkdir(dir);
  const local=(name)=>path.join(dir,name);
  const names=['черновик A.png','example B.jpg'];
  const command=[
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Drawing',
    'foreach($name in @("A.png","B.jpg")){',
    '$image=[Drawing.Bitmap]::new(32,24)',
    'try {',
    'for($x=0;$x -lt 32;$x++){for($y=0;$y -lt 24;$y++){$image.SetPixel($x,$y,[Drawing.Color]::FromArgb(7*$x,9*$y,(3*$x+2*$y)%256))}}',
    '$format=if($name.EndsWith(".png")){[Drawing.Imaging.ImageFormat]::Png}else{[Drawing.Imaging.ImageFormat]::Jpeg}',
    '$image.Save([IO.Path]::Combine($env:SFTP_RC_ROOT,"source",$name),$format)',
    '}finally{$image.Dispose()}',
    '}',
  ].join('\n');
  await exec(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,env:cell.env,cwd:dir,timeout:15000});
  await fs.rename(local('A.png'),local(names[0]));await fs.rename(local('B.jpg'),local(names[1]));
  ctx.images=await Promise.all(names.map(async name=>{
    const location=local(name);
    const bytes=await fs.readFile(location);
    return {name,file:location,bytes,sha:sha256(bytes)};
  }));
  ctx.sourceFile=local('replacement '+prefix+'.pdf');
  ctx.replacement=pdf('Revised transfer '+prefix);
  await fs.writeFile(ctx.sourceFile,ctx.replacement);
  ctx.legacyName='данные 1251.txt';
  ctx.legacyBytes=Buffer.from('cff0e8e2e5f20d0a6c696e650aecca','hex');
  ctx.legacyFile=local(ctx.legacyName);
  await fs.writeFile(ctx.legacyFile,ctx.legacyBytes);
  ctx.downloads=path.join(cell.root,'downloads');
  await fs.mkdir(ctx.downloads);
}

function serverHash(name) {
  try {return remoteDigest(name,'bench');} catch{return undefined;}
}

async function seed(ctx) {
  const test=new Installed('vscode',ctx.cell.root+'-seed',{external:false});
  try {
    await test.prepare(ctx.candidate);
    const ssh=lab.ssh('full','none');
    assert.equal(ssh.host,'127.0.0.1');
    const remotePath=lab.paths('bench').root;
    assert.equal(remotePath,'/home/lab/bench/public');
    await fs.mkdir(path.dirname(test.configFile));
    await write(test.configFile,{protocol:'sftp',name:'Seed manual transfer',host:ssh.host,port:ssh.port,username:ssh.username,
      privateKeyPath:lab.file('client'),remotePath,uploadOnSave:false,conflictCheck:false,watcher:{files:false}});
    const file=ctx.folder+'/'+ctx.pdfName;
    ctx.original=ctx.initialPdf || pdf('Initial transfer '+ctx.prefix);
    const source=path.join(test.workspace,file);
    await fs.mkdir(path.dirname(source));
    await fs.writeFile(source,ctx.original);
    ctx.out.seed=await test.launch();
    await connect(test);
    await test.command('sftpSyncAI.upload.file',[{file}]);
    await waitFor(()=>serverHash(file)===sha256(ctx.original),'initial PDF on isolated server',14000);
    await test.command('sftpSyncAI.disconnectProject');
    ctx.out.initialPDF={sha256:sha256(ctx.original),bytes:ctx.original.length,verified:true};
    await ctx.report('seed uploaded through installed package');
  } finally {await test.close();}
}

async function runManual(stageName=stage) {
  assert(/^[a-zA-Z0-9._-]+$/.test(stageName)&&!stageName.includes('..')&&stageName===stage&&editor==='vscode');
  assert(/^synclab-[a-f0-9]{12}$/.test(lab.read().id));
  const id=randomUUID(),prefix=id.slice(0,12);
  const session='manual-'+stageName+'-'+id;
  const dir=path.join(__dirname,'profiles',session);
  const evidence=path.join(__dirname,'evidence',session+'.json');
  const out={session,stage:stageName,started:new Date().toISOString(),checks:[],method:'Installed VSIX, native Remote Explorer, hidden VS Code renderer, synthetic private OpenSSH bench'};
  const cell=new Installed(editor,dir,{settings:{
    'files.simpleDialog.enable':true,'window.dialogStyle':'custom','window.titleBarStyle':'custom','window.menuStyle':'custom',
    'workbench.list.openMode':'singleClick','chat.disableAIFeatures':true,'files.autoSave':'off',
  }});
  const ctx={cell,out,prefix,session,folder:'00-manual-'+prefix,pdfName:'guide-'+prefix+'.pdf',hash:serverHash,
    report:async step=>{out.checks.push(step);await write(evidence,out);console.log(step);}};
  console.log(session);
  try{
    ctx.candidate=await cellSetup(cell);
    out.sha256=ctx.candidate.sha;out.bytes=(await fs.stat(ctx.candidate.file)).size;
    await makeFixtures(ctx);
    await seed(ctx);
    out.editor=await cell.launch();
    assert(out.editor.isolated&&out.editor.storageIsolated&&out.editor.trust&&out.editor.trustEnabled&&out.editor.sha256===out.sha256);
    await cell.descriptor();
    const name=ctx.label='Bench '+prefix;
    const remote=await setRemote(cell,'bench',name);
    ctx.connectionId=remote.base.connectionId;
    assert.equal(remote.paths.root,lab.paths('bench').root);
    out.login=await remoteLogin(cell,ctx.connectionId,false);
    await setting(cell,ctx.connectionId,'Private Staging Directory',remote.paths.private,'Confirm Private Directory');
    const caps=await remote.client.run('get_capabilities',remote.base);
    assert.equal(caps.fileMode,'remote');assert.equal(caps.state,'policyRequired');assert(!caps.sessionId);
    out.noAiGrant=true;
    await cell.command('workbench.view.extension.sftp');
    await sleep(900);
    await ctx.report('isolated Remote ready');
    await require('./installed-manual-ui').manual(ctx);
    out.complete=true;await ctx.report('completed');
  }catch(error){
    out.failure={reason:safeError(error),at:error.stack?.match(/installed-manual(?:-ui)?\.js:(\d+)/)?.[1]};
    if(cell.cdp&&out.login){
      try{
        const view=await require('./installed-manual-ui').summary(ctx);
        out.lastView={labels:view.labels,quick:view.quick,menus:view.menus};
      }catch{}
    }
    throw Error('Manual acceptance failed at '+String(out.checks.at(-1))+': '+out.failure.reason);
  }finally {
    if(cell.process&&out.login){
      try{await cell.cdp.key('Escape','Escape',27);await sleep(200);await cell.command('sftpSyncAI.disconnectProject',[ctx.connectionId]);}
      catch{/* Force-close the isolated test profile in all cases. */}
    }
    await cell.close();
    out.closed=true;out.finished=new Date().toISOString();await write(evidence,out);
  }
  return {evidence,session};
}
function safeError(e){
 if(/^Timed out: [a-zA-Z0-9 ._\-]+$/.test(e?.message||''))return e.message;
 if(/^Manual: [a-zA-Z0-9 ._\-]+$/.test(e?.message||''))return e.message;
 return e?.code==='ERR_ASSERTION'?'assertion failed':'operation failed';
}
module.exports={runManual,seed,serverHash,safeError};
if(require.main===module)runManual().catch(e=>{console.error(e.message.slice(0,180));process.exitCode=1;});
