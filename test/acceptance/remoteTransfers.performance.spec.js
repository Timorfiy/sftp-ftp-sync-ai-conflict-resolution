'use strict';
jest.mock('vscode',()=>require('./remoteTransfers.fixture').makeUi());
jest.mock('../../src/modules/serviceManager',()=>({getAllFileService:()=>[]}));
jest.mock('../../src/logger',()=>({__esModule:true,default:{debug(){},info(){},warn(){},error(){},trace(){}}}));
const fs=require('node:fs/promises');
const {createReadStream}=require('node:fs');
const {createHash}=require('node:crypto');
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const {connectedFixture}=require('./remoteTransfers.fixture');
const {remoteFiles}=require('../../src/remote/files');
const {hashStream,listManagedBackups,requireManagedBackup}=require('../../src/core/backup');
const ui=require('vscode');

const lab=process.env.SFTP_SYNC_TEST_LAB;
const mode=process.env.SFTP_SYNC_TRANSFER_BENCH;
const run=lab&&['smoke','full'].includes(mode)?test:test.skip;
const MiB=1024*1024;
const sizes=[10*1024,100*1024,MiB,32*MiB];
const repeats=mode==='full'?20:1;
const withCopies=process.env.SFTP_SYNC_TEST_WITHOUT_BACKUP!=='1';
const rssBudget=128*MiB;

async function createSample(folder,name,size,variant){
  const file=path.join(folder,name);
  const writer=await fs.open(file,'w');
  const hash=createHash('sha256');
  const block=Buffer.alloc(64*1024);
  for(let i=0;i<block.length;i++)block[i]=(i*37+variant)%256;
  try {
    for(let n=0;n<size;n+=block.length){
      const bytes=block.subarray(0,Math.min(block.length,size-n));
      await writer.writeFile(bytes);
      hash.update(bytes);
    }
  } finally {await writer.close();}
  return {name,uri:ui.Uri.file(file),sha256:hash.digest('hex')};
}

function summary(rows) {
  const aggregate={};
  for(const key of ['elapsedMs','firstProgressMs','rxBytes','txBytes','requests','opens','readSite','readStage','peakRSS','growthRSS']){
    const series=rows.map(row=>row[key]).sort((a,b)=>a-b);
    const n=series.length;
    aggregate[key]={median:(series[Math.floor((n-1)/2)]+series[Math.floor(n/2)])/2,
      p95:series[Math.ceil(n*0.95)-1],max:series[n-1]};
  }
  return aggregate;
}
async function memory() {
  global.gc?.();
  await new Promise(resolve=>setTimeout(resolve,80));
  global.gc?.();
  const {rss,heapUsed,external}=process.memoryUsage();
  return {rss,heapUsed,external};
}

run('T23 T24 T51 real OpenSSH replacements, local backups and binary downloads under a bounded heap',async()=>{
  const results={
    started:new Date().toISOString(),node:process.version,platform:process.platform,
    transport:'One authenticated SSH2 connection to loopback OpenSSH, no artificial latency',
    surface:'Transpiled product modules under Jest with editor UI model, not an installed VSIX',
    unit:'Windows Node process RSS in bytes, encrypted TCP bytes, public SFTP operation count, time to first payload progress',
    backup:withCopies?'Remote + local mandatory, retain two, verify every backup and download outside the measured interval':
      'Remote backups off, confirm no copies, verify every download outside the measured interval',
    mode,repeats,sizes,rssBudget,manualGc:!!global.gc,series:[],
  };
  const report=path.join(lab,'transfer-measurements-'+Date.now()+'.json');
  await fs.writeFile(report,JSON.stringify(results),{mode:0o600,flag:'wx'});
  const f=await connectedFixture(ui);
  const p=f.project;
  f.config.backup.enabled=withCopies;
  const client=f.sftp.getClient();
  const socket=client._client._sock;
  const channel=client.sftp;
  // Count calls at the extension's own SFTP adapter, including nested stream
  // operations. Do not retain request arguments, paths or socket contents.
  const original=channel.invoke;
  let active;
  channel.invoke=function(name,...args){
    if(active) {
      active.requests++;
      if(name==='open'){
        active.opens++;
        const [file,flags]=args[1];
        if(flags==='r'){
          if(file.startsWith(f.privateDir+'/'))active.readStage++;
          if(file.startsWith(f.publicDir+'/'))active.readSite++;
        }
      }
    }
    return original.call(this,name,...args);
  };
  const measure=async action=>{
    const row={requests:0,opens:0,readSite:0,readStage:0};
    const before=process.memoryUsage().rss,rx=socket.bytesRead,tx=socket.bytesWritten;
    let peak=before;
    const start=performance.now();
    const sample=()=>{peak=Math.max(peak,process.memoryUsage().rss);};
    const timer=setInterval(sample,10);
    ui.onProgress=report=>{
      if(report.message?.includes('MiB processed')&&row.firstProgressMs===undefined)row.firstProgressMs=performance.now()-start;
      sample();
    };
    active=row;
    try{
      await action();
      row.elapsedMs=performance.now()-start;
      row.rxBytes=socket.bytesRead-rx;row.txBytes=socket.bytesWritten-tx;
      sample();row.peakRSS=peak;row.growthRSS=peak-before;
      expect(ui.failures).toEqual([]);
      expect(row.firstProgressMs).toBeDefined();
      return row;
    }finally{clearInterval(timer);ui.onProgress=undefined;active=undefined;}
  };
  try{
    const warm=await createSample(f.source,'warm.bin',10240,0);
    ui.decisions.push('Upload Files');
    await f.transfers.upload(p,'.',[warm.uri]);
    expect(ui.failures).toEqual([]);
    results.afterWarmup=await memory();
    for(const size of sizes){
      const first=await createSample(f.source,'item-'+size+'.bin',size,3);
      const second=await createSample(f.source,'input-'+size+'.bin',size,9);
      const file=first.name;
      const full=f.publicDir+'/'+file;
      ui.decisions.push('Upload Files');
      await f.transfers.upload(p,'.',[first.uri]);
      expect(ui.failures).toEqual([]);
      const replacement=[],download=[];
      const series={size,replacement,download,verified:0};
      results.series.push(series);
      for(let i=0;i<repeats;i++){
        const [prev,next]=i%2?[second,first]:[first,second];
        ui.selection=[next.uri];
        ui.decisions.push('Replace Existing');
        replacement.push(await measure(()=>f.transfers.replace(p,file)));
        expect((await remoteFiles(p).stat(file,true)).sha256).toBe(next.sha256);
        const copies=await listManagedBackups(f.backupContext,full);
        expect(copies).toHaveLength(withCopies?Math.min(i+1,2):0);
        if(withCopies){
          expect(copies[0].sha256).toBe(prev.sha256);
          expect((await requireManagedBackup(f.backupContext,full,copies[0].id)).copy.size).toBe(size);
        }
        const dest=path.join(f.target,'local-'+size+'.bin');
        ui.destination=ui.Uri.file(dest);
        download.push(await measure(()=>f.transfers.download(p,file)));
        expect(await hashStream(createReadStream(dest))).toBe(next.sha256);
        await fs.unlink(dest);
        series.verified++;
        await fs.writeFile(report,JSON.stringify(results,null,2));
      }
      series.replacementSummary=summary(replacement);
      series.downloadSummary=summary(download);
      series.after=await memory();
      await fs.writeFile(report,JSON.stringify(results,null,2));
    }
    results.finished=new Date().toISOString();
    results.retainedGrowth=results.series.at(-1).after.rss-results.afterWarmup.rss;
    results.peakRSS=Math.max(...results.series.flatMap(s=>[s.replacementSummary.peakRSS.max,s.downloadSummary.peakRSS.max]));
    await fs.writeFile(report,JSON.stringify(results,null,2));
    expect(results.retainedGrowth).toBeLessThan(rssBudget);
    expect(await f.sftp.list(f.privateDir)).toEqual([]);
  } finally {
    channel.invoke=original;
    await f.dispose();
  }
},2*60*60*1000);
