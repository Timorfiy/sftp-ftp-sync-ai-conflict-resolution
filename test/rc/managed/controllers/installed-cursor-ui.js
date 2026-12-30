'use strict';
// Run with node installed-cursor-ui.js <build> cursor. The worker receives a
// separate noninteractive Win32 desktop. It is never made the input desktop.
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const stage=process.argv[2]||'rc';
const mode=process.argv.includes('--check')?'check':process.argv.includes('--notice')?'notice':
     process.argv.includes('--neighbor')?'neighbor':'verify';
async function run(){
 assert(/^[a-zA-Z0-9._-]{1,60}$/.test(stage)&&!stage.includes('..'));
 const session=randomUUID();
 const file=path.join(__dirname,'evidence','cursor-ui-'+stage+'-'+session+'.json');
 console.log(path.basename(file));
 const exe=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
 const command=['-NoProfile','-NonInteractive','-File',path.join(__dirname,'cursorqa/start.ps1'),
     '-Stage',stage,'-Session',session,'-Mode',mode];
 const child=spawn(exe,command,{cwd:__dirname,windowsHide:true,stdio:'ignore'});
 const code=await new Promise((ok,fail)=>{child.once('exit',ok);child.once('error',fail);});
 const result=await fs.readFile(file,'utf8').then(json=>JSON.parse(json),()=>undefined);
 if(!result)throw Error('Isolated desktop was unavailable');
 console.log(JSON.stringify({desktop:result.privateDesktop,checks:result.checks,closed:result.closed,
   complete:result.complete,issue:result.issue,screenshots:result.screenshots?.length}));
 if(code!==0||!result.complete){process.exitCode=1;return;}
 if(mode!=='check'){
    const audit=await require('./cursorqa/verify')(result.session);
    console.log(JSON.stringify(audit));
    if(!audit.verified)process.exitCode=2;
 }
}
run().catch(e=>{console.error(e.message.slice(0,128));process.exitCode=1;});
