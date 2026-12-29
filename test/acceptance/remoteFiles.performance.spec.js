// Optional real OpenSSH benchmark. Point SFTP_SYNC_DIRECTORY_REPORT at a new
// private JSON file and run Jest with --runInBand. No production host input.
const fs = require('node:fs/promises');
const {performance} = require('node:perf_hooks');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const {loadLab} = require('./managedSshLab');
const {remoteFixture} = require('./remoteFiles.fixture');
jest.mock('vscode', () => require('../fixtures/liveConflict').editor());
const {SFTPFileSystem} = require('../../src/core/fs');
const {remoteFiles,closeDirectoryCursor} = require('../../src/remote/files');
const upath = require('../../src/core/upath').default;

const report = process.env.SFTP_SYNC_DIRECTORY_REPORT;
const run = report && process.env.SFTP_SYNC_TEST_LAB ? test : test.skip;
const sizes = [100, 10000, 100000];
const samples = 20;
const maxPackets = 3;
const maxGrowth = 128 * 1024 * 1024;

// Synthetic zero-length names are generated entirely inside this disposable
// lab, via the extension's authenticated SSH channel. No file is uploaded.
async function names(fixture, dir, count, make) {
  if (!sizes.includes(count) || !/^\/home\/lab\/stage4\/public\/[a-f0-9-]{36}\/measure-(100|10000|100000)$/.test(dir)) {
    throw new Error('Invalid fixture directory.');
  }
  const action = make ? 'if (!touch($p)) exit(2);' : 'if (is_file($p) && !unlink($p)) exit(3);';
  const loop = 'for($i=0;$i<' + count + ';++$i){$p=sprintf("' + dir + '/row-%06d",$i);' + action + '}';
  const channel = await fixture.sftp.getClient().exec("php -r '" + loop + "'");
  const ended = once(channel,'close');
  channel.resume();
  channel.stderr.resume();
  expect((await ended)[0]).toBe(0);
}

function summary(rows) {
  return Object.fromEntries(Object.keys(rows[0]).map(key=>{
    const values=rows.map(row=>row[key]).sort((a,b)=>a-b);
    const n=values.length;
    return [key,{median:(values[Math.floor((n-1)/2)]+values[Math.floor(n/2)])/2,
      p95:values[Math.ceil(n*0.95)-1],max:values.at(-1)}];
  }));
}

async function timed(fixture, relative, cold) {
  const lab=loadLab(), config={...lab.ssh(),protocol:'sftp',debug:()=>{}};
  const started=performance.now();
  const remote=cold ? new SFTPFileSystem(upath,{clientOption:config}) : fixture.sftp;
  if (cold) await remote.connect(config,lab.auth);
  const client=remote.getClient();
  const channel=client.sftp;
  const socket=client._client._sock;
  const rx=cold?0:socket.bytesRead;
  const tx=cold?0:socket.bytesWritten;
  const initial=process.memoryUsage().rss;
  let peak=initial;
  const sample=()=>{peak=Math.max(peak,process.memoryUsage().rss);};
  const counter={requests:0,readdir:0,packetsRead:0,entriesDecoded:0,fileReads:0};
  const inFlight=channel.invoke;
  channel.invoke=function(name,...args) {
    ++counter.requests;
    if(name==='readdir')++counter.readdir;
    if(name==='read'||name==='open')++counter.fileReads;
    return inFlight.call(this,name,...args);
  };
  const page=remote.directoryPacket;
  let firstMs;
  remote.directoryPacket=async function(...args) {
    const rows=await page.apply(this,args);
    if(firstMs===undefined)firstMs=performance.now()-started;
    counter.packetsRead++;
    counter.entriesDecoded+=rows?.length||0;
    sample();
    return rows;
  };
  const p=cold?{...fixture.project,sessionId:randomUUID(),openFiles:async()=>remote}:fixture.project;
  let cursor;
  try {
    const result=await remoteFiles(p).list(relative,100);
    cursor=result.cursor;
    const elapsedMs=performance.now()-started;
    sample();
    const row={...counter,firstMs,elapsedMs,rxBytes:socket.bytesRead-rx,txBytes:socket.bytesWritten-tx,
      peakRSS:peak,growthRSS:peak-initial};
    expect(result.entries).toHaveLength(100);
    expect(new Set(result.entries.map(i=>i.name)).size).toBe(100);
    expect(result.entries.every(i=>i.type==='file'&&i.size===0&&/^row-\d{6}$/.test(i.name))).toBe(true);
    expect(row.readdir).toBeLessThanOrEqual(maxPackets);
    expect(row.fileReads).toBe(0);
    expect(row.entriesDecoded).toBeLessThanOrEqual(300);
    expect(firstMs).toBeDefined();
    return row;
  } finally {
    if(cursor)await closeDirectoryCursor(p,'user',cursor);
    channel.invoke=inFlight;
    remote.directoryPacket=page;
    if(cold)remote.end();
  }
}

run('T51 first directory page is independent of total directory size',async()=>{
  const results={
    stage:'Alpha 3',started:new Date().toISOString(),node:process.version,platform:process.platform,
    surface:'Extension file API running under Jest with an isolated OpenSSH host. UI double, no installed editor.',
    conditions:'No artificial latency. Public SFTP method calls up to first page. Encrypted TCP bytes. Fresh includes login; reused excludes login. Close measured outside response. RSS is the test process.',
    samples,sizes,maxPackets,maxGrowth,manualGC:!!global.gc,series:[],
  };
  await fs.writeFile(report,JSON.stringify(results),{flag:'wx',mode:0o600});
  const fx=await remoteFixture();
  try {
    let baseline;
    for(const count of sizes) {
      const relative='measure-'+count;
      const dir=fx.site+'/'+relative;
      await fx.sftp.mkdir(dir);
      try {
        await names(fx,dir,count,true);
        await timed(fx,relative,false);
        global.gc?.();
        if (!baseline) baseline=process.memoryUsage().rss;
        const series={count,warm:[],fresh:[]};
        for(let i=0;i<samples;++i)series.warm.push(await timed(fx,relative,false));
        for(let i=0;i<samples;++i)series.fresh.push(await timed(fx,relative,true));
        global.gc?.();
        series.warmSummary=summary(series.warm);
        series.freshSummary=summary(series.fresh);
        series.retainedGrowth=process.memoryUsage().rss-baseline;
        results.series.push(series);
        await fs.writeFile(report,JSON.stringify(results,null,2));
        expect(series.retainedGrowth).toBeLessThan(maxGrowth);
      } finally {
        await names(fx,dir,count,false);
        await fx.sftp.rmdir(dir,false);
      }
    }
    results.finished=new Date().toISOString();
    await fs.writeFile(report,JSON.stringify(results,null,2));
  } finally { await fx.dispose(); }
},10*60*1000);
