'use strict';
const {spawn}=require('node:child_process');
const readline=require('node:readline');
const path=require('node:path');
const assert=require('node:assert/strict');
const {waitFor,sleep}=require('../stage-run');

module.exports=async function observe(ctx){
 const {cell,out}=ctx,host=cell.info.pid;
 assert(cell.process.exitCode===null&&cell.editor==='vscode'&&cell.info.isolated&&cell.info.storageIsolated);
 assert(Number.isSafeInteger(host)&&host>0&&cell.info.extensionPath.toLowerCase().startsWith((cell.extensions+path.sep).toLowerCase()));
 const child=spawn(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),[
   '-NoProfile','-NonInteractive','-File',path.join(__dirname,'sample.ps1'),'-HostPid',String(host)],
   {env:{...cell.env,SFTP_MEDIA_HOST:String(host),SFTP_MEDIA_EXE:cell.exe},windowsHide:true,cwd:cell.root,stdio:['ignore','pipe','ignore']});
 const log=readline.createInterface({input:child.stdout,crlfDelay:Infinity});
 const rows=[];
 let failure;
 child.on('error',e=>{failure=e;});
 log.on('line',line=>{
   const [time,rss,peak]=line.trim().split(' ').map(Number);
   if([time,rss,peak].every(n=>Number.isSafeInteger(n)&&n>0))rows.push({time,rss,peak});
 });
 cell.process.once('exit',()=>child.kill());
 try{
   await waitFor(()=>{if(failure)throw failure;if(child.exitCode!==null)throw Error('Manual: memory helper closed');return rows.length>=5;},
     'memory samples',10000);
 }catch(e){if(child.exitCode===null)child.kill();throw e;}
 const data=out.memory={hostPid:host,measurement:'Extension Host working set, bytes, 20 ms requested interval; lifetime PeakWorkingSet reported separately',phases:{}};
 let active,first=0;
 function summarize(start){
   const series=rows.slice(start);
   const max=Math.max(...series.map(n=>n.rss));
   const last=series.at(-1),initial=series[0];
   return {samples:series.length,elapsedMs:last.time-initial.time,startBytes:initial.rss,maxBytes:max,endBytes:last.rss,
    growthBytes:max-initial.rss,lifetimePeakBytes:last.peak,
    largestIntervalMs:Math.max(0,...series.slice(1).map((n,i)=>n.time-series[i].time))};
 }
 function phase(name){
    if(active)data.phases[active]=summarize(first);
    first=rows.length-1;active=name;
 }
 return {phase,async stop(){
   await sleep(100);
   phase();
   data.overall=summarize(0);
   data.valid=child.exitCode===null&&!failure&&rows.length>50;
   log.close();if(child.exitCode===null)child.kill();
 }};
};
