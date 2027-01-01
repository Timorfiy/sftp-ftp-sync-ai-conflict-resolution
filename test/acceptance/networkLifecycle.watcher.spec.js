'use strict';
// An independent process updates the same Local file throughout the session.
// Feed native events to the isolated editor fixture, retaining the normal
// watcher debounce, scheduler, journal and protocol sockets through recovery.
const {execFileSync}=require('node:child_process');
const {watch}=require('node:fs');
const {setTimeout:delay}=require('node:timers/promises');
const {scenario,until,ui,report,long}=require('./networkLifecycle.fixture');
const observations=[];
afterAll(()=>report('watcher',observations));

const protocols=long?['sftp','ftp','ftps']:['sftp'];
test.each(protocols.flatMap(mode=>[false,true].map(manual=>[mode,manual])))(
  'T42 external writer, AI disabled, silent %s loss and explicit stop, Manual=%s',async(mode,manual)=>{
    await scenario({mode,manual,quiet:true,watch:true,keepalive:1000,timeout:2500},async f=>{
      f.p.policy.aiAccess='disabled';
      expect(f.p.state()).toBe('disabled');
      const file='external.txt',target='/site/'+file;
      await f.write(file,'initial');
      let events=0;
      const snapshots=[];
      // Observe the parent, like the editor. On macOS an immediate child
      // process write can precede delivery of the first native notification.
      // Establish readiness with an unrelated name, never a synthetic event.
      const marker='watch-ready.tmp';
      let ready=false;
      const observer=watch(f.folder,(_event,name)=>{
        if(name===marker){ready=true;return;}
        if(!ready||name!==file)return;
        ++events;
        ui.watches.get(f.folder).change(f.uri(file));
      });
      const write=async version=>{
        const previous=events;
        execFileSync(process.execPath,['-e',"const fs=require('node:fs');fs.writeFileSync('external.txt',fs.readFileSync(0))"],
          {cwd:f.folder,windowsHide:true,input:version,timeout:5000,
            env:{HOME:f.folder,USERPROFILE:f.folder,SystemRoot:process.env.SystemRoot||''}});
        await until(()=>events>previous,'filesystem notification');
      };
      const writes=()=>f.count('STOR','OPEN_WRITE');
      const snapshot=async(phase,logins,transfers,expected)=>{
        // Let normal (550 ms) coalescing elapse even for prohibited events.
        await delay(800);
        await until(()=>writes()>=transfers&&!f.p.pendingCount,'watcher settlement');
        const bytes=await f.box.exists(target)?await f.box.read(target):Buffer.alloc(0);
        const authentications=mode==='sftp'
          ? f.box.operations.filter(row=>row.operation==='AUTH'&&row.target==='password').length
          : f.count('PASS');
        const row={phase,events,connections:f.relay.metrics.accepted,accepted:f.box.connectionCount,
          logins:authentications,transfers:writes(),bytes:bytes.length,exact:bytes.equals(Buffer.from(expected))};
        expect(row).toMatchObject({connections:logins,accepted:logins,logins,transfers,exact:true});
        if(!expected)expect(await f.box.exists(target)).toBe(false);
        snapshots.push(row);
      };
      try {
        await until(async()=>{
          if(!ready)await f.write(marker,'ready');
          await delay(50);
          return ready;
        },'native directory watcher readiness');
        await write('cold');
        if(manual){
          await snapshot('cold',0,0,'');
          await f.connect();
          await snapshot('initial login',1,0,'');
        }else await snapshot('cold',1,1,'cold');
        const initial=manual?1:2;
        await write('ready');
        await snapshot('ready',1,initial,'ready');
        const previousSession=f.p.sessionId;
        const start=f.relay.cut();
        await write('during loss');
        await until(()=>f.p.pendingCount>0&&f.relay.metrics.afterCut>0,'watcher request on a silent connection');
        await until(()=>f.metrics.lost.length>0&&!f.p.pendingCount&&f.relay.metrics.closedAt>0&&
          !f.server.activeConnections,'client detected silent connection loss',12000);
        expect(f.p.filesConnected).toBe(false);
        expect(f.p.sessionId).not.toBe(previousSession);
        expect(f.metrics.lost).toHaveLength(1);
        const detectedMs=f.metrics.lost[0]-start;
        const closedMs=f.relay.metrics.closedAt-start;
        f.relay.restore();
        await snapshot('recovered network',1,initial,'ready');
        await write('after loss');
        if(manual){
          await snapshot('needs login',1,initial,'ready');
          await f.connect();
          await snapshot('manual login',2,initial,'ready');
        }else await snapshot('automatic login',2,initial+1,'after loss');
        const allowed=manual?initial+1:initial+2;
        await write('reconnected');
        await snapshot('new event',2,allowed,'reconnected');
        // Invalidate a queued change before normal debounce drains it.
        await write('queued');
        await f.p.disconnect();
        expect(f.p.blocked).toBe(true);
        await write('blocked');
        await snapshot('explicit stop',2,allowed,'reconnected');
        await f.connect();
        await snapshot('explicit login',3,allowed,'reconnected');
        await write('new after login');
        await snapshot('final',3,allowed+1,'new after login');
        expect(f.p.state()).toBe('disabled');
        await f.p.disconnect();
        await until(()=>!f.server.activeConnections&&!f.p.pendingCount,'watcher transport cleanup');
        observations.push({mode,manual,ai:'disabled',detectedMs,closedMs,
          droppedOutboundBytes:f.relay.metrics.afterCut,active:f.server.activeConnections,snapshots});
      }finally{observer.close();}
    });
  },45000);
