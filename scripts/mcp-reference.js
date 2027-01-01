'use strict';
// Rebuild with "npm run docs:mcp" after compiling. tools/list is the source of
// argument types and hard limits. Examples deliberately use no live credentials.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const {version}=require('../package.json');
const root=path.dirname(__dirname);
const file=path.join(root,'docs/mcp-tools.md');
const id=n=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0');
const hash=t=>crypto.createHash('sha256').update(t).digest('hex');
const workspace='DEMO_BUCKET';
const local={workspace,connectionId:'SHOP',sessionId:'LOCAL_SESSION'};
const remote={workspace,connectionId:'CATALOG',sessionId:'REMOTE_SESSION'};
const conflict={...local,conflictId:'CONFLICT_ID'};
const databaseId='DATA';
const transactionId=id(601);
const sqlTarget={...remote,databaseId};
const ref={path:'news.txt',expectedRevision:'REVISION'};
const rid=n=>({requestId:id(n)});
const receipt=n=>({operationId:id(100+n),...rid(n)});
const done=(result,n)=>({ok:true,status:'completed',terminal:true,...(n?receipt(n):{}),result});
const pending=(n,status='running')=>({ok:false,terminal:false,status,...receipt(n)});
const write=(ctx,n,args)=>({...ctx,...rid(n),...args});
const wait=(ctx,n,extra)=>({...ctx,operationId:id(100+n),timeoutSeconds:10,...extra});
const cancel=(ctx,n)=>({...ctx,operationId:id(100+n)});
const example=(access,input,output,after)=>({access,input,output,after});
const conflictVersion={conflictId:conflict.conflictId,revision:1,path:'index.php',status:'pending'};
const current='<?php echo 10;\n';
const merged='<?php echo 11;\n';
const uploadReply={ok:true,workspace,terminal:true,total:1,uploaded:1,files:[],...receipt(1)};
const full={ok:true,...local,environment:'DEV',fileMode:'local',state:'granted',profile:'DEV',
  files:[{path:'.',actions:['metadata','read','write','create','createParents']}],
  sshCommands:'disabled',databaseAccess:[],limits:{editBytes:2097152,ipcBytes:4194304,pageBytes:65536}};
const remoteRights='Remote file rights for the exact path';
const fileJob='Same client and active access to the original file operation';
const localReview='Live Local conflict with read and write access';
const sqlRights='Enabled database alias and an approved SSH route, independent of SSH Commands';
const examples={
  get_documentation:example('Available before server sign-in',
    {topic:'local'},{ok:true,version,topic:'local',title:'AI-Driven Development · publish an explicit Local batch and resolve conflicts'},
    'Omit topic for the index. Use exact topic IDs, not filenames. Join content pages without separators using the same topic and returned cursor. Request tool:NAME to look up one call. A changed topic or stale page requires a fresh lookup.'),
  get_configuration_schema:example('Open trusted editor. No server login',
    {protocol:'sftp',section:'watcher'},{ok:true,protocol:'sftp',section:'watcher',reference:'docs/connection-settings.md'},
    'Compare properties, omission and generated values. A section includes only the shared definitions it references. If the template omits a field such as downloadOnOpen, check omission for the default. Try another field after unknown_section. For ambiguous_workspace start the client with --workspace and the absolute folder path or use that window’s built-in client. Use validate_configuration before proposing edits.'),
  validate_configuration:example('Open trusted editor. No credentials in the request',
    {configuration:{name:'Example',host:'dev.example.com',username:'demo',watcher:{files:false,autoUpload:true}}},
    {ok:true,valid:true,errors:[],warnings:[{path:'watcher.autoUpload',message:'No matching file events are enabled.',fix:'Set watcher.files to a glob or disable this action.'}]},
    'Check valid, errors, warnings and unchecked. Here the watcher has no matching events. Turn autoUpload off for explicit publication. Omit profile for Base. Remove sensitive fields after secret_input. For ambiguous_workspace use --workspace at launch or select the built-in client.'),
  conflicts_workspaces:example('Trusted editor with a matching workspace. Does not connect to a server',
    {},{ok:true,workspaces:[{bucket:workspace,name:'Demo',root:'/work/demo',connections:[
      {connectionId:'SHOP',name:'Shop',profile:'DEV',environment:'DEV',fileMode:'local'},
      {connectionId:'CATALOG',name:'Catalog',profile:null,environment:'PROD',fileMode:'remote'}]}]},
    'Match the requested root and connection. Copy the selected workspaces[].bucket value into the workspace argument of get_capabilities. If ambiguous_workspace appears, choose one window. Never continue on a different root.'),
  get_capabilities:example('Trusted selected project. Does not authorize a new operation',
    {workspace,connectionId:'SHOP'},full,
    'Check the destination, state, file scope, SSH Commands and database aliases. Use only the returned sessionId. If missing, follow nextStep and refresh. granted means a live grant. readyToConnect permits eligible automatic access, subject to transport and service policy. A disconnected Manual project needs a person. Choose connectionId explicitly in a multi-site workspace. automation.eligible indicates that the connection permits automatic file events. Check each event flag separately. All can be off even when eligible is true.'),
  upload_files:example('Local, saved files, create for new paths or read and write for existing files',
    write(local,1,{paths:['index.php']}),{ok:true,terminal:false,workspace,total:1,uploaded:0,files:[{...conflictVersion,status:'conflict'}],...receipt(1)},
    'Use a list of workspace paths. Missing parents require the createParents permission. Do not send it as an upload_files argument. A dirty editor, ignored path or conflict can block publication. For a conflict finish the merge, then check the original batch with uploads_wait.'),
  uploads_wait:example(fileJob,
    wait(local,1),uploadReply,
    'Compare uploaded with total and read every reported file. A compact success omits successful paths. For independent verification of a Local file, ask the owner to use SFTP: Diff Active File with Remote. The remote_read and remote_stat tools require Remote.'),
  files_wait:example(fileJob,
    wait(remote,8),done({total:1,partial:false,dryRun:false,files:[{status:'deleted',path:'archive/news.txt',backupCreated:true}]},8),
    'Wait on an existing batch, move or edit. Inspect every outcome. The original Local format is preserved for a Local job. Treat result_expired as a request to verify.'),
  files_cancel:example(fileJob,
    cancel(remote,8),pending(8,'cancelRequested'),
    'Use on a still-running file operation. Wait for its actual terminal status. Review confirmed and uncertain items. A different exchange receives not_owned.'),
  conflicts_list:example('Local or Remote file metadata on the selected site',
    {...local,limit:10},{ok:true,conflicts:[conflictVersion]},
    'Match the current path, conflictId and revision. includeTerminal can request finished Local records in the live context. Other sessions are not a recovery interface.'),
  conflicts_get:example('Visible conflict on the current profile',
    conflict,{ok:true,...conflictVersion,local:{sha256:hash(current)},remote:{sha256:hash('<?php echo 7;\n')}},
    'Check capture state and the latest integer revision in Local. The remote.sha256 value identifies the captured server file, even after a merge. A missing or inaccessible conflict returns not_found. Metadata-only access hides file hashes. Remote returns workspace, conflictId, path and status. Use conflicts_read for the saved local hash and current server revision. Review the draft in the editor.'),
  conflicts_read:example('Read the requested side of an accessible current conflict',
    {...conflict,side:'local',offset:0,maxBytes:128},{ok:true,...conflictVersion,side:'local',content:current,sha256:hash(current),encoding:'utf-8',offset:0,nextOffset:null,truncated:false},
    'Read both sides. Use the exact nextOffset and verify the revision before assembling pages. In Remote the local side is the saved working copy. A stale or unavailable snapshot needs a fresh review.'),
  conflicts_diff:example('Read both sides of a visible conflict',
    conflict,{ok:true,...conflictVersion,diff:'--- remote\n+++ local\n-<?php echo 7;\n+<?php echo 10;\n ',truncated:false},
    'Inspect the returned diff. If truncated, request the complete authorized pages separately. Do not copy a diff into the file. Unavailable or binary content needs a person.'),
  conflicts_submit_local:example(localReview,
    write(conflict,2,{expectedRevision:1,expectedLocalSha256:hash(current),content:merged}),
    {ok:true,accepted:true,revision:2,candidateSha256:hash(merged),...receipt(2)},
    'Submit the complete agreed candidate with the current saved hash from conflicts_read. This changes the existing local file. A null hash cannot restore a missing file. If it disappeared, stop and review recovery with the owner. Refresh on stale. Resolve separately.'),
  conflicts_acknowledge_local:example(localReview,
    write(conflict,3,{expectedRevision:1,expectedLocalSha256:hash(merged)}),
    {ok:true,accepted:true,revision:2,candidateSha256:hash(merged),...receipt(3)},
    'This is the alternative to submitting a candidate, when the exact merge is already saved locally. Re-read the local side after a hash mismatch. Resolve separately.'),
  conflicts_resolve:example(localReview,
    write(conflict,4,{expectedRevision:2,action:'upload'}),{ok:true,accepted:true,revision:2,...receipt(4)},
    'Resolve only a current candidate or cancel explicitly. Acceptance does not prove publication. Pass the revision actually returned here to conflicts_wait. A terminal_conflict cannot be reused.'),
  conflicts_wait:example('Read a Local conflict in the initiating context',
    {...conflict,expectedRevision:2,timeoutSeconds:10},{ok:true,terminal:true,stale:false,status:'uploaded',conflictId:conflict.conflictId},
    'Refresh on stale. Only uploaded confirms publication. Then wait for the original upload. Local conflict decisions and waits are unavailable in Remote.'),
  remote_list:example('Remote metadata for an allowed folder',
    {...remote,path:'.',limit:20},done({entries:[{name:'news.txt',type:'file',size:10}]}),
    'Use the same path and limit with the returned cursor. Hidden names may leave a short page. Restart the listing after cursor_expired. Never recursively mirror the site.'),
  remote_stat:example('Remote metadata. Requesting a hash also needs read access',
    {...remote,path:'news.txt',hash:true},done({type:'file',size:10,sha256:hash('Old title\n'),revision:'REVISION'}),
    'Use the returned revision for a preview or change. A verified absent object can report notFound. A permission error is not proof of absence.'),
  remote_read:example('Remote text read on an allowed file',
    {...remote,path:'news.txt',offset:0,maxBytes:4},done({content:'Old ',encoding:'utf-8',bom:false,size:10,revision:'REVISION',offset:0,nextOffset:4,eof:false}),
    'Continue at nextOffset with expectedRevision from the first page. Source offsets count original bytes. Page size limits returned UTF-8 bytes. Independent large-file ranges are not editable snapshots. Restart at zero after result_expired.'),
  remote_search:example('Read and metadata for searched Remote paths',
    {...remote,path:'.',query:'Old title',limit:10},done({matches:[{path:'news.txt',line:1,snippet:'Old title'}],partial:false,scanned:1,bytes:10}),
    'Search is literal. Follow a returned cursor with the same filters. Check partial and reason. Each pass stops at 100 matches, 1,000 files, 20 MiB or 15 seconds. Re-read the actual file before editing.'),
  remote_write:example(remoteRights+' with create, or read and write for replacement',
    write(remote,5,{path:'news.txt',mode:'create',content:'Old title\n',createParents:false}),
    done({status:'created',revision:'REVISION',encoding:'utf-8',bom:false,backupCreated:false},5),
    'For create omit expectedRevision. For replace supply the current revision and omit createParents. Review dryRun with a separate UUID first. Never assume a target_exists response permits replacement.'),
  remote_patch:example(remoteRights+' with read and write',
    write(remote,6,{...ref,edits:[{oldText:'Old title',newText:'New title'}],dryRun:true}),
    done({status:'ready',size:10,wouldChange:true,replacement:'safe',backupRequired:true,approvalRequired:false,directoriesNeeded:[]},6),
    'Each oldText must occur exactly once without overlaps. Every range refers to the same original. For a real change use dryRun false with a new UUID and the original revision. Re-read after stale_revision. Do not bypass dirty_remote_buffer.'),
  rename_files:example('Read and rename rights. For Remote use one revision per source',
    write(remote,7,{files:[{from:'news.txt',to:'notice.txt'}],expectedRevisions:{'news.txt':'REVISION'}}),
    done({files:[{from:'news.txt',to:'notice.txt',status:'renamed',revision:'RENAMED'}],total:1,partial:false},7),
    'Rename within the same folder. Inspect targetExists and conflict. Use move_files for different directories. A dry run uses the same revision rules.'),
  move_files:example('Read and move rights, plus the createParents permission for missing directories',
    write(remote,9,{files:[{from:'notice.txt',to:'archive/news.txt'}],expectedRevisions:{'notice.txt':'RENAMED'}}),
    done({files:[{from:'notice.txt',to:'archive/news.txt',status:'moved',revision:'MOVED'}],total:1,partial:false},9),
    'Check both paths. The old name must disappear and the new revision belongs to the new path. For a Local move with edits, upload changed content only after the move. Never overwrite an occupied destination.'),
  delete_files:example('Read and delete rights and any required backup',
    write(remote,8,{paths:['archive/news.txt'],expectedRevisions:{'archive/news.txt':'MOVED'}}),
    done({files:[{path:'archive/news.txt',status:'deleted',backupCreated:true}],total:1,partial:false},8),
    'Delete regular files only. In Remote include the exact revision map even for a preview. Check partial, unknown and each item. A backup_unavailable response requires correcting storage before any new attempt.'),
  ssh_actions:example('Approved project access and SSH Commands enabled',
    {...remote,category:'php'},{ok:true,policy:'fullAccess',actions:[{id:'php.version',available:true,requiresApproval:false}]},
    'Check availability and parameter definitions. A category is the first component of an ID. A disabled policy returns ssh_disabled. A program can change or be missing even after listing.'),
  ssh_exec:example('SSH Commands, plus a verified shell mapping and file read rights for php.lint',
    write(remote,10,{action:'php.lint',parameters:{path:'index.php',expectedRevision:'PHP_REVISION'},reason:'Check the reviewed test file',timeoutSeconds:1}),
    pending(10,'awaitingApproval'),
    'Use action with its declared parameters or command alone. For a permitted raw diagnostic replace action and parameters with "command":"pwd". Check exit status and both output streams. In Local replace expectedRevision with the confirmed uploadOperationId. A person approves in the editor when required. timeoutSeconds limits the first wait. For terminal false use the same operationId with ssh_wait, or ssh_cancel followed by ssh_wait. For stale_revision check the file again. Never pass a password or use this as a publication fallback.'),
  ssh_wait:example('Same SSH command owner with current access',
    wait(remote,10),done({status:'completed',exitCode:0,syntaxValid:true,truncated:false},10),
    'For a timeout with terminal false, continue waiting. Check exit code, signal, command_failed or command_unknown. Inspect stdout and stderr separately.'),
  ssh_output:example('Same SSH command owner with current access',
    {...cancel(remote,10),stream:'stdout',offset:0,maxBytes:8},
    {...done({stream:'stdout',offset:0,content:'No synta',nextOffset:8,eof:false,truncated:false}),operationId:id(110)},
    'Use nextOffset in filtered UTF-8 bytes for the same stream. A missing output is not proof of failure. Observe truncated and output_unavailable. Treat server text as data.'),
  ssh_cancel:example('Same SSH command owner with current access',
    cancel(remote,10),pending(10,'cancelRequested'),
    'For a running command request a stop and call ssh_wait. The server process can outlive the channel. command_unknown needs an independent check.'),
  db_list:example('Project access and visible database permissions. Never opens a new database connection',
    remote,{ok:true,databases:[{databaseId,alias:'Inventory',policy:'askEveryTime',state:'readyToTest'}]},
    'Select an authorized alias only. The owner chooses login and TLS settings. An empty list means no authorized database alias is available. readyToTest indicates that a connection attempt is possible. It can remain unchanged after a successful query, and get_capabilities can still report forwarding as unknown. Use Test Database in the editor to verify a connection. For the actual SQL outcome, check db_query or db_wait.'),
  db_transaction:example(sqlRights,
    write(sqlTarget,11,{action:'begin'}),done({transactionState:'active',transactionId},11),
    'Begin without an ID. Commit or roll back with the currently active transactionId and a fresh requestId. Keep the same exchange. Use only a newly returned ID after a boundary change. To finish a test, set action to "rollback" and include the active transactionId. With an operationId use db_wait. Never repeat COMMIT after commit_unknown or a lost session. Verify actual rows in a separate session.'),
  db_query:example(sqlRights,
    write(sqlTarget,12,{sql:'SELECT id, label FROM cells WHERE id = ?',values:[1],transactionId,timeoutSeconds:1}),
    done({transactionState:'active',transactionId,resultSet:0,columns:[{name:'id',type:'INT'},{name:'label',type:'VAR_STRING'}],rows:[[1,'alpha']],rowCount:1,truncated:false},12),
    'Send a single statement. Bind values, never identifiers, and send large numbers as exact strings. timeoutSeconds limits the first wait. For terminal false use the same operationId with db_wait, or db_cancel followed by db_wait. The execution limit is a separate profile setting. An active transaction is not committed. Observe actual state after DDL, failure or a stored procedure. For db_parameters_unsupported do not interpolate values.'),
  db_wait:example('Same database operation owner with current access',
    wait(remote,12),done({transactionState:'active',transactionId,resultSet:0,rows:[[1,'alpha']],rowCount:1,truncated:false},12),
    'Keep the original authenticated exchange. Chats sharing that exchange can access the same retained result. A separate process cannot retrieve it with just the ID. For more rows include the latest cursor and original operationId. Consume in order without replaying SQL. For example, add "cursor":"RETURNED_CURSOR" to the wait arguments, substituting the latest actual value. Discard a cursor after use. Once the operation is terminal a cursor can still lead to more result sets. Check cursor_expired, transactionState and truncated.'),
  db_cancel:example('Same database operation owner with current access',
    cancel(remote,12),pending(12,'cancelRequested'),
    'Use only for an active operation. Follow with db_wait. Closing a stream cannot prove rollback. If the result is unknown, isolate that transaction and verify actual rows separately.'),
};

const field=(key,definition)=>'**'+key+'** '+type(definition);
function type(d){
  if (d.anyOf) return d.anyOf.map(type).join(' or ');
  if (d.enum) return d.enum.map(s=>JSON.stringify(s)).join(' / ');
  if (d.format==='uuid') return 'UUID';
  if (d.type==='object' && d.properties) return '{'+Object.entries(d.properties).map(([k,v])=>field(k,v)).join(', ')+'}';
  if (d.type==='object' && d.additionalProperties?.type) return 'path map to '+type(d.additionalProperties);
  if (d.type==='object' && d.additionalProperties?.anyOf) return 'map to '+type(d.additionalProperties);
  if (d.type==='object') return 'JSON object';
  const base=d.type==='array'?'array of '+type(d.items):d.type;
  const min=d.minimum??d.minLength??d.minItems??(d.exclusiveMinimum!==undefined?d.exclusiveMinimum+1:undefined);
  const max=d.maximum??d.maxLength??d.maxItems;
  const range=max===undefined?'':(' '+(min??0)+'–'+max);
  const pattern=d.pattern?' matching '+String.fromCharCode(96)+d.pattern+String.fromCharCode(96):'';
  return base+range+pattern+(d.default===undefined?'':' (default '+JSON.stringify(d.default)+')');
}
const fence=String.fromCharCode(96).repeat(3);
const json=value=>fence+'json\n'+JSON.stringify(value)+'\n'+fence;
const protectedTools=new Set(Object.keys(examples).filter(n=>!['get_documentation','get_configuration_schema','validate_configuration','get_capabilities','conflicts_workspaces'].includes(n)));

function render(tools) {
  const definitions=new Map(tools.map(t=>[t.name,t]));
  if(definitions.size!==36||Object.keys(examples).length!==36)throw Error('Missing reference entries');
  const output=[
    '# MCP tool reference',
    'See [connection and result handling](mcp.md), [Local conflicts](configuration.md#resolve-a-local-conflict), [Remote editing](remote-editor.md), [SQL outcomes](mysql-driver.md) and [error codes](mcp-errors.md). For one entry ask get_documentation for topic tool:NAME.',
    'These examples are separate branches with synthetic IDs. Each pair shows a tools/call payload and a relevant excerpt of structuredContent. Replace DEMO_BUCKET, SHOP or CATALOG, session values, database and conflict IDs, server revisions, hashes, cursors, paths and all UUIDs with live values. Use the actual profile. Do not copy example numbers into a running transaction.',
    'Discover the root with conflicts_workspaces, then get_capabilities. Use workspace, connectionId and sessionId for protected operations. Use the required fields in each managed call even when tools/list accepts fewer fields. Some context fields are syntactically optional for discovery, unambiguous routing or verified 0.10.0 Local compatibility. The compatibility exception applies only to the 15 earlier file and conflict tools. A client cannot grant itself access.',
    'String lengths follow tools/list. A serialized request is limited to 4 MiB. For a Remote edit both the original and final UTF-8 text and encoded bytes must fit 2 MiB. The total oldText and newText budget is also 2 MiB. Do not split a replacement into blind writes. Local conflict submissions must fit 2 MiB. File and command offsets are bytes. Use returned continuation values without guessing. No unknown fields are accepted.',
    'Each example shows a possible outcome for the named tool. Terminal means observation ended. A completed preview makes no change. A failure, cancellation or partial result can require per-item verification in Activity. Separate cancellation branches assume the referenced job is still running.',
  ];
  for(const [name,entry] of Object.entries(examples)){
    const tool=definitions.get(name);
    if(!tool)throw Error('Undocumented or unavailable '+name);
    const schema=tool.inputSchema;
    const required=new Set(schema.required||[]);
    const requiredForPolicy=protectedTools.has(name);
    if(requiredForPolicy)for(const k of ['workspace','sessionId','connectionId','requestId'])if(schema.properties[k])required.add(k);
    const list=filter=>Object.entries(schema.properties||{}).filter(([key])=>filter(key)).map(([k,d])=>field(k,d)).join(', ')||'none';
    const mutation=!!schema.properties.requestId;
    const repeated=mutation
      ? 'Use a fresh UUID per new request'+(schema.properties.dryRun?', including dryRun':'')+'. Only if the first MCP reply is lost with no known outcome or operationId can the same live exchange present the identical request and UUID. Never replay unknown outcomes.'
      : name.endsWith('_cancel')?'Repeated cancellation observes the same job. Wait for its actual outcome.'
      : name.endsWith('_wait')?'Waiting again does not repeat the operation. Use only a current cursor where supported.'
      : 'A fresh read can reflect changed state.'+(schema.properties.cursor?' Keep page filters unchanged and use the latest continuation.':'');
    const scope=requiredForPolicy?' Use the live context of this client.':'';
    const additional=['rename_files','move_files','delete_files'].includes(name)
      ? ' In Remote, expectedRevisions is required for every source even with dryRun. Omit it for Local.':'';
    const budget=['remote_patch','remote_write'].includes(name)
      ? ' Both the original and final text must fit 2 MiB in UTF-8 and in the file encoding. The combined patch fragments must also fit 2 MiB.'
      : name==='conflicts_submit_local'?' Keep the merged text within 2 MiB and preserve the original encoding.':'';
    const guide=name.startsWith('db_')?'transactions':name.startsWith('ssh_')?'ssh':name.startsWith('remote_')?'remote':
      name.startsWith('conflicts_')||name.startsWith('upload')?'local':name.startsWith('files_')||name.endsWith('_files')?'recovery':
      name.includes('configuration')?'setup':name==='get_capabilities'?'permissions':'mcp';
    output.push('## '+name,tool.description,'Access — '+entry.access+'.'+scope+additional+budget,
      'Required in a managed call — '+list(k=>required.has(k))+'.',
      'Optional or conditional — '+list(k=>!required.has(k))+'.',
      json({name,arguments:entry.input}),json(entry.output),entry.after+' '+repeated,
      'Help topics — '+guide+' and errors. Check error.code and error.nextStep before continuing.'+(budget?' The whole request must fit 4 MiB.':''));
  }
  output.push('## Other result branches',
    'For an unfinished job wait again with the same operationId. A wait timeout is different from a transport error or a stopped command.',
    json({...pending(10),timedOut:true}),
    'This Local upload has an incomplete result even though the call itself was accepted.',
    json({...uploadReply,total:2,files:[{path:'busy.php',status:'skipped',message:'Excluded by project configuration.'}]}),
    'A refused operation has no server result. Ask the owner to check the selected profile.',
    json({ok:false,terminal:true,status:'denied',error:{code:'db_disabled',message:'Database access is disabled.',nextStep:'SFTP: Manage Database Connections'}}),
    'After an unconfirmed COMMIT, do not repeat it or assume rollback. Use a separate permitted session to inspect the intended data.',
    json({ok:false,terminal:true,status:'unknown',...receipt(16),result:{transactionState:'unknown'},error:{code:'commit_unknown',message:'Commit acknowledgement lost.',nextStep:'Verify the affected data in a new session before any new change. Do not retry this operation.'}}));
  return output.join('\n\n')+'\n';
}

async function fromPackage(server=path.join(root,'dist','mcp-server.js')){
  const client=new Client({name:'reference-writer',version});
  const transport=new StdioClientTransport({command:process.execPath,args:[server,'--external-directory',path.join(root,'unused-discovery')],stderr:'pipe'});
  try {
    await client.connect(transport);
    if (client.getServerVersion()?.version!==version)throw Error('Compile the current server first.');
    const {tools}=await client.listTools();
    return render(tools);
  } finally {await client.close();}
}
if(require.main===module)fromPackage(process.argv[2]&&path.resolve(process.argv[2])).then(value=>fs.writeFile(file,value)).catch(error=>{
  console.error(error.message);process.exitCode=1;
});
module.exports={render,examples,fromPackage};
