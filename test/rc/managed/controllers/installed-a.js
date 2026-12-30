'use strict';
const {record,report,cellSetup,sleep,write,lab,start,screenshot,waitText,sha256}=require('./stage-run');
const {execute,policy,map,sshPolicy,keyFor,login}=require('./installed-mcp');
const {setRemote,remoteLogin,setting,escape,remoteDigest}=require('./installed-remote');
const {addDatabase,changeDbPolicy,checkDatabase}=require('./installed-db');
const {signIn}=require('./installed-duration');
const {guide}=require('./guide-run');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');

async function prepareLocal(cell,prior=true){
 const candidate=await cellSetup(cell,prior);
 const old=login('full','local');
 delete old.ssh;
 const config={...old,name:'Storefront',conflictCheck:true,defaultProfile:'DEV',
   profiles:{DEV:{remotePath:lab.paths('local').root},PROD:{remotePath:lab.paths('prod').root}},
   ignore:['.vscode','.history','.git','.env','private/**']};
 await fs.mkdir(path.dirname(cell.configFile));
 await write(cell.configFile,config);
 const initial=sha256(await fs.readFile(cell.configFile));
 if(prior){
   record.previous=await cell.launch();
   await cell.descriptor();
   const oldClient=await cell.mcp('launcher',true);
   record.legacyCount=(await oldClient.client.listTools()).tools.length;
   assert.equal(record.legacyCount,15);
   const roots=(await oldClient.run('conflicts_workspaces',{})).workspaces;
   assert.equal(roots.length,1);
   await oldClient.client.close();
   await cell.closeEditor();
   await sleep(900);
   await cell.setVersion(candidate);
 }
 record.installation=await cell.launch();
 await cell.descriptor();
 assert.equal(sha256(await fs.readFile(cell.configFile)),initial);
 const client=await guide(cell,await cell.mcp('launcher',true),'text');
 const index=await client.run('get_documentation',{});
 record.initialBytes.index=Buffer.byteLength(JSON.stringify(index));
 assert(index.topics.some(x=>x.topic==='local'));
 const localDoc=await client.run('get_documentation',{topic:'local'});
 assert(localDoc.content.includes('conflicts_wait'));
 const schema=await client.run('get_configuration_schema',{protocol:'sftp',section:'watcher'});
 assert.equal(schema.generated.watcher.files,false);
 const lint=await client.run('validate_configuration',{}, {useAllArgs:true});
 assert(lint.valid&&lint.warnings.some(w=>w.path==='watcher.autoUpload'));
 const ws=(await client.run('conflicts_workspaces',{})).workspaces[0];
 const initialConnection=ws.connections.find(c=>c.name==='Storefront');
 assert.equal(initialConnection.profile,'DEV');
 const id=initialConnection.connectionId;
 const base={workspace:ws.bucket,connectionId:id};
 assert.equal((await client.run('get_capabilities',base)).state,'policyRequired');
 const refused=await client.run('upload_files',{...base,paths:['review.php']},{mayFail:true});
 assert.equal(refused.error.code,'ai_policy_required');
 assert(!refused.operationId);
 await cell.command('notifications.clearAll');
 await setting(cell,id,'Environment','DEV');
 await map(cell,id);
 await sshPolicy(cell,'Full Access',id);
 await addDatabase(cell,id);
 await policy(cell,'On Connect','Read, Edit, Rename, Move and Delete',id);
 await signIn(cell,id);
 const caps=await client.run('get_capabilities',base);
 assert.equal(caps.profile,'DEV');
 assert.equal(caps.environment,'DEV');
 assert.equal(caps.connectionMode,'automatic');
 assert.equal(caps.sshCommands,'fullAccess');
 assert.equal(caps.state,'granted');
 assert.equal(caps.automation.uploadOnSave,false);
 assert.equal(caps.automation.watcherAutoUpload,false);
 assert.equal(caps.automation.watcherAutoDelete,false);
 const key=keyFor(caps);
 record.upgrade={freshMcp:true,configurationPreserved:true,initialPolicy:'policyRequired',profile:caps.profile,mode:caps.connectionMode,account:'explicit lists'};
 await report('A · Updated, DEV explicitly selected, On Connect and managed permissions');
 const partner=await setRemote(cell,'local','Parallel review');
 await setting(cell,partner.base.connectionId,'Environment','DEV');
 await policy(cell,'On Connect','Read and Edit',partner.base.connectionId,true);
 await remoteLogin(cell,partner.base.connectionId);
 await setting(cell,partner.base.connectionId,'Private Staging Directory',lab.paths('local').private,'Confirm Private Directory');
 const second=await guide(cell,partner.client,'structured','second');
 const remote=keyFor(await second.run('get_capabilities',partner.base));
 assert(remote.sessionId);
 const live=await client.run('get_capabilities',base);
 assert.equal(live.sessionId,key.sessionId);
 return {client,second,id,base,key,remote,partner};
}

const digest=text=>sha256(Buffer.from(text));
async function compareServer(name,wanted){
 assert.equal(remoteDigest(name,'local'),digest(wanted));
}

// Use a disposable component layout and the lab's PHP CLI. No CMS or
// customer code is required. Only the extension publishes the two files.
async function checkComponent(cell,client,key,slug) {
 const folder='local/components/demo/'+slug;
 await fs.mkdir(path.join(cell.workspace,folder),{recursive:true});
 for(const [name,source] of [['data.php','<?php return 42;\n'],
   ['component.php',"<?php echo 'Total ', (require __DIR__.'/data.php');\n"]]){
   const file=folder+'/'+name;
   await fs.writeFile(path.join(cell.workspace,file),source);
   const uploaded=await client.run('upload_files',{...key,paths:[file]});
   assert(uploaded.terminal&&uploaded.uploaded===1);
   await compareServer(file,source);
   const lint=await client.run('ssh_exec',{...key,action:'php.lint',
     parameters:{path:file,uploadOperationId:uploaded.operationId},timeoutSeconds:10});
   assert(lint.result.syntaxValid&&lint.result.exitCode===0);
 }
 const run=await client.run('ssh_exec',{...key,command:'php '+folder+'/component.php',timeoutSeconds:10});
 assert(run.result.exitCode===0&&run.result.stderrBytes===0);
 const response=await client.run('ssh_output',{...key,operationId:run.operationId,stream:'stdout',offset:0,maxBytes:128});
 assert.equal(response.result.content,'Total 42');
 record.component={uploadedInOrder:2,verifiedBytes:2,verifiedSyntax:2,outputMatches:true,engine:'PHP CLI'};
}

async function resolve(cell,ctx,name,oldText,localText,remoteText,merged,branch){
 const {client,second,key,remote}=ctx;
 const file=path.join(cell.workspace,name);
 const version=await second.run('remote_stat',{...remote,path:name,hash:true});
 assert.equal(version.result.sha256,digest(oldText));
 const write=await second.run('remote_write',{...remote,path:name,mode:'replace',content:remoteText,expectedRevision:version.result.revision});
 assert.equal(write.result.status,'updated');
 await fs.writeFile(file,localText);
 const upload=await client.run('upload_files',{...key,paths:[name],timeoutSeconds:4});
 assert(!upload.terminal&&upload.files.some(f=>f.status==='conflict'),'No active conflict, got '+upload.files?.[0]?.status);
 const listed=await client.run('conflicts_list',key);
 const conflict=listed.conflicts.find(row=>row.path===name);
 assert(conflict);
 await screenshot(cell,'a-conflict-'+branch);
 const ref={...key,conflictId:conflict.conflictId};
 const current=await client.run('conflicts_get',ref);
 const diff=await client.run('conflicts_diff',ref);
 assert(diff.diff.length>0);
 const pages={};
 for(const [side,expected] of [['local',localText],['remote',remoteText]]){
   let offset=0,result='',count=0;
   for(;;){
     const piece=await client.run('conflicts_read',{...ref,side,maxBytes:8,offset});
     assert.equal(piece.revision,current.revision);
     result+=piece.content;
     ++count;
     if(piece.nextOffset==null)break;
     offset=piece.nextOffset;
     assert(count<30);
   }
   assert.equal(digest(result),digest(expected));
   pages[side]=count;
 }
 let outcome;
 if(branch==='submit')outcome=await client.run('conflicts_submit_local',{...ref,expectedRevision:current.revision,
   expectedLocalSha256:current.local.sha256,content:merged});
 else {
   await fs.writeFile(file,merged);
   const latest=await client.run('conflicts_read',{...ref,side:'local',offset:0,maxBytes:1000});
   assert.equal(latest.sha256,digest(merged));
   outcome=await client.run('conflicts_acknowledge_local',{...ref,expectedRevision:latest.revision,expectedLocalSha256:latest.sha256});
 }
 assert(outcome.accepted);
 await compareServer(name,remoteText);
 const resolution=await client.run('conflicts_resolve',{...ref,action:'upload',expectedRevision:outcome.revision});
 assert(resolution.accepted);
 const finished=await client.run('conflicts_wait',{...ref,expectedRevision:resolution.revision});
 assert.equal(finished.status,'uploaded');
 const terminal=await client.run('uploads_wait',{...key,operationId:upload.operationId});
 assert(terminal.terminal&&terminal.uploaded===terminal.total&&terminal.total===1);
 await compareServer(name,merged);
 assert.equal(digest(await fs.readFile(file,'utf8')),digest(merged));
 record.conflicts.push({branch,source:current.revision,candidate:outcome.revision,waited:resolution.revision,terminal:finished.status,
   uploaded:terminal.uploaded,pages,serverBytesVerified:true});
 await report('A · Conflict '+branch+' confirmed');
 return upload.operationId;
}

async function run(cell) {
  record.scenario='A';
  record.conflicts=[];
  const ctx=await prepareLocal(cell);
  const {client,second,id,base,key}=ctx;
  const slug='a-'+randomUUID().slice(0,8);
  const names=[slug+'.php',slug+'-extra.php',slug+'-old.php'];
  const original='<?php echo 10;\n';
  const create=(name,body)=>fs.writeFile(path.join(cell.workspace,name),body);
  await Promise.all(names.map(n=>create(n,original)));
  const requestId=randomUUID();
  const first=await client.run('upload_files',{...key,paths:names,requestId});
  assert.equal(first.uploaded,3,'Initial batch failed '+first.files?.[0]?.status);
  assert(first.terminal);
  const repeat=await client.run('upload_files',{...key,paths:names,requestId,timeoutSeconds:4});
  assert.equal(first.operationId,repeat.operationId);
  for(const name of names)await compareServer(name,original);
  record.batch={uploaded:first.uploaded,verified:true,duplicateSameId:true};
  await report('A · Explicit three-item batch confirmed');
  const local='<?php echo 11; // local\n',external='<?php echo 10; // parallel change\n',merged='<?php echo 11; // parallel change\n';
  const uploadOperationId=await resolve(cell,ctx,names[0],original,local,external,merged,'submit');
  await resolve(cell,ctx,names[1],original,local,external,merged,'acknowledge');
  const actions=await client.run('ssh_actions',{...key,category:'php'});
  assert(actions.actions.find(row=>row.id==='php.lint')?.available);
  const php=await client.run('ssh_exec',{...key,action:'php.lint',parameters:{path:names[0],uploadOperationId}});
  assert.equal(php.result.exitCode,0);
  assert(php.result.syntaxValid);
  record.lintedExactPublication=true;
  const old=await client.run('ssh_exec',{...key,action:'php.lint',parameters:{path:names[0],uploadOperationId:first.operationId}},{mayFail:true});
  assert.equal(old.error.code,'stale_revision');
  const op={...key,files:[{from:names[0],to:slug+'-new.php'}]};
  const preview=await client.run('rename_files',{...op,dryRun:true});
  assert.equal(preview.ready,1);
  const renamed=await client.run('rename_files',{...op,dryRun:false});
  assert.equal(renamed.renamed,1);
  const newPath=slug+'/version.php';
  const got=await client.run('move_files',{...key,files:[{from:op.files[0].to,to:newPath}],dryRun:false});
  assert.equal(got.moved,1);
  const waited=await client.run('files_wait',{...key,operationId:got.operationId});
  assert(waited.terminal&&waited.moved===1);
  await compareServer(newPath,merged);
  await fs.mkdir(path.join(cell.workspace,slug));
  await fs.rename(path.join(cell.workspace,names[0]),path.join(cell.workspace,newPath));
  const edited=merged.replace('11','12');
  await create(newPath,edited);
  const updated=await client.run('upload_files',{...key,paths:[newPath]});
  assert.equal(updated.uploaded,1);
  await compareServer(newPath,edited);
  const removed=await client.run('delete_files',{...key,paths:[names[2]],dryRun:false});
  assert.equal(removed.deleted,1);
  assert(removed.files[0].backupCreated);
  const a=await second.run('remote_stat',{...ctx.remote,path:names[2]});
  assert.equal(a.result.status,'notFound');
  record.files={renamed:renamed.renamed,moved:got.moved,updated:1,deleted:1,deleteCopy:true};
  await report('A · Exact lint, rename, move then change, protected deletion');
  const diagnostics=await client.run('ssh_exec',{...key,action:'project.directory'});
  assert.equal(diagnostics.result.directory,lab.paths('local').root);
  const out=await client.run('ssh_output',{...key,operationId:diagnostics.operationId,stream:'stdout',offset:0,maxBytes:1024});
  assert.equal(out.result.content.trim(),lab.paths('local').root);
  await checkComponent(cell,client,key,slug);
  const db=(await client.run('db_list',key)).databases[0];
  await checkDatabase(client,{...second,run:(tool,args)=>second.run(tool,args,{mayFail:true})},key,db);
  await changeDbPolicy(cell,id);
  await sshPolicy(cell,'Disabled',id);
  const denied1=await client.run('ssh_exec',{...key,command:'pwd'},{mayFail:true});
  const denied2=await client.run('db_query',{...key,databaseId:db.databaseId,sql:'SELECT 1'},{mayFail:true});
  assert.equal(denied1.error.code,'ssh_disabled');
  assert.equal(denied2.error.code,'db_disabled');
  const final=edited.replace('12','13');
  await create(newPath,final);
  const uploaded=await client.run('upload_files',{...key,paths:[newPath]});
  assert.equal(uploaded.uploaded,1);
  await compareServer(newPath,final);
  record.filesAfterRevocation=true;
  await cell.closeEditor();
  await sleep(900);
  record.restarted=await cell.launch();
  await cell.descriptor();
  const history=await start(cell,'activity.history',id);
  await waitText(cell,uploaded.operationId);
  await screenshot(cell,'a-history');
  await escape(cell);
  await cell.done(history);
  const status=await client.run('get_capabilities',base);
  assert.equal(status.sshCommands,'disabled');
  assert.equal(status.databaseAccess.length,0);
  assert.notEqual(key.sessionId,status.sessionId);
  await compareServer(newPath,final);
  record.recovery='same operation found and bytes verified';
  record.completed=new Date().toISOString();
  await report('A · Completed with verified server state');
}
if(require.main===module)void execute(run);
module.exports={prepareLocal,compareServer,resolve};
