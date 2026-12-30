'use strict';
// Inserted into the test probe's lexical scope by rootsqa/editor.js.
// Only the generated VSIX executes this function.
module.exports=async function handleRootOperation(request){
if(request.op==='rootState'){
 const cfg=vscode.workspace.getConfiguration('sftp');
 const key='externalMcp.enable';
 const setting=cfg.inspect(key);
 const commands=(await vscode.commands.getCommands(true));
 const roots=currentRoots();
 return {pid:process.pid,homeIsolated:require('node:os').homedir()===process.env.HOME&&process.env.USERPROFILE===process.env.HOME&&
    !process.env.SSH_AUTH_SOCK&&!process.env.SFTP_SYNC_AI_MCP_CONFIG,
   roots,trusted:vscode.workspace.isTrusted,trustEnabled:vscode.workspace.getConfiguration('security.workspace.trust').get('enabled'),
   hotExit:vscode.workspace.getConfiguration('files').get('hotExit'),restore:vscode.workspace.getConfiguration('window').get('restoreWindows'),
   active:product?.isActive,version:product?.packageJSON.version,external:{user:setting?.globalValue??null,workspace:setting?.workspaceValue??null,effective:cfg.get(key)},
   trustCommands:commands.filter(n=>n==='workbench.trust.manage'||n==='workbench.action.restartExtensionHost'),
   productCommands:commands.filter(n=>n.startsWith('sftpSyncAI.')).length,
   terminals:vscode.window.terminals.length,windowId,rootEvents:lastEvents.slice(-10),
   diagnostics:Object.fromEntries(roots.map(key=>[key,vscode.languages.getDiagnostics(
      vscode.Uri.file(path.join(slots[key],'.vscode','sftp.json'))).filter(d=>d.severity===vscode.DiagnosticSeverity.Error).length])),
   workspaceFile:vscode.workspace.workspaceFile?.scheme||'folder'};
}
if(request.op==='rootChange'){
 const before=currentRoots(),next=request.roots;
 if(!Array.isArray(next)||!next.length||next.some(n=>!Object.hasOwn(slots,n))||new Set(next).size!==next.length)
    throw Error('Unknown synthetic folder');
 let index=0,tail=0;
 while(before[index]&&before[index]===next[index])index++;
 while(tail<Math.min(before.length,next.length)-index&&before.at(-1-tail)===next.at(-1-tail))tail++;
 const incoming=next.slice(index,next.length-tail).map(name=>({uri:vscode.Uri.file(slots[name])}));
 const outgoing=before.length-index-tail;
 // The editor may restart the host when the first folder changes.
 setTimeout(()=>{
    if(!vscode.workspace.updateWorkspaceFolders(index,outgoing,...incoming))lastEvents.push({rejected:true});
 },120);
 return {index,outgoing,incoming:incoming.length};
}
if(request.op==='rootSave'){
 const uri=testUri(request);
 if(!currentRoots().includes(request.slot))throw Error('Folder has already been removed');
 const doc=await vscode.workspace.openTextDocument(uri);
 await vscode.window.showTextDocument(doc);
 const edit=new vscode.WorkspaceEdit();
 edit.replace(uri,new vscode.Range(doc.positionAt(0),doc.positionAt(doc.getText().length)),request.content);
 if(!await vscode.workspace.applyEdit(edit)||!await doc.save())throw Error('Synthetic editor save failed');
 return !doc.isDirty;
}
if(request.op==='rootSettings'){
 const target=request.global?vscode.ConfigurationTarget.Global:vscode.ConfigurationTarget.Workspace;
 if(request.enabled!==null&&typeof request.enabled!=='boolean')throw Error('Invalid setting');
 await vscode.workspace.getConfiguration('sftp').update('externalMcp.enable',request.enabled??undefined,target);
 return true;
}
if(request.op==='rootUpload'){
 const uri=testUri(request);
 const id=++sequence;
 jobs.set(id,{status:'pending'});
 Promise.resolve(vscode.commands.executeCommand('sftpSyncAI.upload.file',uri))
  .then(()=>jobs.set(id,{status:'done'}),()=>jobs.set(id,{status:'error'}));
 return {id};
}
};
