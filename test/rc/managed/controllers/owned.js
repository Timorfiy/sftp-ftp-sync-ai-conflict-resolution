'use strict';
// Hidden or isolated-desktop Cursor profiles only. Never use global input.
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const profiles = path.join(__dirname, 'profiles');
const active = new WeakMap();
const norm = value => path.resolve(value).toLowerCase();
function validate(cell) {
  const pid=cell?.process?.pid;
  if (process.platform !== 'win32' || cell?.editor !== 'cursor' || !cell.hidden ||
      !Number.isInteger(pid) || pid<=0 || cell.process.exitCode!==null || cell.process.signalCode ||
      !cell.root || norm(path.dirname(cell.root))!==norm(profiles) ||
      !/^[a-zA-Z0-9._-]+$/.test(path.basename(cell.root)) || norm(cell.env?.SFTP_RC_ROOT||'.')!==norm(cell.root) ||
      norm(cell.env?.HOME||'.')!==norm(path.join(cell.root,'home')) || norm(cell.env?.USERPROFILE||'.')!==norm(cell.env.HOME) ||
      norm(cell.env.APPDATA||'.')!==norm(path.join(cell.env.HOME,'AppData','Roaming')) ||
      norm(cell.env.LOCALAPPDATA||'.')!==norm(path.join(cell.env.HOME,'AppData','Local')) ||
      norm(cell.env.TEMP||'.')!==norm(path.join(cell.env.HOME,'Temp')) ||
      cell.env.SSH_AGENT_PID || cell.env.SSH_AUTH_SOCK || cell.env.SFTP_SYNC_AI_MCP_CONFIG ||
      norm(cell.data)!==norm(path.join(cell.root,'data')) || norm(cell.extensions)!==norm(path.join(cell.root,'extensions')) ||
      norm(cell.workspace)!==norm(path.join(cell.root,'workspace')) ||
      norm(cell.process.spawnfile)!==norm(cell.exe) || !cell.process.spawnargs.includes('--force-renderer-accessibility')) {
    throw Error('Not an owned disposable Cursor profile');
  }
  for(const dir of [profiles,cell.root,cell.data,cell.extensions,cell.workspace,cell.env.HOME,
      cell.env.APPDATA,cell.env.LOCALAPPDATA,cell.env.TEMP]) {
    if(norm(fs.realpathSync.native(dir))!==norm(dir)||fs.lstatSync(dir).isSymbolicLink())throw Error('Aliased profile directory rejected');
  }
  return pid;
}
function start(cell,pid,desktop){
  const child=spawn(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),[
    '-NoLogo','-NoProfile','-NonInteractive','-File',path.join(__dirname,'owned.ps1'),
  ],{env:{...cell.env,OWNED_EDITOR_PID:String(pid),OWNED_EDITOR_EXE:cell.exe,
           OWNED_CONTROLLER_PID:String(process.pid),SFTP_CURSOR_QA_DESKTOP:desktop,OWNED_WINDOW_TITLE:cell.opts?.settings?.['window.title']||'SFTP Sync AI · Isolated acceptance'},
      cwd:cell.root,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const editor=cell.process;
  const reader=readline.createInterface({input:child.stdout,crlfDelay:Infinity});
  const jobs=new Map();
  let seq=0, idle;
  const close=()=>{
    clearTimeout(idle);
    editor.off('exit',close);
    if(active.get(cell)?.child===child)active.delete(cell);
    for(const job of jobs.values()){clearTimeout(job.timer);job.reject(Error('Owned UI helper closed'));}
    jobs.clear();
    if(child.exitCode===null){child.stdin.end();child.kill();}
    reader.close();
  };
  child.once('error',close);child.once('exit',close);
  child.stderr.resume();child.stdin.on('error',close);
  editor.once('exit',close);
  reader.on('line',line=>{
    let data;
    try{data=JSON.parse(line.replace(/^\uFEFF/,''));}catch{return close();}
    const job=jobs.get(data.id);
    if(!job)return;
    clearTimeout(job.timer);jobs.delete(data.id);
    if(data.error)job.reject(Error('Owned UI: '+data.error));
    else job.resolve(data.result);
    if(!jobs.size)idle=setTimeout(close,12000);
  });
  const call=(action,value,opts)=>new Promise((resolve,reject)=>{
    clearTimeout(idle);
    const id=++seq;
    const timer=setTimeout(()=>{jobs.delete(id);reject(Error('Owned UI action timeout'));close();},20000);
    jobs.set(id,{resolve,reject,timer});
    child.stdin.write(JSON.stringify({id,action,value,secret:!!opts.secret,submit:opts.submit!==false,
       expected:opts.expected,partial:!!opts.partial})+'\n','utf8');
  });
  const session={pid,desktop,child,call,close};active.set(cell,session);return session;
}
async function dispatch(cell,action,value,options,desktop) {
  if(action==='close'){active.get(cell)?.close();return;}
  const pid=validate(cell);
  let session=active.get(cell);
  if(session?.pid!==pid||session.desktop!==desktop){session?.close();session=start(cell,pid,desktop);}
  return session.call(action,value,options);
}
function owned(cell,action='inspect',value,options={}){return dispatch(cell,action,value,options,'');}
function native(action='inspect',value,options={}){return owned(this,action,value,options);}
function desktopNative(action='inspect',value,options={}){
  const desktop=process.env.SFTP_CURSOR_QA_DESKTOP;
  const id=path.basename(this.root).slice(-36).replace(/-/g,'');
  if(!/^[a-f0-9]{32}$/.test(id)||desktop!=='SftpEditorTest_'+id)throw Error('Missing private desktop binding');
  return dispatch(this,action,value,options,desktop);
}
module.exports={owned,native,desktopNative};
