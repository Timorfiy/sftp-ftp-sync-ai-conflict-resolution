'use strict';
const {run,until}=require('./generationMatrix.fixture');
const {isConflictPathActive}=require('../../src/fileHandlers/transfer/conflictBridge');
const {_flushWatcherQueues}=require('../../src/modules/fileWatcher');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
jest.setTimeout(30000);

suite('T41 switching a real Local project',()=>{
  test('T49 identical PHP files do not establish a mapping and an old Remote revision cannot pass lint',()=>run(async f=>{
    const active=await f.add('Remote','DEV',{remote:true});
    const other=await f.add('Second','SECOND',{remote:true});
    const client=await f.client();
    const name='control.php',source='<?php echo 12;\n';
    await f.seed(active,name,source);
    await f.seed(other,name,source);
    expect(await f.data(name)).toEqual(await f.data(name,'SECOND'));
    const {p,initial}=active;
    Object.assign(p.policy,{sshCommands:'fullAccess',workingDirectory:other.site,directoryConfirmed:false});
    const exec=jest.spyOn(p.sshClient,'exec');
    const first=(await client.call('remote_read',initial,{path:name})).result;
    const lint=expectedRevision=>client.change('ssh_exec',initial,{action:'php.lint',parameters:{path:name,expectedRevision}});
    expect((await lint(first.revision)).error.code).toBe('working_directory_unverified');
    expect(exec).not.toHaveBeenCalled();
    Object.assign(p.policy,{workingDirectory:active.site,directoryConfirmed:true});
    expect((await lint(first.revision)).result.syntaxValid).toBe(true);
    const update=await client.change('remote_write',initial,{path:name,mode:'replace',
      content:source.replace('12','13'),expectedRevision:first.revision});
    expect(update.ok).toBe(true);
    exec.mockClear();
    expect((await lint(first.revision)).error.code).toBe('stale_revision');
    expect(exec).not.toHaveBeenCalled();
    expect((await lint(update.result.revision)).result.syntaxValid).toBe(true);
    expect(String(await f.data(name,'SECOND'))).toBe(source);
  }));

  test.each(['stay','finish','cancel'])('S10 %s during a running OpenSSH command',choice=>run(async f=>{
    const a=await f.add('Primary'),client=await f.client();
    Object.assign(a.p.policy,{sshCommands:'fullAccess',directoryConfirmed:true,workingDirectory:a.site});
    const channel=jest.spyOn(a.p.sshClient,'exec');
    const received=client.change('ssh_exec',a.initial,{command:'sleep 1.8 && pwd',timeoutSeconds:7});
    await until(()=>channel.mock.calls.length===1,'first command opening');
    await channel.mock.results[0].value;
    await f.change(a.p,choice);
    const outcome=await received;
    await until(()=>!a.p.busy,'previous command settled');
    expect(channel).toHaveBeenCalledTimes(1);
    const [row]=a.p.journal.entries().filter(entry=>entry.action==='ssh_exec');
    expect(row.profile).toBe('DEV');
    expect(a.p.profile).toBe(choice==='stay'?'DEV':'PROD');
    if(choice==='cancel'){
      expect(outcome).toMatchObject({ok:false,error:{code:'session_revoked'}});
      expect(row.status).toBe('unknown');
    }else{
      expect(outcome).toMatchObject({ok:true,status:'completed',result:{exitCode:0}});
      expect(row.status).toBe('completed');
    }
    if(choice==='stay'){
      const read=await client.call('ssh_output',a.initial,{operationId:row.operationId,stream:'stdout'});
      expect(read.result.content.trim()).toBe(a.site);
    }else{
      expect(a.p.sshConnected).toBe(false);
      expect((await client.call('ssh_wait',a.initial,{operationId:row.operationId})).ok).toBe(false);
      expect(a.p.sshConnected).toBe(false);
    }
    expect(await f.names('PROD')).toEqual([]);
  }));

  test('S1 discovery cannot outlive DEV to PROD to DEV, fresh reads observe the selected profile',()=>run(async f=>{
    const a=await f.add('Primary'),client=await f.client();
    const base={workspace:a.initial.workspace,connectionId:a.initial.connectionId};
    const owner=await client.call('get_capabilities',base);
    expect(owner.sessionId).toBe(a.initial.sessionId);
    await a.text('file.txt','intended DEV bytes');
    await f.change(a.p,null);
    expect(a.p.profile).toBe('PROD');
    expect(a.p.filesConnected).toBe(false);
    expect((await client.upload(a.initial,['file.txt'])).error.code).toBe('session_revoked');
    expect(a.p.filesConnected).toBe(false);
    await a.connect();
    expect((await client.upload(a.initial,['file.txt'])).error.code).toBe('session_revoked');
    const prod=a.access();
    await f.change(a.p,null,'DEV');
    await a.connect();
    for(const prior of [a.initial,prod])expect((await client.upload(prior,['file.txt'])).error.code).toBe('session_revoked');
    expect(a.writes).toHaveLength(0);
    expect((await client.upload(a.access(),['file.txt']))).toMatchObject({ok:true,uploaded:1,terminal:true});
    expect(await f.names('PROD')).toEqual([]);
    expect((await f.data('file.txt')).toString()).toBe('intended DEV bytes');
  }));

  test.each(['stay',undefined])('S2 decision %s pauses new requests and watcher events, then resumes the same session',choice=>run(async f=>{
    const a=await f.add('Primary'),client=await f.client();
    for(const name of ['pending.txt','later.txt','ignored.txt'])await a.text(name,name);
    const held=f.hold(a.p,entry=>entry.action==='upload_files' && entry.items.length===1);
    const pending=client.upload(a.initial,['pending.txt']);
    await held.waiting;
    const modal=f.barrier();
    const deciding=f.change(a.p,modal.pause);
    await modal.waiting;
    expect(a.p.switching).toBe(true);
    expect(f.ui.dialog.rows.map(row=>row.value)).toEqual(['stay','finish','cancel']);
    expect(f.ui.dialog.rows[0].detail).toContain(f.dir('DEV'));
    expect(f.ui.dialog.rows[1].detail).toContain(f.dir('PROD'));
    expect(f.ui.dialog.opts.placeHolder).toContain('1 remaining');
    expect((await client.upload(a.initial,['later.txt'])).error.code).toBe('switch_pending');
    await a.event('ignored.txt');
    expect(a.writes).toHaveLength(0);
    modal.release(choice);
    await deciding;
    expect(a.p.sessionId).toBe(a.initial.sessionId);
    expect(a.p.switching).toBe(false);
    held.release();
    expect((await pending).uploaded).toBe(1);
    expect((await client.upload(a.initial,['later.txt'])).uploaded).toBe(1);
    expect(await f.names()).toEqual(['later.txt','pending.txt']);
    expect(await f.names('PROD')).toEqual([]);
  }));

  test.each([0,1])('S3 Cancel Remaining and Switch after %i confirmed items preserves partial progress',confirmed=>run(async f=>{
    const a=await f.add('Primary'),client=await f.client();
    const planned=['first.txt','second.txt','third.txt'];
    for(const name of planned)await a.text(name,name);
    const held=f.hold(a.p,entry=>entry.action==='upload_files' && entry.items.length===3 &&
      entry.items.filter(item=>item.state==='confirmed').length===confirmed);
    const pending=client.upload(a.initial,planned);
    await held.waiting;
    const queued=await a.text('watcher.txt','before switch');
    f.ui.watches.get(a.service.workspace).change(queued);
    await f.change(a.p,'cancel');
    expect(a.p.profile).toBe('PROD');
    expect(f.ui.dialog.opts.placeHolder).toContain(confirmed+' confirmed');
    expect(f.ui.dialog.opts.placeHolder).toContain(3-confirmed+' remaining');
    held.release();
    await pending;
    await until(()=>!a.p.busy,'previous upload completion');
    expect(a.writes).toHaveLength(confirmed);
    const entry=a.p.journal.entries().find(row=>row.action==='upload_files');
    expect(entry.profile).toBe('DEV');
    expect(entry.items.filter(row=>row.state==='confirmed')).toHaveLength(confirmed);
    expect(entry.items.filter(row=>row.state==='not_sent')).toHaveLength(3-confirmed);
    expect(entry.status).toBe(confirmed?'partial':'cancelled');
    expect(f.ui.success.at(-1)).toContain(3-confirmed+' not sent');
    await a.connect();
    await _flushWatcherQueues();
    expect((await client.upload(a.initial,planned)).error.code).toBe('session_revoked');
    expect(await f.names('PROD')).toEqual([]);
    expect(await f.names()).toEqual(planned.slice(0,confirmed));
  }));
});

suite('T41 continuations during a switch',()=>{
  async function conflict(f) {
    const a=await f.add('Primary','DEV',{conflict:true});
    const client=await f.client();
    await f.initialize();
    const file='conflict.txt';
    await f.seed(a,file,'server text with a different size');
    await a.text(file,'local');
    const pending=await client.upload(a.initial,[file]);
    expect(pending).toMatchObject({terminal:false,uploaded:0,files:[{status:'conflict'}]});
    const [item]=(await client.call('conflicts_list',a.initial)).conflicts;
    expect(item.status).toBe('pending');
    return {a,client,file,conflictId:item.conflictId,pending};
  }
  async function decide(a,client,conflictId) {
    const snapshot=await client.call('conflicts_get',a.initial,{conflictId});
    expect(snapshot.status).toBe('pending');
    const original=await client.call('conflicts_read',a.initial,{conflictId,side:'remote'});
    expect(original.content).toBe('server text with a different size');
    const prepared=await client.change('conflicts_submit_local',a.initial,{conflictId,
      expectedRevision:snapshot.revision,expectedLocalSha256:snapshot.local.sha256,content:'resolved for DEV'});
    expect(prepared.ok).toBe(true);
    const result=await client.change('conflicts_resolve',a.initial,{conflictId,expectedRevision:prepared.revision,action:'upload'});
    expect(result.ok).toBe(true);
    return result;
  }

  test('S4 Finish and Switch permits resolving a real pending Local conflict on DEV while rejecting new uploads',()=>run(async f=>{
    const {a,client,file,conflictId,pending}=await conflict(f);
    const switched=f.change(a.p,'finish');
    await until(()=>a.p.finishing,'Finish and Switch');
    expect(f.ui.dialog.opts.placeHolder).toContain('1 in conflict');
    expect((await client.upload(a.initial,[file])).error.code).toBe('switch_pending');
    const result=await decide(a,client,conflictId);
    expect(result.revision).toBeGreaterThan(1);
    await switched;
    expect(a.p.profile).toBe('PROD');
    expect(a.writes).toHaveLength(1);
    expect(await f.names('PROD')).toEqual([]);
    expect((await f.data(file)).toString()).toBe('resolved for DEV');
    expect(isConflictPathActive(a.uri(file).fsPath)).toBe(false);
    const done=a.p.journal.entries().find(row=>row.operationId===pending.operationId);
    expect(done).toMatchObject({profile:'DEV',status:'completed',items:[{state:'confirmed'}]});
    expect(f.ui.success.at(-1)).toContain('1 confirmed');
    await a.connect();
    expect((await client.call('conflicts_get',a.initial,{conflictId})).error.code).toBe('session_revoked');
    await f.change(a.p,null,'DEV');
    await a.connect();
    expect((await client.call('conflicts_get',a.access(),{conflictId})).error.code).toBe('not_found');
  }));

  test.each(['pending','resolved'])('S5 cancel a %s Local conflict without a stale dispatch in either generation',state=>run(async f=>{
    const {a,client,file,conflictId}=await conflict(f);
    const held=f.hold(a.p,row=>row.action==='upload_files' && row.items.some(item=>item.state==='sending'));
    if(state==='resolved') {
      await decide(a,client,conflictId);
      await held.waiting;
    }
    await f.change(a.p,'cancel');
    held.release();
    await until(()=>!a.p.busy && !isConflictPathActive(a.uri(file).fsPath),'released conflict');
    expect(a.p.profile).toBe('PROD');
    expect(a.p.journal.entries().find(row=>row.action==='upload_files')).toMatchObject({
      status:'cancelled',items:[{state:state==='resolved'?'refused':'conflict'}],
    });
    await a.connect();
    expect((await client.change('conflicts_resolve',a.initial,{conflictId,action:'cancel',expectedRevision:1}))
      .error.code).toBe('session_revoked');
    expect(a.writes).toHaveLength(0);
    expect(await f.names('PROD')).toEqual([]);
    expect((await f.data(file)).toString()).toBe('server text with a different size');
    await f.change(a.p,null,'DEV');
    await a.connect();
    expect((await client.call('conflicts_get',a.access(),{conflictId})).error.code).toBe('not_found');
  }));

  test.each(['stop','revoke'])('S6 %s interrupts the drain without a later automatic switch',reason=>run(async f=>{
    const {a,client,file,conflictId,pending}=await conflict(f);
    const switching=f.change(a.p,'finish');
    await until(()=>a.p.finishing,'open drain');
    if(reason==='revoke')await a.p.revoke();
    else f.ui.cancel();
    await switching;
    expect(a.p.profile).toBe('DEV');
    expect(a.p.switching).toBe(false);
    if(reason==='stop') {
      expect((await client.change('conflicts_resolve',a.initial,{conflictId,expectedRevision:1,action:'cancel'})).ok).toBe(true);
      expect(await client.call('uploads_wait',a.initial,{operationId:pending.operationId})).toMatchObject({
        terminal:true,uploaded:0,files:[{status:'cancelled'}],
      });
    } else expect(a.p.state()).toBe('revoked');
    await until(()=>!a.p.busy && !isConflictPathActive(a.uri(file).fsPath),'stopped conflict');
    expect(a.p.journal.entries().find(row=>row.action==='upload_files').status).toBe('cancelled');
    expect(a.p.profile).toBe('DEV');
    expect(await f.names('PROD')).toEqual([]);
    expect(a.writes).toHaveLength(0);
  }));

  test.each(['finish','cancel'])('S7 %s while approval remains open, a second live project publishes independently',choice=>run(async f=>{
    const a=await f.add('First','DEV',{remote:true,ask:true});
    const b=await f.add('Neighbour','SECOND');
    const first=await f.client(),second=await f.client();
    const file='before-switch.txt';
    await f.seed(a,file,'before approval');
    const {revision}= (await first.call('remote_stat',a.initial,{path:file,hash:true})).result;
    const pending=await first.change('remote_write',a.initial,{
      path:file,mode:'replace',content:'approved DEV',expectedRevision:revision,
    });
    expect(pending).toMatchObject({terminal:false,status:'awaitingApproval'});
    const [page]=f.ui.panels;
    expect(page.active).toBe(true);
    const modal=f.barrier();
    const switching=f.change(a.p,modal.pause);
    await modal.waiting;
    expect(f.ui.dialog.opts.placeHolder).toContain('1 awaiting approval');
    expect((await second.change('remote_write',a.initial,{path:'new.txt',mode:'create',content:'forbidden'})).error.code)
      .toBe('switch_pending');
    await b.text('independent.txt','neighbour bytes');
    const published=await second.upload(b.initial,['independent.txt']);
    expect(published).toMatchObject({terminal:true,uploaded:1});
    expect((await f.data('independent.txt','SECOND')).toString()).toBe('neighbour bytes');
    expect(page.active).toBe(true);
    expect(a.writes).toHaveLength(0);
    const status=await first.call('files_wait',a.initial,{operationId:pending.operationId,timeoutSeconds:1});
    expect(status).toMatchObject({terminal:false,status:'awaitingApproval'});
    modal.release(choice);
    if(choice==='finish') {
      await until(()=>a.p.finishing,'finishing the approval on DEV');
      expect((await first.call('remote_stat',a.initial,{path:file})).error.code).toBe('switch_pending');
      page.choose('run');
    }
    await switching;
    await until(()=>!a.p.busy && !page.active,'approval closure');
    if(choice==='cancel')page.choose('run');
    const recorded=a.p.journal.entries().find(row=>row.operationId===pending.operationId);
    expect(recorded).toMatchObject({status:choice==='finish'?'completed':'cancelled',
      items:[{state:choice==='finish'?'confirmed':'not_sent'}]});
    expect(a.p.profile).toBe('PROD');
    expect(b.p.profile).toBe('DEV');
    expect(b.p.filesConnected).toBe(true);
    expect(await f.names('PROD')).toEqual([]);
    expect((await f.data(file)).toString()).toBe(choice==='finish'?'approved DEV':'before approval');
    expect(a.writes.filter(row=>row.name==='ext_openssh_rename')).toHaveLength(choice==='finish'?1:0);
    if(choice==='cancel')expect(a.writes).toHaveLength(0);
    await a.connect();
    expect((await first.call('files_wait',a.initial,{operationId:pending.operationId,timeoutSeconds:1})).error.code)
      .toBe('session_revoked');
  }));

  test('S8 permission accepted just before Cancel Remaining cannot publish staging to either site',()=>run(async f=>{
    const a=await f.add('Primary','DEV',{remote:true,ask:true});
    const client=await f.client();
    const file='approved.txt';
    await f.seed(a,file,'before');
    const {revision}=(await client.call('remote_stat',a.initial,{path:file,hash:true})).result;
    const held=f.hold(a.p,row=>row.action==='remote_write' && row.items.some(item=>item.state==='sending'));
    const result=await client.change('remote_write',a.initial,{path:file,mode:'replace',
      expectedRevision:revision,content:'authorized for earlier DEV generation'});
    expect(result.status).toBe('awaitingApproval');
    f.ui.panels[0].choose('run');
    await held.waiting;
    expect(a.writes.filter(row=>row.path.startsWith(f.fx.privateDir+'/'))).toHaveLength(1);
    await f.change(a.p,'cancel');
    held.release();
    await until(()=>!a.p.busy,'cancelled approved write');
    expect((await f.data(file)).toString()).toBe('before');
    expect(await f.names('PROD')).toEqual([]);
    expect(a.writes.some(row=>row.name==='ext_openssh_rename')).toBe(false);
    const entry=a.p.journal.entries().find(row=>row.operationId===result.operationId);
    expect(entry).toMatchObject({status:'cancelled',items:[{state:'refused'}]});
    await a.connect();
    expect((await client.call('files_wait',a.initial,{operationId:result.operationId})).error.code).toBe('session_revoked');
  }));

  test('S9 already dispatched Local file loses confirmation during a switch, later batch items stay unsent',()=>run(async f=>{
    const a=await f.add('Primary'),client=await f.client();
    const files=['dispatched.txt','never.txt'];
    for (const file of files)await a.text(file,file);
    const remote=await a.p.run(a.p.config,'fixture','.',()=>a.service.getRemoteFileSystem(a.p.config));
    const put=remote.put.bind(remote);
    const held=f.barrier();
    remote.put=async(...args)=>{await put(...args);await held.pause();};
    const request=client.upload(a.initial,files);
    await held.waiting;
    expect((await f.data(files[0])).toString()).toBe(files[0]);
    await f.change(a.p,'cancel');
    expect(f.ui.dialog.opts.placeHolder).toContain('1 awaiting verification');
    held.release();
    await request;
    await until(()=>!a.p.busy,'old file cleanup');
    const entry=a.p.journal.entries().find(row=>row.action==='upload_files');
    expect(entry).toMatchObject({status:'unknown',profile:'DEV',items:[{state:'unknown'},{state:'not_sent'}]});
    await a.connect();
    expect(await f.names('PROD')).toEqual([]);
    expect(await f.names()).toEqual([files[0]]);
    expect(a.writes).toHaveLength(1);
  }));
});
