'use strict';
jest.mock('../../src/mcp/approval',()=>({askApproval:jest.fn()}));
jest.mock('../../src/modules/activity',()=>({withActivityOrigin:(_origin,action)=>action()}));
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {Readable} = require('node:stream');
const {loadLab} = require('./managedSshLab');
const {Journal} = require('../../src/access/trace');
const {digest} = require('../../src/access/storage');
const SSHClient = require('../../src/core/remote-client/sshClient').default;
const {executeSsh} = require('../../src/ssh/commands');
const {OperationError} = require('../../src/mcp/operationContext');
const {Operations,budgets} = require('../../src/mcp/operations');
const {askApproval} = require('../../src/mcp/approval');

const suite = process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
suite('Managed SSH receipt and output ownership against OpenSSH',()=>{
  let lab, client, project, journal, storage, operations, exchange, grant, active;
  function actor() {
    const controller = new AbortController();
    return {owner:randomUUID(),channel:'builtin',signal:controller.signal,controller,
      check(){if(controller.signal.aborted)throw new OperationError('session_revoked','Exchange closed.','blocked');}};
  }
  function execute(input,owner=exchange) {
    return operations.dispatch(project,owner,'ssh_exec',input,ctx=>executeSsh(project,input,ctx));
  }
  function rpc(tool,input,owner=exchange) {
    return operations.dispatch(project,owner,tool,input,()=>{throw new Error('Continuation must not execute a second SSH command.');});
  }
  beforeAll(async()=>{
    lab=loadLab();
    const settings=lab.ssh();
    client=new SSHClient(settings);
    await client.connectTransport(settings,lab.auth);
  });
  beforeEach(async()=>{
    grant=new AbortController();active=new Set();
    storage=await fs.mkdtemp(path.join(os.tmpdir(),'synclab-receipts-'));
    const connectionId=randomUUID(),targetId=randomUUID();
    journal=new Journal(storage,connectionId);
    exchange=actor();
    operations=new Operations();
    project={
      label:'Lab · DEV',environment:'DEV',targetId,connectionId,sessionId:randomUUID(),generation:1,
      aiSignal:grant.signal,journal,service:{},isRemote:false,
      policy:{sshCommands:'fullAccess',actions:{},files:[{path:'.',actions:['read']}],
        directoryConfirmed:true,workingDirectory:lab.cwd,timeoutSeconds:10},
      sshOptions:{host:'127.0.0.1',port:22,username:'lab'},
      guard:()=>()=>{if(grant.signal.aborted)throw new Error('Revoked');},
      approveLocal:async()=>false,openSsh:async()=>client,
      track:task=>{active.add(task);task.finally(()=>active.delete(task));return task;},
      traceTarget:()=>({connectionId,targetId,profile:'DEV',environment:'DEV'}),
    };
    askApproval.mockReset();
  });
  afterEach(async()=>{
    grant.abort();
    await Promise.allSettled([...active]);
    operations.dispose();
    await journal.flush();
    await fs.rm(storage,{recursive:true,force:true});
    jest.restoreAllMocks();
  });
  afterAll(()=>client?.end());

  test('T29 accepted duplicate shares one execution, internal wait can time out, stale IDs cannot be replayed',async()=>{
    const exec=jest.spyOn(client,'exec');
    const requestId=randomUUID();
    const input={requestId,command:"sleep 1.4; printf 'Привет'; printf warning >&2",timeoutSeconds:1};
    const [first,duplicate]=await Promise.all([execute(input),execute({...input,timeoutSeconds:5})]);
    expect(first.data).toMatchObject({ok:false,terminal:false,timedOut:true,requestId});
    const {operationId}=first.data;
    expect(duplicate.data).toMatchObject({ok:true,status:'completed',terminal:true,operationId,result:{exitCode:0}});
    expect(exec).toHaveBeenCalledTimes(1);
    expect((await execute(input)).data.operationId).toBe(operationId);
    await expect(execute({...input,command:'true'})).rejects.toMatchObject({code:'request_mismatch'});
    await expect(execute(input,actor())).rejects.toMatchObject({code:'not_owned'});
    await expect(rpc('ssh_cancel',{operationId},actor())).rejects.toMatchObject({code:'not_owned'});
    const page={operationId,stream:'stdout',offset:0,maxBytes:5};
    await expect(rpc('ssh_output',page,actor())).rejects.toMatchObject({code:'not_owned'});
    const p=(await rpc('ssh_output',page)).data.result;
    expect(p).toMatchObject({content:'Пр',nextOffset:4,eof:false});
    expect((await rpc('ssh_output',{...page,offset:p.nextOffset,maxBytes:16})).data.result)
      .toMatchObject({content:'ивет',eof:true});
    expect((await rpc('ssh_output',{...page,stream:'stderr',maxBytes:16})).data.result.content).toBe('warning');
    await expect(rpc('ssh_output',{...page,offset:1})).rejects.toMatchObject({code:'invalid_offset'});
    expect(journal.entries()).toHaveLength(1);
    const record = await fs.readFile(path.join(storage,'activity',project.connectionId,operationId+'.record'),'utf8');
    expect(record.includes(input.command)||record.includes('Привет')||record.includes('warning')).toBe(false);
    expect(record.includes(requestId)&&record.includes(operationId)).toBe(true);
    const now=Date.now();
    const clock=jest.spyOn(Date,'now').mockReturnValue(now+budgets.resultsMs+1);
    try {
      await expect(execute(input)).rejects.toMatchObject({code:'result_expired'});
      await expect(rpc('ssh_output',page)).rejects.toMatchObject({code:'result_expired'});
    } finally {clock.mockRestore();}
    expect(exec).toHaveBeenCalledTimes(1);
    operations.dispose();operations=new Operations();
    await expect(execute(input)).rejects.toMatchObject({code:'verification_required'});
    expect(exec).toHaveBeenCalledTimes(1);
  },10000);

  test('T29 one pending approval, same request after a lost response, no second execution or approval',async()=>{
    project.policy.sshCommands='askEveryTime';
    const exec=jest.spyOn(client,'exec');
    let allow;
    askApproval.mockImplementation(()=>new Promise(resolve=>{allow=resolve;}));
    const input={requestId:randomUUID(),command:'printf ready',timeoutSeconds:3};
    const initial=await execute(input);
    const {operationId}=initial.data;
    expect(initial.data).toMatchObject({ok:false,status:'awaitingApproval',terminal:false});
    expect((await execute(input)).data).toMatchObject({operationId,status:'awaitingApproval'});
    expect(askApproval).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();
    await expect(rpc('ssh_wait',{operationId},actor())).rejects.toMatchObject({code:'not_owned'});
    allow();
    expect((await rpc('ssh_wait',{operationId,timeoutSeconds:5})).data).toMatchObject({ok:true,status:'completed'});
    expect((await execute(input)).data).toMatchObject({ok:true,operationId});
    expect(exec).toHaveBeenCalledTimes(1);
    expect(askApproval).toHaveBeenCalledTimes(1);
  });

  test('T28 an owner in Activity can stop just the selected live operation',async()=>{
    const initial=await execute({requestId:randomUUID(),command:'sleep 4',timeoutSeconds:1});
    const {operationId}=initial.data;
    expect(initial.data.terminal).toBe(false);
    expect(operations.cancelFromEditor({...project},operationId)).toBe(false);
    expect(operations.cancelFromEditor(project,operationId)).toBe(true);
    const ended=await rpc('ssh_wait',{operationId,timeoutSeconds:3});
    expect(ended.data).toMatchObject({terminal:true,status:'unknown'});
    expect(operations.cancelFromEditor(project,operationId)).toBe(false);
    expect((await execute({requestId:randomUUID(),command:'printf ready'})).data.ok).toBe(true);
  },10000);

  test('T28 cancellation of a sent command stays uncertain, no automatic retry',async()=>{
    const input={requestId:randomUUID(),command:'sleep 3',timeoutSeconds:1};
    const exec=jest.spyOn(client,'exec');
    const {operationId}= (await execute(input)).data;
    const action=(await rpc('ssh_cancel',{operationId})).data;
    expect(action).toMatchObject({ok:false,status:'cancelRequested',terminal:false});
    const final=(await rpc('ssh_wait',{operationId,timeoutSeconds:3})).data;
    expect(final).toMatchObject({ok:false,terminal:true,status:'unknown'});
    expect((await execute(input)).data).toMatchObject({operationId,status:'unknown'});
    expect(exec).toHaveBeenCalledTimes(1);
  },10000);

  test('T49 old Local upload receipt does not verify a newer publication at the same path',async()=>{
    const SFTPFileSystem=require('../../src/core/fs/sftpFileSystem').default;
    const files=new SFTPFileSystem(path.posix,{client});
    await client.ensureSftp();
    const name='revision-'+randomUUID()+'.php';
    const full=lab.cwd+'/'+name;
    const upload=async(bytes,flags)=>{
      const request={requestId:randomUUID(),timeoutSeconds:4};
      const {data}=await operations.dispatch(project,exchange,'upload_files',request,async job=>{
        // Exercise the product SFTP writer and receipt store without a personal editor profile.
        const fd=await files.open(full,flags,0o600);
        try {await files.put(Readable.from([bytes]),full,{fd,autoClose:false});}
        finally {await files.close(fd);}
        job.rememberUpload(name,digest(bytes));
        return {ok:true,total:1,uploaded:1};
      });
      expect(data.error?.code).toBeUndefined();
      expect(data.ok).toBe(true);
      return data.operationId;
    };
    const lint=id=>execute({action:'php.lint',parameters:{path:name,uploadOperationId:id},
      requestId:randomUUID(),timeoutSeconds:5});
    try{
      const first=await upload(Buffer.from('<?php echo 1;'),'wx');
      const check=(await lint(first)).data;
      expect(check.error?.code).toBeUndefined();
      expect(check).toMatchObject({ok:true,result:{syntaxValid:true}});
      const second=await upload(Buffer.from('<?php echo 2;'),'w');
      expect((await lint(first)).data).toMatchObject({ok:false,error:{code:'stale_revision'}});
      expect((await lint(second)).data).toMatchObject({ok:true,result:{syntaxValid:true}});
      expect((await lint(first)).data).toMatchObject({ok:false,error:{code:'stale_revision'}});
    } finally {await files.unlink(full);}
  });
});
