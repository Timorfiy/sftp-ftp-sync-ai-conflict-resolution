'use strict';
// A full run uses 20 measured samples. To opt in to the long wall-clock
// cases set SFTP_NETWORK_LONG=1 and a new SFTP_NETWORK_REPORT path prefix.
const {setTimeout:delay}=require('node:timers/promises');
const {scenario,rounds,long,report,summarize,now,until}=require('./networkLifecycle.fixture');
const measurements={started:new Date().toISOString(),node:process.version,platform:process.platform,
  clock:'performance.now() in milliseconds. Control commands counted by the loopback fixtures. Socket close is measured separately from command settlement.',
  rounds,closureLimitMs:1500,series:[]};
afterAll(async()=>{measurements.finished=new Date().toISOString();await report('timing',measurements);});
function add(method,conditions,rows) {
  measurements.series.push({method,conditions,summary:summarize(rows),rows});
}
jest.setTimeout(120000);

test('T11 stalled FTP command, three queued origins, synchronous revocation and observed control close',async()=>{
  await scenario({manual:true,stall:'PWD',watch:true,timeout:60000},async f=>{
    const sdk=await f.sdk();
    await f.connect();
    await f.p.disconnect();
    const files=['person.txt','watcher.txt','agent.txt'];
    for(const name of files)await f.write(name);
    const rows=[];
    for(let i=0;i<rounds;i++) {
      if(i) {
        f.p.folder.state.emergency=false;
        await f.p.folder.save();
      }
      const remote=await f.connect();
      expect(f.p.filesConnected).toBe(true);
      const old=f.current();
      const prior=f.box.connectionCount;
      f.box.clearOperations();
      const socket=remote.ftp.ftp.socket;
      const waiting=remote.ftp.pwd().then(()=>false,()=>true);
      await until(()=>f.count('PWD')===1,'stalled PWD');
      const list=remote.list.bind(remote);
      let queued=0;
      remote.list=(...args)=>{++queued;return list(...args);};
      const manual=f.manualUpload(files[0]).then(()=>false,()=>true);
      await f.event(files[1]);
      const agent=sdk.upload(files[2]);
      await until(()=>queued>=3 && f.p.pendingCount>=3,'three live operations behind FTP PWD');
      expect(f.p.journal.entries().filter(entry=>!entry.ended).map(row=>row.source).sort()).toEqual(['AI','User','Watcher']);
      expect(f.count('STOR','LIST','DELE','RETR')).toBe(0);
      const started=now();
      const stop=f.emergency();
      const guardMs=now()-started;
      const closed=until(()=>socket.destroyed,'destroyed control socket',3000).then(()=>now());
      const serverClose=(async()=>{
        while(f.server.activeConnections && now()-started<3000)await new Promise(setImmediate);
        expect(f.server.activeConnections).toBe(0);
        return now()-started;
      })();
      expect(f.p.sessionId).not.toBe(old.sessionId);
      expect(f.p.blocked).toBe(true);
      expect(f.p.filesConnected).toBe(false);
      const settled=Promise.all([waiting,manual,agent]).then(async ([interrupted,blocked,reply])=>{
        expect(interrupted).toBe(true);
        expect(blocked).toBe(true);
        expect(reply.error.code).toBe('session_revoked');
        await until(()=>!f.p.pendingCount,'fully drained queue',3000);
        return now()-started;
      });
      const [socketAt,remoteMs,drainMs]=await Promise.all([closed,serverClose,settled,stop]);
      const row={guardMs,closeMs:socketAt-started,remoteMs,drainMs,queued,uploads:f.count('STOR'),
        outcomes:Object.fromEntries(f.p.journal.entries().slice(0,3).map(entry=>[entry.source,entry.status]))};
      rows.push(row);
      expect(row.outcomes).toEqual({AI:'cancelled', User:'cancelled', Watcher:'cancelled'});
      expect(Math.max(row.closeMs,remoteMs,drainMs)).toBeLessThan(measurements.closureLimitMs);
      expect(f.count('STOR','LIST','DELE','RETR')).toBe(0);
      expect(f.box.connectionCount).toBe(prior);
      for(const file of files)expect(await f.box.exists('/site/'+file)).toBe(false);
    }
    add('emergency',{protocol:'ftp',manual:true,stalled:'PWD',timeout:60000,origins:['User','Watcher','AI']},rows);
    f.p.folder.state.emergency=false;
    await f.p.folder.save();
    await f.connect();
    expect((await sdk.upload('agent.txt')).uploaded).toBe(1);
    expect(f.count('STOR')).toBe(1);
    expect((await f.box.read('/site/agent.txt')).toString()).toBe('agent.txt');
  });
});

// Each observation has its own server, socket and project. A cold handshake
// is excluded. No closed() polling: detection is recorded in the owning
// Project's lost event, closing is independently observed by the loopback link.
const wallClock=long?test:test.skip;
wallClock.each([
  ['ftp',120,undefined],['ftp',0,120],['ftps',120,undefined],['sftp',120,undefined],
  ['ftp',0,undefined],['ftp',120,0],['ftps',0,undefined],['sftp',0,undefined],
])('T13 silent %s, keepalive %i ms, legacy FTP interval %s',async(mode,keepalive,legacyInterval)=>{
  const active=!!(legacyInterval ?? keepalive),timeout=800;
  const hold=active?0:15200;
  const rows=[];
  const group=active?5:rounds;
  for(let offset=0;offset<rounds;offset+=group) {
    const tasks=Array.from({length:Math.min(group,rounds-offset)},()=>scenario(
      {mode,keepalive,legacyInterval,manual:true,quiet:true,timeout},async f=>{
        const remote=await f.connect();
        const old=f.current(),connection=f.box.connectionCount;
        const at=f.relay.cut();
        let demand=0;
        if(!active) {
          await delay(hold);
          expect(f.metrics.lost).toHaveLength(0);
          expect(f.relay.metrics.afterCut).toBe(0);
          demand=now();
          await expect(f.access()).rejects.toBeDefined();
        }
        await until(()=>f.metrics.lost.length>0,'unanswered connection detected').catch(()=>{
          throw new Error('No loss notification: '+JSON.stringify({
            mode,keepalive,legacyInterval,closed:remote.getClient().isClosed(),
            closedAtMs:f.relay.metrics.closedAt?f.relay.metrics.closedAt-at:null,
            sameSession:f.p.sessionId===old.sessionId,afterCut:f.relay.metrics.afterCut,
            timerActive:!!remote.getClient()._keepaliveTimer,
          }));
        });
        await until(()=>f.relay.metrics.closedAt>0 && !f.server.activeConnections,'link closed by client');
        expect(f.relay.metrics.afterCut).toBeGreaterThan(0);
        expect(f.p.filesConnected).toBe(false);
        expect(f.metrics.lost).toHaveLength(1);
        if(mode!=='sftp')expect(remote.getClient()._keepaliveTimer).toBeUndefined();
        expect(f.p.sessionId).not.toBe(old.sessionId);
        await expect(f.access()).rejects.toMatchObject({code:'session_required'});
        expect(f.metrics.secretHits).toBe(1);
        expect(f.relay.metrics.accepted).toBe(1);
        expect(f.box.connectionCount).toBe(connection);
        return {detectedMs:f.metrics.lost[0]-at,closedMs:f.relay.metrics.closedAt-at,
          requestDelayMs:active?0:demand-at,afterRequestMs:active?0:f.metrics.lost[0]-demand,
          droppedOutboundBytes:f.relay.metrics.afterCut,connections:f.relay.metrics.accepted};
      }));
    const settled=await Promise.allSettled(tasks);
    for (const result of settled) {
      if(result.status==='rejected')throw result.reason;
      rows.push(result.value);
    }
  }
  add('silent',{mode,manual:true,keepalive,legacyInterval,timeout,hold,concurrent:group},rows);
});

test.each(['ftp','ftps','sftp'])('T13 %s signalled network loss, Manual requires another explicit login',async mode=>{
  await scenario({mode,watch:true},async f=>{
    const sdk=await f.sdk();
    const rows=[];
    for (let i=0;i<rounds;i++) {
      const file='cut-'+i+'.txt';
      await f.write(file);
      const fs=await f.connect();
      const client=fs.getClient(),session=f.current();
      expect(f.metrics.secretHits).toBe(i+1);
      const count=f.box.connectionCount;
      const before=f.metrics.lost.length;
      const start=now();
      const remoteClose=await f.server.disconnectClients().then(()=>now()-start);
      await until(()=>f.metrics.lost.length>before,'loss callback');
      const detected=f.metrics.lost[before]-start;
      expect(client.isClosed()).toBe(true);
      expect(f.p.filesConnected).toBe(false);
      expect(f.p.sessionId).not.toBe(session.sessionId);
      await f.event(file);
      await expect(f.manualUpload(file)).rejects.toMatchObject({code:'session_required'});
      expect((await sdk.upload(file,{sessionId:session.sessionId})).error.code).toBe('session_revoked');
      expect((await sdk.upload(file,{sessionId:undefined})).error.code).toBe('session_required');
      expect(f.box.connectionCount).toBe(count);
      expect(f.metrics.secretHits).toBe(i+1);
      expect(f.count('STOR','OPEN_WRITE')).toBe(0);
      rows.push({detected,remoteClose,unpromptedConnections:f.box.connectionCount-count});
    }
    add('signalled',{mode,manual:true,keepalive:0},rows);
    await f.connect();
    expect((await sdk.upload('cut-0.txt')).uploaded).toBe(1);
    expect(f.count('STOR','OPEN_WRITE')).toBe(1);
    expect((await f.box.read('/site/cut-0.txt')).toString()).toBe('cut-0.txt');
  });
});

// The 15 s idle check cannot help a request made immediately after the
// previous one. Observe that case separately, including an explicit stop
// when a user disabled protocol keepalives and no disconnection is signalled.
wallClock.each([['ftp',0],['sftp',120],['sftp',0]])(
  'T13 active read on a recently used but silent %s channel, keepalive %i ms',async (mode,keepalive)=>{
    const timeout=800,windowMs=2500,rows=[];
    for(let i=0;i<rounds;i+=5) {
      const tasks=Array.from({length:5},()=>scenario({mode,keepalive,timeout,quiet:true},async f=>{
        const remote=await f.connect();
        await remote.lstat('/site');
        const at=f.relay.cut();
        let response;
        const read=remote.lstat('/site').then(()=>{response='success';},()=>{response='closed';});
        await until(()=>!!response,'active read',windowMs).catch(()=>{});
        const detected=f.metrics.lost.length?f.metrics.lost[0]-at:null;
        const action=now();
        if(!response)await f.emergency();
        await until(()=>!!response && f.relay.metrics.closedAt>0,'interrupted read stopped');
        await read;
        expect(response).toBe('closed');
        expect(f.relay.metrics.afterCut).toBeGreaterThan(0);
        expect(f.metrics.secretHits).toBe(1);
        expect(f.relay.metrics.accepted).toBe(1);
        expect(f.count('STOR','OPEN_WRITE')).toBe(0);
        if(keepalive || mode==='ftp')expect(detected).not.toBeNull();
        return {detectedMs:detected,explicitStop:detected===null,
          beforeActionMs:action-at,closedMs:f.relay.metrics.closedAt-at,
          stopToCloseMs:detected===null?f.relay.metrics.closedAt-action:0};
      }));
      const settled=await Promise.allSettled(tasks);
      for (const result of settled) {
        if(result.status==='rejected')throw result.reason;
        rows.push(result.value);
      }
    }
    add('activeRead',{mode,manual:true,keepalive,timeout,windowMs,concurrent:5},rows);
  });
