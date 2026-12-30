'use strict';
// Deliberately opt-in, dedicated isolated test process only. No OS power
// operations, timer fakes, process signalling or intervention in another PID.
const {setup,now,until,report}=require('./networkLifecycle.fixture');
const run=process.env.SFTP_NETWORK_PAUSE==='1'?test:test.skip;
run('T13 wall-clock pause model, validate a doubtful transport before dispatch',async()=>{
  const units=[];
  const pauseMs=62000;
  const result={mode:'Model only: Atomics.wait stalls this dedicated Node test process and its own loopback fixtures, not the computer.',
    node:process.version,platform:process.platform,pauseMs,started:new Date().toISOString(),rows:[]};
  try {
    for(const mode of ['ftp','ftps','sftp','interrupted-ftp']) {
      const fixture=await setup({mode:mode==='interrupted-ftp'?'ftp':mode,manual:true,timeout:1400,keepalive:0,
        quiet:mode==='interrupted-ftp'});
      units.push({mode,fixture});
      await fixture.connect();
      await fixture.write('wake.txt');
      fixture.box.clearOperations();
      fixture.relay?.cut();
    }
    const before=now();
    const outcome=Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,pauseMs);
    const after=now();
    expect(outcome).toBe('timed-out');
    result.actualPausedMs=after-before;
    expect(result.actualPausedMs).toBeGreaterThanOrEqual(60000);
    await Promise.all(units.map(async({mode,fixture:f})=>{
      const established=f.box.connectionCount;
      const success=await f.manualUpload('wake.txt').then(()=>true,()=>false);
      const operations=f.box.operations.map(item=>item.operation);
      const row={mode,success,commands:operations,newConnections:f.box.connectionCount-established,
        firstLossMs:f.metrics.lost.length?f.metrics.lost[0]-after:null,settledMs:now()-after};
      result.rows.push(row);
      expect(row.newConnections).toBe(0);
      if(mode==='ftp'||mode==='ftps') {
        expect(operations[0]).toBe('PWD');
        expect(success).toBe(true);
        expect(f.count('STOR')).toBe(1);
        expect((await f.box.read('/site/wake.txt')).toString()).toBe('wake.txt');
      } else {
        expect(success).toBe(false);
        expect(f.count('STOR','OPEN_WRITE')).toBe(0);
        await until(()=>!f.p.filesConnected && !f.server.activeConnections,'old transport shut down');
        expect(row.firstLossMs).not.toBeNull();
        expect(f.metrics.secretHits).toBe(1);
      }
    }));
  } finally {
    await Promise.all(units.map(({fixture})=>fixture.close()));
    result.finished=new Date().toISOString();
    await report('pause',result);
  }
},110000);
