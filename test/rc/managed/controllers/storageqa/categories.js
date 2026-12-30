'use strict';
const path = require('node:path');
const types = ['opened','unopened','patch','siteLog','sql','sshSecret','dbSecret','otherProfile','draft'];
function category(relative) {
  const name=relative.replaceAll('\\','/').toLowerCase();
  if(name.startsWith('workspace/')) return name.includes('/.vscode/')?'syntheticConfiguration':'bindingFolder';
  if(name.includes('/globalstorage/timorfiy.sftp-sync-ai/')){
    if(name.includes('/access-v1/remote-cache/'))return name.endsWith('.tmp')?'cacheTemporary':'cache';
    if(name.includes('/backup-catalog/copies/'))return 'backup';
    if(name.includes('/backup-catalog/temporary/'))return 'backupSpool';
    if(name.includes('/backup-catalog/'))return 'backupMetadata';
    if(name.includes('/access-v1/activity/'))return name.endsWith('.tmp')?'receiptTemporary':'receipts';
    if(name.includes('/external-mcp/')||name.includes('/access-v1/ipc/'))return 'discovery';
    if(name.includes('/access-v1/bindings/'))return 'bindings';
    return 'productState';
  }
  if(name.includes('/logs/'))return 'diagnosticLogs';
  if(name.includes('/history/'))return 'editorHistory';
  if(name.includes('/backups/'))return 'editorHotExit';
  if(name.includes('/workspacestorage/'))return 'editorWorkspace';
  if(name.includes('/globalstorage/'))return 'editorGlobal';
  if(name.startsWith('home/temp/'))return 'temp';
  if(name.includes('/.vscode-sftp/'))return 'knownHosts';
  if(name.includes('mcp'))return 'mcp';
  if(name.startsWith('extensions/')||name.endsWith('.vsix'))return 'installed';
  if(name.startsWith('home/'))return 'testHome';
  if(name.startsWith('data/'))return 'editorOther';
  return 'harness';
}
const incr=(target,key,delta=1)=>{target[key]=(target[key]||0)+delta;};
function patterns(values) {
  const result=[];
  for(const key of types){
    const value=values[key];
    if(typeof value!=='string'||value.length<20||value.length>100)throw Error('Missing fixture marker');
    result.push([key,Buffer.from(value),Buffer.from(value,'utf16le')]);
  }
  return result;
}
function hits(bytes,labels) {
  const found=[];
  for(const [name,utf8,utf16] of labels)if(bytes.includes(utf8)||bytes.includes(utf16))found.push(name);
  return found;
}
function allowed(group,tag) {
  if(['opened','patch','draft','otherProfile'].includes(tag)){
    return ['cache','cacheTemporary','backup','backupSpool','editorHistory','editorHotExit','editorWorkspace'].includes(group);
  }
  return false;
}
function relative(root,name) {
  if(typeof name!=='string'||!path.isAbsolute(name))return;
  const rel=path.relative(root,name);
  if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))return;
  return rel;
}
module.exports={types,category,patterns,hits,allowed,incr,relative};
