// Probe-only editor API interactions. Never install this extension in a real profile.
if(request.op==='remoteState'||request.op==='remoteEdit'||request.op==='remoteSave'){
  const editor=vscode.window.activeTextEditor;
  const doc=editor?.document;
  if(doc?.uri.scheme!=='sftp-sync-remote')return {found:false};
  if(request.op==='remoteEdit'){
    const source=doc.getText();
    const start=source.indexOf(request.before);
    if(start===-1||start!==source.lastIndexOf(request.before))throw Error('Expected one synthetic match');
    const changed=await editor.edit(builder=>builder.replace(new vscode.Range(doc.positionAt(start),doc.positionAt(start+request.before.length)),request.after));
    if(!changed)throw Error('Editor rejected synthetic edit');
  }
  if(request.op==='remoteSave')await doc.save();
  return {found:true,dirty:doc.isDirty,lang:doc.languageId,version:doc.version,lines:doc.lineCount,
    normalizedHash:crypto.createHash('sha256').update(doc.getText().replace(/\r\n/g,'\n')).digest('hex'),
    matches:typeof request.match==='string'?doc.getText().includes(request.match):undefined};
}
if(request.op==='autoSave'){
  if(!['off','afterDelay'].includes(request.mode))throw Error('Unexpected auto save');
  await vscode.workspace.getConfiguration('files').update('autoSaveDelay',300,vscode.ConfigurationTarget.Global);
  await vscode.workspace.getConfiguration('files').update('autoSave',request.mode,vscode.ConfigurationTarget.Global);
  return true;
}
if(request.op==='external'){
  await vscode.workspace.getConfiguration('sftp').update('externalMcp.enable',!!request.enabled,vscode.ConfigurationTarget.Global);
  return true;
}
if(request.op==='counts'){
  const resources=process.getActiveResourcesInfo();
  const memory=process.memoryUsage();
  return {resources: resources.reduce((map,type)=>{map[type]=(map[type]||0)+1;return map;},{}),
    rss:memory.rss,heapUsed:memory.heapUsed,external:memory.external,
    tabs:vscode.window.tabGroups.all.map(g=>g.tabs.length).reduce((a,b)=>a+b,0),terminals:vscode.window.terminals.length};
}
if(request.op==='diagnostics'){
  return vscode.languages.getDiagnostics(vscode.Uri.file(path.join(workspace,'.vscode/sftp.json'))).map(d=>({
    severity:d.severity,line:d.range.start.line,source:d.source
  }));
}

if(request.op==='syntheticPty'){
  const targets=vscode.window.terminals.filter(v=>v.name===request.name);
  const t=targets.length===1?targets[0]:undefined;
  if(!t || t.name !== request.name || typeof request.input!=='string' || /[\r\n]/.test(request.input)) throw Error('Expected the managed synthetic PTY');
  t.sendText(request.input,true);
  return true;
}
if(request.op==='editorSettings'){
  const allowed=['editor.accessibilitySupport','terminal.integrated.gpuAcceleration','workbench.colorTheme','window.zoomLevel','workbench.sideBar.location','extensions.autoUpdate'];
  if(!allowed.includes(request.name))throw Error('Not a display setting');
  await vscode.workspace.getConfiguration().update(request.name,request.value,vscode.ConfigurationTarget.Global);
  return true;
}

if(request.op==='lmCall'){
  const all=Array.from(vscode.lm.tools||[]);
  const signature=all.find(t=>t.name.endsWith('conflicts_workspaces'))?.name;
  if(!signature)throw Error('Built-in tool provider unavailable');
  const prefix=signature.slice(0,-'conflicts_workspaces'.length);
  const known=all.filter(t=>t.name.startsWith(prefix));
  if(!request.name)return known.map(t=>({name:t.name.slice(prefix.length),description:t.description,inputSchema:t.inputSchema}));
  const chosen=known.find(t=>t.name===prefix+request.name);
  if(!chosen)throw Error('Unlisted tool');
  const result=await vscode.lm.invokeTool(chosen.name,{input:request.input,toolInvocationToken:undefined});
  return result.content.map(c=>typeof c.value==='string'?c.value:undefined).filter(Boolean);
}

if(request.op==='renameSynthetic'){
  const option = name=>{
    if(typeof name!=='string'|| !/^[a-z0-9_-]+\.txt$/.test(name))throw Error('Use the synthetic fixture file name.');
    return vscode.Uri.file(path.join(workspace,name));
  };
  const change=new vscode.WorkspaceEdit();
  change.renameFile(option(request.old),option(request.next),{overwrite:false});
  return vscode.workspace.applyEdit(change);
}

if(request.op==='lateLocalEdit'){
  const file=path.join(workspace,'one','pending.txt');
  const doc=await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  const editor=await vscode.window.showTextDocument(doc);
  if(request.edit) {
    if(doc.isDirty||doc.getText()!=='saved version')throw Error('Wrong local fixture');
    if(!await editor.edit(builder=>builder.insert(doc.positionAt(0),'New input: ')))throw Error('Local edit failed');
  }
  return {dirty:doc.isDirty,retained:doc.getText()==='New input: saved version'};
}
