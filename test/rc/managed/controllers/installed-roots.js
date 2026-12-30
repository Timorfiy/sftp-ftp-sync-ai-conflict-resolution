'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const [stage='rc',editor='vscode',mode='multi']=process.argv.slice(2);
async function run(){
 assert(/^[a-zA-Z0-9._-]{1,60}$/.test(stage)&&!stage.includes('..'));
 assert(['cursor','vscode'].includes(editor)&&['multi','trust','disabled','hooks'].includes(mode));
 const guid=randomUUID();
 const session=['roots',stage,editor,mode,guid].join('-');
 const file=path.join(__dirname,'evidence',session+'.json');
 console.log(path.basename(file));
 const exe=editor==='cursor'?path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'):process.execPath;
 const args=editor==='cursor'?['-NoProfile','-NonInteractive','-File',path.join(__dirname,'cursorqa/start.ps1'),
     '-Stage',stage,'-Session',guid,'-Mode',mode]:[path.join(__dirname,'installed-roots-worker.js'),stage,editor,guid,mode];
 const child=spawn(exe,args,{cwd:__dirname,windowsHide:true,stdio:'ignore'});
 const code=await new Promise((ok,fail)=>{child.once('exit',ok);child.once('error',fail);});
 const result=await fs.readFile(file,'utf8').then(json=>JSON.parse(json),()=>undefined);
 if(!result)throw Error('Isolated test was unavailable');
 console.log(JSON.stringify({editor,mode,checks:result.checks,closed:result.closed,
   complete:result.complete,issue:result.issue,findings:result.findings,screenshots:result.screenshots?.length}));
 if(code!==0||!result.complete)process.exitCode=1;
 else if(result.findings.length)process.exitCode=2;
}
run().catch(e=>{console.error(e.message.slice(0,128));process.exitCode=1;});
