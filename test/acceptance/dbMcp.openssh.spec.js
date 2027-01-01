'use strict';
// A separate real SDK process per exchange. Only editor input, confirmation
// and private secret lookups are controlled by this fixture.
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
jest.mock('vscode',()=>{
  const gui=require('./remoteTransfers.fixture').makeUi();
  const base=require('../fixtures/liveConflict').editor();
  return {...base,...gui,workspace:base.workspace,window:{...base.window,...gui.window}};
});
jest.mock('../../src/mcp/approval',()=>({askApproval:jest.fn()}));
jest.mock('../../src/core/remote-client/hostKeyStore',()=>({
  checkHostKey:async(host,port,fp)=>require('./managedSshLab').loadLab().auth.verifyHostKey(fp,host,port),
}));
const {loadLab}=require('./managedSshLab');
const {serve}=require('../fixtures/mcpHost');
const {MCP_CONFIG_ENV}=require('../../src/mcp/conflictContract');
const {askApproval}=require('../../src/mcp/approval');
const {OperationError}=require('../../src/mcp/operationContext');
const {databaseSecret}=require('../../src/mysql/settings');
const {MysqlAdapter}=require('../../src/mysql/adapter');
const {MysqlSession}=require('../../src/mysql/driver');
const {reserveCursor}=require('../../src/access/cursors');
const {Journal}=require('../../src/access/trace');
const {objectName}=require('./mysqlFixture');
const {intercept}=require('./mysqlReceipt.fixture');
const {loseFirstReply}=require('../fixtures/mcpResponseLoss');
const FileService=require('../../src/core/fileService').default;

const suite=process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
suite('MySQL with two MCP clients and a real SSH route',()=>{
  let lab,root,bridge,adapter,p,one,two,base,context,db,disabled,second;
  const clients=new Set();
  const passwords=new Map();
  async function connect(){
    const transport=new StdioClientTransport({
      command:process.execPath,args:[process.env.SFTP_TEST_SERVER || path.resolve(__dirname,'../../dist/mcp-server.js')],
      env:{[MCP_CONFIG_ENV]:JSON.stringify(bridge.ipc.builtin),HOME:root,USERPROFILE:root,SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},
      stderr:'pipe',
    });
    const client=new Client({name:'database-qa',version:'1'});
    clients.add(client);
    await client.connect(transport);
    async function call(name,input={},options){
      const response=await client.callTool({name,arguments:input},undefined,options);
      const data=response.structuredContent;
      const text=require('../fixtures/mcpText').textReply(response.content);
      expect(text.ok).toBe(data.ok);
      expect(text.operationId).toBe(data.operationId);
      expect(text.terminal).toBe(data.terminal);
      expect(response.isError===true).toBe(data.ok===false&&data.terminal!==false);
      return data;
    }
    call.lose=(name,input)=>loseFirstReply(transport,options=>call(name,input,options));
    call.close=async()=>{await client.close();clients.delete(client);};
    return call;
  }
  function binding(alias,role='writer',policy='fullAccess'){
    const settings=lab.db(role);
    const record={alias,databaseId:randomUUID(),username:settings.user,host:settings.host,port:settings.port,
      tls:true,caPath:lab.file('ssh/ca.pem'),schema:settings.database,policy};
    passwords.set(databaseSecret(p,record),settings.password);
    return record;
  }
  const query=(target,sql,extra={})=>target('db_query',{...context,databaseId:db.databaseId,requestId:randomUUID(),sql,...extra});
  const transaction=(target,action,transactionId,extra={})=>target('db_transaction',{
    ...context,databaseId:db.databaseId,requestId:randomUUID(),action,transactionId,...extra,
  });
  const control=(target,operationId,extra={},command='db_wait')=>target(command,{...context,operationId,timeoutSeconds:10,
    ...(command==='db_cancel'?{timeoutSeconds:undefined}:{}),...extra});
  async function ready(){
    await p.explicit('ssh');
    context={...base,sessionId:(await one('get_capabilities',base)).sessionId};
    expect(context.sessionId).toBeTruthy();
  }
  async function close(){
    await Promise.allSettled(Array.from(clients,client=>client.close()));
    clients.clear();
    await bridge?.dispose();
    adapter?.dispose();
    passwords.clear();
    if(root && path.dirname(root)===os.tmpdir() && path.basename(root).startsWith('managed-db-')) {
      await fs.rm(root,{recursive:true,force:true});
    }
  }
  beforeEach(async()=>{
    askApproval.mockReset();
    lab=loadLab();
    root=await fs.mkdtemp(path.join(os.tmpdir(),'managed-db-'));
    const workspace=path.join(root,'workspace');
    await fs.mkdir(workspace);
    const config={...lab.ssh('noCli'),protocol:'sftp',remotePath:lab.cwd,profiles:{PROD:{remotePath:'/home/lab/prod/public'}}};
    const service=new FileService(workspace,workspace,config);
    adapter=new MysqlAdapter();
    bridge=await serve({service,storage:path.join(root,'storage'),handlers:{database:adapter},legacy:false,remote:true});
    p=bridge.project;
    p.secretStorage.get=async key=>passwords.get(key);
    db=binding('Catalog');
    disabled=binding('Hidden','writer','disabled');
    second=binding('Reports','reader','readOnly');
    p.policy.databases=[db,disabled,second];
    p.policy.aiAccess='onConnect';
    one=await connect();
    two=await connect();
    base={workspace:bridge.bucket,connectionId:p.connectionId};
    context={...base,sessionId:p.sessionId};
  },30000);
  afterEach(close,20000);

  async function receiptTable(run){
    db=binding('Receipts','tester');
    p.policy.databases=[db];
    await ready();
    const table='disposable.'+objectName('receipt');
    const read=async()=>Number((await query(two,'SELECT n FROM '+table)).result.rows[0][0]);
    expect((await query(two,'CREATE TABLE '+table+'(n INT, note VARCHAR(64)) ENGINE=InnoDB')).ok).toBe(true);
    try {
      expect((await query(two,'INSERT INTO '+table+' VALUES (0,NULL)')).ok).toBe(true);
      await run(table,read);
    } finally {expect((await query(two,'DROP TABLE IF EXISTS '+table)).ok).toBe(true);}
  }

  async function reopened(requestId){
    await p.journal.flush();
    const journal=new Journal(bridge.store.root,p.connectionId);
    await journal.load();
    const find=()=>journal.entries().find(row=>row.requestId===requestId);
    const entry=find();
    expect(entry?.databaseId).toBe(db.databaseId);
    await journal.clearCompleted();
    expect(find()?.operationId).toBe(entry.operationId);
    return entry;
  }

  test.each([
    ['commit','pending'],['rollback','pending'],['active','pending'],['chain','pending'],['ddl','pending'],
    ['commit','completed'],['call','pending'],
  ])('T35 T36 T56 stdio closes during the %s receipt (%s)',async (action,phase)=>{
    await receiptTable(async (table,read)=>{
      const {transactionId}=(await transaction(one,'begin')).result;
      const requestId=randomUUID(),marker=randomUUID();
      function submit(){
        const ids={transactionId,requestId};
        if(action==='active')return query(one,'UPDATE '+table+' SET n=n+1,note=?',{...ids,values:[marker]});
        if(action==='ddl')return query(one,'CREATE TABLE '+table+' (n INT)',ids);
        if(action==='chain')return query(one,'COMMIT AND CHAIN',ids);
        if(action==='call')return query(one,'CALL pages()',ids);
        return transaction(one,action,transactionId,{requestId});
      }
      if(action!=='active')expect((await query(one,'UPDATE '+table+' SET n=n+1',{transactionId})).ok).toBe(true);
      const save=p.journal.save.bind(p.journal);
      const step=action==='ddl'?'refused':'confirmed';
      const execution=jest.spyOn(adapter,'execute');
      const inspections=jest.spyOn(MysqlSession.prototype,'inspect');
      let receipt,closedBeforeSave;
      const spy=jest.spyOn(p.journal,'save').mockImplementation(async row=>{
        if(!receipt && row.requestId===requestId && row.status===phase && row.items[0]?.state===step){
          receipt=JSON.parse(JSON.stringify(row));
          const signal=execution.mock.calls[0][3].ownerSignal;
          await one.close();
          for(let i=0;i<200 && !signal.aborted;i++)await new Promise(resolve=>setTimeout(resolve,10));
          closedBeforeSave=signal.aborted && adapter.activeTransactions(p)===0;
        }
        return save(row);
      });
      try {
        const answer=await submit().then(data=>data.error?.code||'delivered',()=> 'closed');
        expect(['closed','session_revoked']).toContain(answer);
        await Promise.allSettled([...p.pending]);
        expect(execution).toHaveBeenCalledTimes(1);
        // CALL reads the counters before execution. Losing the exchange while
        // saving its acknowledgement must prevent the second inspection.
        if(action==='call')expect(inspections).toHaveBeenCalledTimes(1);
      } finally {spy.mockRestore();execution.mockRestore();inspections.mockRestore();}
      expect(closedBeforeSave).toBe(true);
      const state={commit:'committed',rollback:'rolledBack',active:'active',chain:'active',call:'active',ddl:'unknown'}[action];
      expect(receipt.transactionState).toBe(state);
      const entry=await reopened(requestId);
      expect(entry).toMatchObject({operationId:receipt.operationId,transactionState:state,items:[{state:step}]});
      if(action==='ddl'){
        expect(entry).toMatchObject({status:'failed',error:'db_query_rejected',verifyPreviousChanges:true});
      }else{
        expect(entry).toMatchObject({status:'completed',interrupted:true,warning:'delivery_interrupted'});
        expect(entry.error).toBeUndefined();
      }
      if(action==='active')expect(entry).toMatchObject({affectedRows:1,verifyPreviousChanges:true});
      if(action==='call')expect(entry).toMatchObject({verifyPreviousChanges:true,previousTransactionState:'unknown'});
      if(action==='chain')expect(entry).toMatchObject({transactionChange:'chained',previousTransactionState:'committed'});
      if(action==='commit'||action==='rollback')expect(entry.transactionAction).toBe(action);
      if(action==='commit')expect(entry.verified).toBe(false);
      const serialized=JSON.stringify([receipt,entry]);
      for(const token of [table,transactionId,marker,'UPDATE ','COMMIT','ROLLBACK'])expect(serialized.includes(token)).toBe(false);
      expect(await read()).toBe(['commit','chain','ddl'].includes(action)?1:0);
    });
  },30000);

  test.each(['commit','rollback'])('T34 T56 declining %s keeps the earlier change available for verification',async action=>{
    await receiptTable(async (table,read)=>{
      db.policy='askEveryTime';
      const decisions=[];
      askApproval.mockImplementation(()=>new Promise((resolve,reject)=>decisions.push({resolve,reject})));
      const decide=async (reply,accept=true)=>{
        expect(reply.status).toBe('awaitingApproval');
        const prompt=decisions.shift();
        if(accept)prompt.resolve();
        else prompt.reject(new OperationError('approval_rejected','Refused.','denied'));
        return control(one,reply.operationId);
      };
      try {
        const {transactionId}=(await decide(await transaction(one,'begin'))).result;
        const change=await decide(await query(one,'UPDATE '+table+' SET n=n+1',{transactionId}));
        expect(change.result.affectedRows).toBe(1);
        const requestId=randomUUID();
        const response=await decide(await transaction(one,action,transactionId,{requestId}),false);
        expect(response).toMatchObject({ok:false,status:'denied',result:{transactionState:'unknown',rollbackConfirmed:false}});
        expect(adapter.activeTransactions(p)).toBe(0);
        expect(askApproval).toHaveBeenCalledTimes(3);
        const entry=await reopened(requestId);
        expect(entry).toMatchObject({operationId:response.operationId,status:'denied',transactionAction:action,
          transactionState:'unknown',verifyPreviousChanges:true});
        expect(JSON.stringify(entry).includes(transactionId)).toBe(false);
        expect((await transaction(one,action,transactionId,{requestId})).operationId).toBe(entry.operationId);
        expect(askApproval).toHaveBeenCalledTimes(3);
      } finally {db.policy='fullAccess';}
      expect(await read()).toBe(0);
    });
  },30000);

  test('T35 T56 an interrupted group preserves a confirmed COMMIT across restart and Clear Completed',async()=>{
    await receiptTable(async (table,read)=>{
      const {transactionId}=(await transaction(one,'begin')).result;
      const requestId=randomUUID();
      expect((await query(one,'UPDATE '+table+' SET n=n+1',{transactionId})).result.affectedRows).toBe(1);
      const target=path.join(root,'interrupted','activity',p.connectionId);
      await fs.mkdir(target,{recursive:true,mode:0o700});
      const save=p.journal.save.bind(p.journal);
      const spy=jest.spyOn(p.journal,'save').mockImplementation(async row=>{
        await save(row);
        if(row.requestId!==requestId || row.status!=='pending' || row.items[0]?.state!=='confirmed')return;
        const file=row.operationId+'.record';
        await fs.copyFile(path.join(bridge.store.root,'activity',p.connectionId,file),path.join(target,file));
      });
      let response;
      try {response=await transaction(one,'commit',transactionId,{requestId});}
      finally {spy.mockRestore();}
      expect(response.result.transactionState).toBe('committed');
      const restart=new Journal(path.join(root,'interrupted'),p.connectionId);
      await restart.load();
      await restart.clearCompleted();
      expect(restart.entries()).toMatchObject([{requestId,operationId:response.operationId,transactionAction:'commit',
        status:'completed',transactionState:'committed',verified:false,interrupted:true}]);
      await restart.review(response.operationId);
      await restart.clearCompleted();
      expect(restart.entries()).toHaveLength(0);
      expect(await read()).toBe(1);
    });
  },30000);

  test('T36 T56 rejected DDL retains the need to verify earlier work across restart and cleanup',async()=>{
    await receiptTable(async (table,read)=>{
      const {transactionId}=(await transaction(one,'begin')).result;
      const requestId=randomUUID();
      await query(one,'UPDATE '+table+' SET n=n+1',{transactionId});
      expect(await read()).toBe(0);
      const response=await query(one,'CREATE TABLE '+table+' (n INT)',{requestId,transactionId});
      expect(response).toMatchObject({ok:false,error:{code:'db_query_rejected'},result:{
        transactionState:'unknown',transactionChange:'endedAfterError',verifyPreviousChanges:true}});
      const entry=await reopened(requestId);
      expect(entry).toMatchObject({operationId:response.operationId,status:'failed',error:'db_query_rejected',
        transactionState:'unknown',transactionChange:'endedAfterError',verifyPreviousChanges:true,items:[{state:'refused'}]});
      expect(JSON.stringify(entry).includes(table)).toBe(false);
      expect(await read()).toBe(1);
      expect((await transaction(one,'rollback',transactionId)).error.code).toBe('transaction_unavailable');
    });
  },25000);

  test('T35 T56 an unanswered COMMIT remains unknown even if the data later proves it was applied',async()=>{
    await receiptTable(async (table,read)=>{
      const current=intercept({ssh:p.sshClient});
      const requestId=randomUUID();
      let transactionId,response;
      try {
        transactionId=(await transaction(one,'begin')).result.transactionId;
        const change=await query(one,'UPDATE '+table+' SET n=n+1',{transactionId});
        expect(change.result.affectedRows).toBe(1);
        current.drop=true;
        response=await transaction(one,'commit',transactionId,{requestId});
        expect(response).toMatchObject({ok:false,status:'unknown',error:{code:'commit_unknown'},
          result:{transactionState:'unknown'}});
        expect(current.dropped).toBeGreaterThan(0);
      } finally {current.restore();}
      const entry=await reopened(requestId);
      expect(entry).toMatchObject({operationId:response.operationId,status:'unknown',error:'commit_unknown',
        transactionAction:'commit',transactionState:'unknown',verifyPreviousChanges:true,items:[{state:'unknown'}]});
      expect(await read()).toBe(1);
      const replay=await transaction(one,'commit',transactionId,{requestId});
      expect(replay).toMatchObject({operationId:entry.operationId,error:{code:'commit_unknown'}});
      expect(await read()).toBe(1);
    });
  },25000);

  test('T38 two slots are shared by manual, database and MCP diagnostics on one project',async()=>{
    await ready();
    const connection=p.sshClient;
    const entered=[];
    let resume;
    const gate=new Promise(resolve=>{resume=resolve;});
    const task=async transport=>{entered.push(transport);await gate;return 'complete';};
    const checks=[p.diagnostic('ssh',task),p.diagnostic('ssh',task)];
    try{
      for(let i=0;i<100 && entered.length<2;i++)await new Promise(resolve=>setTimeout(resolve,10));
      expect(entered).toHaveLength(2);
      expect(p.pendingCount).toBe(2);
      await expect(p.diagnostic('ssh',task)).rejects.toMatchObject({code:'busy'});
      await expect(adapter.test(p,db)).rejects.toMatchObject({code:'busy'});
      expect((await query(one,'SELECT 42')).error.code).toBe('busy');
      expect(entered).toHaveLength(2);
      expect(p.sshClient===connection).toBe(true);
    }finally{resume();await Promise.all(checks);}
    await expect(p.diagnostic('ssh',async()=>{throw new Error('test failure');})).rejects.toThrow('test failure');
    expect(p.pendingCount).toBe(0);
    await adapter.test(p,db);
    expect((await query(one,'SELECT 42')).ok).toBe(true);
  },15000);

  test('T29 dropped refusal before acceptance has no operation, channel or approval',async()=>{
    await ready();
    const requestId=randomUUID();
    const forward=jest.spyOn(p.sshClient,'forward');
    const input={...context,databaseId:disabled.databaseId,requestId,sql:'SELECT 42'};
    expect(await one.lose('db_query',input)).toMatchObject({terminal:true,code:'db_disabled',operationId:undefined});
    expect(forward).not.toHaveBeenCalled();
    expect(askApproval).not.toHaveBeenCalled();
    expect(p.journal.entries().find(row=>row.requestId===requestId)).toBeUndefined();
    expect((await query(one,'SELECT 42')).ok).toBe(true);
    expect(forward).toHaveBeenCalledTimes(1);
  },15000);

  test('T29 client loses the approval receipt, one decision and one update survive an SDK timeout',async()=>{
    await receiptTable(async (table,read)=>{
      db.policy='askEveryTime';
      let allow;
      askApproval.mockImplementation(()=>new Promise(resolve=>{allow=resolve;}));
      const requestId=randomUUID();
      const input={...context,databaseId:db.databaseId,requestId,sql:'UPDATE '+table+' SET n=n+1'};
      const execute=jest.spyOn(adapter,'execute');
      try {
        const lost=await one.lose('db_query',input);
        expect(lost).toMatchObject({status:'awaitingApproval',terminal:false,operationId:expect.any(String)});
        const reply=await one('db_query',{...input,timeoutSeconds:4});
        expect(reply).toMatchObject({operationId:lost.operationId,status:'awaitingApproval',terminal:false});
        expect(askApproval).toHaveBeenCalledTimes(1);
        expect(execute).toHaveBeenCalledTimes(1);
        allow();
        const result=await control(one,reply.operationId);
        expect(result).toMatchObject({ok:true,status:'completed',result:{affectedRows:1}});
        expect(execute).toHaveBeenCalledTimes(1);
        expect(p.journal.entries().filter(row=>row.requestId===requestId)).toHaveLength(1);
      } finally {allow?.();db.policy='fullAccess';execute.mockRestore();}
      expect(await read()).toBe(1);
    });
  },22000);

  test('T29 real SDK timeout and internal timedOut are distinct and never restart an active statement',async()=>{
    await receiptTable(async (table,read)=>{
      const requestId=randomUUID();
      const input={...context,databaseId:db.databaseId,requestId,sql:'UPDATE '+table+' SET n=n+1 WHERE SLEEP(2.5)=0'};
      const execute=jest.spyOn(adapter,'execute');
      try {
        await expect(one('db_query',{...input,timeoutSeconds:6},{timeout:350})).rejects.toMatchObject({code:-32001});
        const [short,late]=await Promise.all([one('db_query',{...input,timeoutSeconds:1}),
          one('db_query',{...input,timeoutSeconds:7})]);
        expect(short).toMatchObject({ok:false,terminal:false,timedOut:true,requestId});
        expect(late).toMatchObject({ok:true,terminal:true,operationId:short.operationId,result:{affectedRows:1}});
        expect((await control(one,short.operationId)).ok).toBe(true);
        expect((await two('db_query',input)).error.code).toBe('not_owned');
        expect((await one('db_query',{...input,sql:'SELECT 3'})).error.code).toBe('request_mismatch');
        expect(execute).toHaveBeenCalledTimes(1);
        expect(p.journal.entries().filter(row=>row.requestId===requestId)).toHaveLength(1);
      } finally {execute.mockRestore();}
      expect(await read()).toBe(1);
    });
  },20000);

  test('T31 T32 T39 no auto-login, no SFTP, no CLI or tunnel, separate alias and database permissions',async()=>{
    expect((await query(one,'SELECT 42')).error.code).toBe('session_required');
    expect(p.sshConnected).toBe(false);
    await ready();
    const access=(await one('get_capabilities',base));
    expect(access).toMatchObject({files:[],sshCommands:'disabled'});
    const forward=jest.spyOn(p.sshClient,'forward');
    const list=await one('db_list',context);
    expect(list.databases.map(d=>d.alias)).toEqual(['Catalog','Reports']);
    expect(JSON.stringify(list)).not.toContain('mysql.test');
    expect(JSON.stringify(list)).not.toContain('synclab');
    expect((await query(one,'SELECT 1',{databaseId:disabled.databaseId})).error.code).toBe('db_disabled');
    expect((await query(one,'SELECT 1',{host:'127.0.0.1'})).error.code).toBe('invalid_request');
    expect((await query(one,'SELECT 1',{username:'someone'})).error.code).toBe('invalid_request');
    expect(forward).not.toHaveBeenCalled();
    const result=await query(one,'SELECT 42');
    expect(result).toMatchObject({ok:true,status:'completed',result:{transactionState:'none',rowCount:1}});
    expect(Number(result.result.rows[0][0])).toBe(42);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(p.sshClient.hasSftp).toBeFalsy();
    expect(p.terminals.size).toBe(0);
    expect((await query(two,'SELECT 7',{databaseId:second.databaseId})).ok).toBe(true);
    expect(askApproval).not.toHaveBeenCalled();
  },20000);

  test('T14 T29 T34 T54 same execution, owned continuations, parameter binding and no session carryover',async()=>{
    await ready();
    const send=jest.spyOn(adapter,'execute');
    const requestId=randomUUID();
    const sql='WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<116) SELECT n, ? as title FROM seq ORDER BY n';
    const arg={values:['first; second'],requestId};
    const [left,right]=await Promise.all([query(one,sql,arg),query(one,sql,{...arg,timeoutSeconds:7})]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(left).toMatchObject({ok:true,result:{rowCount:50,transactionState:'none'}});
    expect(right.operationId).toBe(left.operationId);
    expect(right.result.cursor).toBe(left.result.cursor);
    expect(left.result.rows[0][1]).toBe('first; second');
    const {operationId,result:{cursor}}=left;
    expect((await query(two,sql,arg)).error.code).toBe('not_owned');
    expect((await query(one,'SELECT 3',{requestId})).error.code).toBe('request_mismatch');
    expect((await control(two,operationId,{cursor})).error.code).toBe('not_owned');
    expect((await control(one,operationId,{cursor:randomUUID()})).error.code).toBe('cursor_expired');
    const next=await control(one,operationId,{cursor});
    expect(next.result.rowCount).toBe(50);
    expect(next.operationId).toBe(operationId);
    expect(Number(next.result.rows[0][0])).toBe(51);
    expect((await control(one,operationId,{cursor})).error.code).toBe('cursor_expired');
    const last=await control(one,operationId,{cursor:next.result.cursor});
    expect(last.result.rowCount).toBe(16);
    expect(last.result.cursor).toBeFalsy();
    expect(Number(last.result.rows.at(-1)[0])).toBe(116);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await query(one,'SET @ssa_client = 701')).ok).toBe(true);
    for(const client of [one,two])expect((await query(client,'SELECT @ssa_client')).result.rows).toEqual([[null]]);
  },20000);

  test.each(['standalone','commit','rollback','error'])(
    'T14 T34 two clients receive clean sessions and no inherited locks after %s',async phase=>{
    await ready();
    const lock=objectName('lock');
    const temp='disposable.'+objectName('private');
    const queryState='SELECT DATABASE(),@@autocommit,@ssa_test,IS_FREE_LOCK(?),IS_USED_LOCK(?),CURRENT_ROLE()';
    const assertClean=async client=>{
      const state=await query(client,queryState,{values:[lock,lock]});
      expect(state.result.transactionState).toBe('none');
      const [schema,autocommit,variable,free,holder,role]=state.result.rows[0];
      expect([schema,Number(autocommit),variable,Number(free),holder,role]).toEqual(['synclab',1,null,1,null,'NONE']);
      expect((await query(client,'SELECT * FROM '+temp)).result.mysqlCode).toBe('ER_NO_SUCH_TABLE');
    };
    const outside=phase==='standalone';
    const tx=outside?{}:{transactionId:(await transaction(one,'begin')).result.transactionId};
    const run=(sql,extra)=>query(one,sql,{...tx,...extra});
    for (const sql of ['USE disposable','SET @ssa_test=42','SET autocommit=0','CREATE TEMPORARY TABLE '+temp+' (n INT)']){
      expect((await run(sql)).ok).toBe(true);
    }
    const held=await run('SELECT GET_LOCK(?, 0)',{values:[lock]});
    expect(Number(held.result.rows[0][0])).toBe(1);
    if(!outside){
      expect(Number((await query(two,'SELECT IS_FREE_LOCK(?)',{values:[lock]})).result.rows[0][0])).toBe(0);
      if(phase==='error'){
        const rejected=await run('SELECT missing_column FROM '+temp);
        expect(rejected).toMatchObject({ok:false,result:{transactionState:'active',transactionId:tx.transactionId}});
        await one.close();
        one=await connect();
      }else expect((await transaction(one,phase,tx.transactionId)).ok).toBe(true);
    }
    // Closing a channel can reach the database after the owner has gone.
    for(let i=0;i<20;i++){
      const state=await query(two,'SELECT IS_FREE_LOCK(?)',{values:[lock]});
      if(Number(state.result.rows[0][0])===1)break;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    await Promise.all([assertClean(one),assertClean(two)]);
    expect(askApproval).not.toHaveBeenCalled();
  },30000);

  test('T34 both MCP clients start with the configured default role after a session role change',async()=>{
    db=binding('Roles','mixed');
    p.policy.databases=[db];
    await ready();
    const role=async(client,extra)=>(await query(client,'SELECT CURRENT_ROLE()',extra)).result.rows[0][0];
    const initial=await role(two);
    expect(initial).toContain('readrole');
    expect((await query(one,"SET ROLE 'writerole'")).ok).toBe(true);
    expect(await Promise.all([role(one),role(two)])).toEqual([initial,initial]);
    const {transactionId}=(await transaction(one,'begin')).result;
    expect((await query(one,"SET ROLE 'writerole'",{transactionId})).ok).toBe(true);
    expect(await role(one,{transactionId})).toContain('writerole');
    expect(await role(two)).toBe(initial);
    expect((await transaction(one,'rollback',transactionId)).ok).toBe(true);
    expect(await Promise.all([role(one),role(two)])).toEqual([initial,initial]);
  },25000);

  test('T55 a confirmed SQL change does not refresh the independent application cache',async()=>{
    await receiptTable(async (table,read)=>{
      const cache=new Map();
      const fromApplication=async()=>{
        if(!cache.has(table))cache.set(table,await read());
        return cache.get(table);
      };
      expect(await fromApplication()).toBe(0);
      const {transactionId}=(await transaction(one,'begin')).result;
      expect((await query(one,'UPDATE '+table+' SET n=n+1',{transactionId})).result.affectedRows).toBe(1);
      const done=await transaction(one,'commit',transactionId);
      expect(done.result).toMatchObject({committed:true,verified:false});
      expect(await read()).toBe(1);
      expect(await fromApplication()).toBe(0);
      cache.delete(table);
      expect(await fromApplication()).toBe(1);
    });
  },25000);

  test.each(['client','channel','revoke','switch','commit','rollback'])(
    'T34 T56 %s between statements keeps acknowledged work until a known outcome or review',async phase=>{
    await receiptTable(async (table,read)=>{
      const current=intercept({ssh:p.sshClient});
      const requestId=randomUUID();
      const lookup=journal=>journal.entries().find(row=>row.requestId===requestId);
      const normal=['commit','rollback'].includes(phase);
      let step;
      try {
        const {transactionId}=(await transaction(one,'begin')).result;
        step=await query(one,'UPDATE '+table+' SET n=n+1',{transactionId,requestId});
        expect(step.result).toMatchObject({transactionState:'active',affectedRows:1});
        expect((await query(one,'SELECT n FROM '+table,{transactionId})).ok).toBe(true);
        await p.journal.clearCompleted();
        expect(lookup(p.journal)).toMatchObject({transactionOpen:true,status:'completed',affectedRows:1});
        const folder=path.join(root,'snapshot');
        await fs.cp(path.join(bridge.store.root,'activity'),path.join(folder,'activity'),{recursive:true});
        const reboot=new Journal(folder,p.connectionId);
        await reboot.load();await reboot.clearCompleted();
        expect(lookup(reboot)).toMatchObject({operationId:step.operationId,transactionState:'active',
          verifyPreviousChanges:true,warning:'transaction_interrupted'});
        expect(JSON.stringify(reboot.entries()).includes(transactionId)).toBe(false);
        if(phase==='client')await one.close();
        if(phase==='channel')current.stream.close();
        if(phase==='revoke')await p.revoke();
        if(phase==='switch'){
          p.service.reloadWatcher=jest.fn();
          await p.switchProfile('PROD',false);
        }
        if(normal)expect((await transaction(one,phase,transactionId)).ok).toBe(true);
        await Promise.allSettled([...p.pending]);
        expect(adapter.activeTransactions(p)).toBe(0);
        expect(lookup(p.journal).transactionOpen).toBeUndefined();
        if(!normal)expect(lookup(p.journal).verifyPreviousChanges).toBe(true);
        await p.journal.clearCompleted();
        if(normal)expect(lookup(p.journal)).toBeUndefined();
        else{
          const reopened=new Journal(bridge.store.root,p.connectionId);
          await reopened.load();
          expect(lookup(reopened)).toMatchObject({operationId:step.operationId,affectedRows:1,verifyPreviousChanges:true});
          await reopened.review(step.operationId);
          await reopened.clearCompleted();
          expect(lookup(reopened)).toBeUndefined();
        }
      }finally{
        current.restore();
        if(phase==='switch'){await p.switchProfile(null,false);await ready();}
        if(phase==='revoke'){await p.grant();context={...base,sessionId:p.sessionId};}
      }
      expect(await read()).toBe(phase==='commit'?1:0);
    });
  },30000);

  test('T34 T56 cancelling COMMIT after saving intent reports an unconfirmed transaction end',async()=>{
    await receiptTable(async (table,read)=>{
      const {transactionId}=(await transaction(one,'begin')).result;
      const change=await query(one,'UPDATE '+table+' SET n=n+1',{transactionId});
      expect(change.result.affectedRows).toBe(1);
      const requestId=randomUUID();
      const save=p.journal.save.bind(p.journal);
      let release,paused=false;
      const gate=new Promise(resolve=>{release=resolve;});
      const spy=jest.spyOn(p.journal,'save').mockImplementation(async (entry,index)=>{
        await save(entry,index);
        if(entry.requestId===requestId && entry.items[0]?.state==='sending'){
          paused=true;
          await gate;
        }
      });
      let pending;
      try{
        pending=await transaction(one,'commit',transactionId,{requestId,timeoutSeconds:1});
        expect(pending.timedOut).toBe(true);
        expect(paused).toBe(true);
        expect((await control(one,pending.operationId,{},'db_cancel')).status).toBe('cancelRequested');
      }finally{release();spy.mockRestore();}
      const final=await control(one,pending.operationId);
      await Promise.allSettled([...p.pending]);
      expect(adapter.activeTransactions(p)).toBe(0);
      expect(await read()).toBe(0);
      expect(await reopened(requestId)).toMatchObject({status:'cancelled',transactionState:'unknown',verifyPreviousChanges:true});
      expect(final).toMatchObject({status:'cancelled',result:{transactionState:'unknown',rollbackConfirmed:false}});
    });
  },30000);

  test.each([
    ['COMMIT','committed',false],
    ['ROLLBACK','rolledBack',false],
    ['COMMIT AND CHAIN','committed',true],
    ['COMMIT; START TRANSACTION','unknown',true],
  ])('T36 T56 CALL separates receipts across %s, prior outcome %s',async (boundary,prior,fail)=>{
    await receiptTable(async (table,read)=>{
      const proc='disposable.'+objectName('boundary');
      const signal=fail?" SIGNAL SQLSTATE '45000';":'';
      expect((await query(two,'CREATE PROCEDURE '+proc+'() SQL SECURITY INVOKER BEGIN '+boundary+';'+signal+' END')).ok).toBe(true);
      try {
        const begin=await transaction(one,'begin');
        const {transactionId}=begin.result;
        const change=await query(one,'UPDATE '+table+' SET n=n+1',{transactionId});
        expect(change.result.affectedRows).toBe(1);
        const call=await query(one,'CALL '+proc+'()',{transactionId});
        expect(call.ok).toBe(!fail);
        let next;
        if(fail){
          expect(call.result).toMatchObject({transactionState:'active',previousTransactionState:prior});
          expect(call.result.transactionId).not.toBe(transactionId);
          const current=call.result.transactionId;
          next=await query(one,'UPDATE '+table+' SET n=n+10',{transactionId:current});
          expect(next.result.affectedRows).toBe(1);
          if(prior==='unknown')expect((await transaction(one,'commit',current)).result.committed).toBe(true);
          else await one.close();
        }else expect(call.result.transactionState).toBe(prior);
        await Promise.allSettled([...p.pending]);
        expect(adapter.activeTransactions(p)).toBe(0);
        expect(await read()).toBe(prior==='unknown'?11:prior==='committed'?1:0);
        const history=new Journal(bridge.store.root,p.connectionId);
        await history.load();
        await history.clearCompleted();
        const retained=action=>history.entries().some(row=>row.operationId===action.operationId);
        for(const entry of [begin,change,call])expect(retained(entry)).toBe(prior==='unknown');
        if(next)expect(retained(next)).toBe(prior==='committed');
      } finally {expect((await query(two,'DROP PROCEDURE IF EXISTS '+proc)).ok).toBe(true);}
    });
  },30000);

  test('T14 T34 an interactive transaction can only be used by its initiating exchange',async()=>{
    await ready();
    const first=await transaction(one,'begin');
    expect(first).toMatchObject({ok:true,result:{transactionState:'active'}});
    const {transactionId}=first.result;
    expect(transactionId).toBeTruthy();
    const assigned=await query(one,'SET @ssa_client=5',{transactionId});
    expect(assigned).toMatchObject({ok:true,result:{transactionState:'active',transactionId}});
    expect((await query(two,'SELECT @ssa_client',{transactionId})).ok).toBe(false);
    expect((await transaction(two,'commit',transactionId)).ok).toBe(false);
    expect((await query(two,'SELECT @ssa_client')).result.rows).toEqual([[null]]);
    const state=await query(one,'SELECT @ssa_client',{transactionId});
    expect(Number(state.result.rows[0][0])).toBe(5);
    const end=await transaction(one,'rollback',transactionId);
    expect(end).toMatchObject({ok:true,result:{transactionState:'rolledBack'}});
    expect((await transaction(one,'commit',transactionId)).ok).toBe(false);
    const another=await transaction(one,'begin');
    expect(another.result.transactionId).not.toBe(transactionId);
    await one.close();
    one=await connect();
    expect((await transaction(one,'commit',another.result.transactionId)).ok).toBe(false);
    expect((await control(one,another.operationId)).ok).toBe(false);
    expect((await query(one,'SELECT @ssa_client')).result.rows).toEqual([[null]]);
  },25000);

  test('T33 T34 only approvals start an operation, never page reads, waits, retries or cancellation',async()=>{
    await ready();
    db.policy='askEveryTime';
    const forward=jest.spyOn(p.sshClient,'forward');
    const pending=[];
    askApproval.mockImplementation((_project,_title,_details,signal)=>new Promise((resolve,reject)=>{
      pending.push({resolve,reject});
      signal.addEventListener('abort',()=>reject(new OperationError('cancelled','Cancelled.','cancelled')),{once:true});
    }));
    const sql='SELECT 19 AS n';
    const requestId=randomUUID();
    const received=await query(one,sql,{requestId});
    expect(received).toMatchObject({status:'awaitingApproval',terminal:false});
    expect((await query(one,sql,{requestId})).operationId).toBe(received.operationId);
    expect(forward).not.toHaveBeenCalled();
    expect(askApproval).toHaveBeenCalledTimes(1);
    expect((await control(two,received.operationId,{},'db_cancel')).error.code).toBe('not_owned');
    pending.shift().resolve();
    expect((await control(one,received.operationId)).ok).toBe(true);
    const begin=await transaction(one,'begin');
    expect(begin.status).toBe('awaitingApproval');
    pending.shift().resolve();
    const tx=await control(one,begin.operationId);
    expect(tx.result.transactionState).toBe('active');
    const txCall=await query(one,'SELECT 3',{transactionId:tx.result.transactionId});
    expect(txCall.status).toBe('awaitingApproval');
    pending.shift().reject(new OperationError('approval_rejected','Refused.','denied'));
    expect((await control(one,txCall.operationId)).status).toBe('denied');
    const stop=await query(one,'SELECT 47');
    expect(stop.status).toBe('awaitingApproval');
    const ack=await control(one,stop.operationId,{},'db_cancel');
    expect(ack.terminal).toBe(false);
    expect(await control(one,stop.operationId)).toMatchObject({ok:false,terminal:true,status:'cancelled'});
    expect(askApproval).toHaveBeenCalledTimes(4);
  },20000);

  test.each([
    ['rollback',{transactionState:'rolledBack',rolledBack:true}],
    ['commit',{transactionState:'committed',committed:true,verified:false}],
  ])('T14 T34 T41 explicit %s is acknowledged before a pending profile switch',async(action,outcome)=>{
    await ready();
    const execute=jest.spyOn(adapter,'execute');
    const requestId=randomUUID();
    const begin=await transaction(one,'begin',undefined,{requestId});
    expect(begin).toMatchObject({ok:true,status:'completed',requestId,result:{transactionState:'active'}});
    const {transactionId}=begin.result;
    expect(transactionId).toBeTruthy();
    const prior=p.sessionId;
    p.service.reloadWatcher=jest.fn();
    const change=p.switchProfile('PROD',true);
    try {
      expect(p.finishing).toBe(true);
      const repeat=await transaction(one,'begin',undefined,{requestId});
      expect(repeat).toMatchObject({ok:true,requestId,operationId:begin.operationId,result:{transactionId,transactionState:'active'}});
      expect((await transaction(two,'begin',undefined,{requestId})).error.code).toBe('switch_pending');
      expect((await transaction(one,'begin')).error.code).toBe('switch_pending');
      expect((await query(one,'SELECT 2')).error.code).toBe('switch_pending');
      expect((await query(one,'SELECT 3',{transactionId})).error.code).toBe('switch_pending');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(adapter.activeTransactions(p)).toBe(1);
      expect(p.sessionId).toBe(prior);
      const ack=await transaction(one,action,transactionId);
      expect(ack).toMatchObject({ok:true,status:'completed',terminal:true,result:outcome});
      expect(await change).toBe(true);
      expect(p.profile).toBe('PROD');
      expect(p.journal.entries().find(row=>row.operationId===ack.operationId)).toMatchObject({
        status:'completed',transactionAction:action,transactionState:outcome.transactionState,
      });
      expect(adapter.activeTransactions(p)).toBe(0);
      expect(p.sshConnected).toBe(false);
      expect((await transaction(one,'begin',undefined,{requestId})).error.code).toBe('session_revoked');
      expect((await query(two,'SELECT 4')).error.code).toBe('session_revoked');
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {p.cancelSwitch();}
  },20000);

  test('T33 T54 cursor exhaustion and service revocation cannot cause a second SQL execution',async()=>{
    await ready();
    const send=jest.spyOn(adapter,'execute');
    const sql='WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<80) SELECT n FROM seq ORDER BY n';
    const claims=Array.from({length:128},()=>reserveCursor());
    try {
      const truncated=await query(one,sql);
      expect(truncated).toMatchObject({ok:true,result:{truncated:true,reason:'cursor_limit',cursor:null}});
    } finally {claims.forEach(release=>release());}
    const result=await query(one,sql);
    const {operationId,result:{cursor}}=result;
    const retained=await query(one,'SELECT 4',{databaseId:second.databaseId});
    await p.changePolicy({...p.policy,databases:[{...db,policy:'disabled'},second,disabled]});
    expect((await control(one,operationId,{cursor})).ok).toBe(false);
    expect((await control(one,retained.operationId)).ok).toBe(true);
    await p.revoke();
    expect((await control(one,retained.operationId)).error.code).toBe('session_revoked');
    expect(send).toHaveBeenCalledTimes(3);
    expect(p.sshConnected).toBe(true);
  },20000);

  test('T29 T54 the combined 32 MiB retained result budget evicts data but keeps execution receipts',async()=>{
    await ready();
    const execute=jest.spyOn(adapter,'execute');
    const {resultBytes}=require('../../src/mcp/operations').budgets;
    expect(resultBytes).toBe(32*1024*1024);
    const controls=bridge.host.operations;
    const sql="WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<44) "+
      "SELECT n,REPEAT('x',44000) AS payload FROM seq ORDER BY n";
    const results=[];
    let peak=0;
    for(let i=0;i<20;i++){
      const requestId=randomUUID();
      const {ok,operationId,result}=await query(one,sql,{requestId});
      expect(ok).toBe(true);
      expect(result.cursor).toBeTruthy();
      expect(result.rows[0][1].length).toBe(44000);
      results.push({requestId,operationId,cursor:result.cursor});
      peak=Math.max(peak,controls.total);
      expect(controls.total).toBeLessThanOrEqual(resultBytes);
    }
    expect(peak).toBeGreaterThan(30*1024*1024);
    const first=results[0],last=results.at(-1);
    expect((await control(one,first.operationId,{cursor:first.cursor})).error.code).toBe('result_expired');
    expect((await query(one,sql,{requestId:first.requestId})).error.code).toBe('result_expired');
    const remaining=await control(one,last.operationId,{cursor:last.cursor});
    expect(Number(remaining.result.rows[0][0])).toBe(2);
    expect(execute).toHaveBeenCalledTimes(20);
    expect(controls.receipts.size).toBe(20);
    console.log(JSON.stringify({retainedSqlBytes:peak,queries:20,kept:controls.jobs.size,receipts:controls.receipts.size}));
    await p.revoke();
    expect(controls.total).toBe(0);
    expect(controls.jobs.size).toBe(0);
  },60000);
});
