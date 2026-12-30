'use strict';
const {intercept}=require('./mysqlReceipt.fixture');
const {once}=require('node:events');
const {setup,objectName}=require('./mysqlFixture');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

suite('Real MySQL transport loss and transaction owner isolation',()=>{
  let f,table;
  beforeAll(async()=>{
    f=await setup();
    table='disposable.'+objectName('loss');
    await f.query('CREATE TABLE '+table+'(id INT PRIMARY KEY,n INT) ENGINE=InnoDB');
    await f.query('INSERT INTO '+table+' VALUES (1,0)');
  });
  afterAll(async()=>{
    if(!f)return;
    try{await f.query('DROP TABLE IF EXISTS '+table);}finally{await f.dispose();}
  });
  const value=async()=>Number((await f.query('SELECT n FROM '+table+' WHERE id=1')).rows[0][0]);
  test('T35 T56 an unsent COMMIT on a lost channel still requires verification of earlier statements',async()=>{
    const initial=await value(),current=intercept(f);
    const job=f.context('first',{beforeSend:async()=>{
      const closed=once(current.stream,'close');current.stream.close();await closed;
    }});
    job.recordDatabaseOutcome=jest.fn();
    try {
      const id=(await f.transaction('begin')).transactionId;
      await f.query('UPDATE '+table+' SET n=n+1 WHERE id=1',undefined,id);
      await expect(f.transaction('commit',id,f.database,job)).rejects.toMatchObject({
        code:'db_connection_lost',status:'failed',result:{transactionState:'unknown'},
      });
      expect(job.counts.refused).toBe(1);
      expect(job.recordDatabaseOutcome).toHaveBeenLastCalledWith({transactionState:'unknown',verifyPreviousChanges:true});
      expect(f.adapter.activeTransactions(f.project)).toBe(0);
    } finally {current.restore();}
    expect(await value()).toBe(initial);
  });
  test('T35 database link lost before actual dispatch never mutates the selected row',async()=>{
    const initial=await value(),current=intercept(f);
    try {
      const job=f.context('first',{beforeSend:async()=>{
        const closed=once(current.stream,'close');current.stream.close();await closed;
      }});
      await expect(f.send({sql:'UPDATE '+table+' SET n=n+1'},f.database,job))
        .rejects.toMatchObject({code:'db_connection_lost',status:'failed'});
      expect(job.counts.refused).toBe(1);
      expect(job.counts.confirmed).toBe(0);
    }finally{current.restore();}
    expect(await value()).toBe(initial);
  });
  test('T35 COMMIT actually applied once but the acknowledgement never reached the extension',async()=>{
    const initial=await value(),current=intercept(f);
    const job=f.context('first',{beforeSend:()=>{current.drop=true;}});
    job.recordDatabaseOutcome=jest.fn();
    let id;
    try {
      id=(await f.transaction('begin')).transactionId;
      await f.query('UPDATE '+table+' SET n=n+1 WHERE id=1',undefined,id);
      await expect(f.transaction('commit',id,f.database,job)).rejects.toMatchObject({
        code:'commit_unknown',status:'unknown',result:{transactionState:'unknown'},
      });
      expect(job.counts.sent).toBe(1);
      expect(job.counts.confirmed).toBe(0);
      expect(job.counts.refused).toBe(0);
      expect(job.recordDatabaseOutcome).toHaveBeenCalledTimes(1);
      expect(job.recordDatabaseOutcome).toHaveBeenCalledWith({transactionState:'unknown',verifyPreviousChanges:true});
      expect(current.dropped).toBeGreaterThan(0);
    }finally{current.restore();}
    expect(await value()).toBe(initial+1);
    await expect(f.transaction('commit',id)).rejects.toMatchObject({code:'transaction_unavailable'});
    expect(await value()).toBe(initial+1);
  });
  test('T35 cancellation and expiry of the execution budget cannot be presented as confirmed rollbacks',async()=>{
    const id=(await f.transaction('begin')).transactionId;
    const job=f.context('first',{beforeSend:()=>setTimeout(()=>job.controller.abort(),100)});
    await expect(f.send({sql:'SELECT SLEEP(2)',transactionId:id},f.database,job))
      .rejects.toMatchObject({status:'unknown',result:{transactionState:'unknown'}});
    await expect(f.transaction('rollback',id)).rejects.toMatchObject({code:'transaction_unavailable'});
    expect(f.registered.size).toBe(0);
    f.project.policy.timeoutSeconds=1;
    try{
      await expect(f.query('SELECT SLEEP(3)')).rejects.toMatchObject({code:'db_timeout',status:'unknown'});
      expect(f.project.sshConnected).toBe(true);
    } finally {f.project.policy.timeoutSeconds=40;}
    expect((await f.query('SELECT 1')).rowCount).toBe(1);
  });
  test('T14 T34 owner exchange loss frees its resource but not a second transaction',async()=>{
    const first='discarded',second='kept';
    const a=await f.transaction('begin',undefined,f.database,f.context(first));
    const b=await f.transaction('begin',undefined,f.database,f.context(second));
    expect(f.registered.size).toBe(2);
    f.actor(first).abort();
    expect(f.registered.size).toBe(1);
    await expect(f.query('SELECT 1',undefined,a.transactionId,f.database,f.context(second)))
      .rejects.toMatchObject({code:'transaction_unavailable'});
    const active=await f.query('SELECT 1',undefined,b.transactionId,f.database,f.context(second));
    expect(active.transactionId).toBe(b.transactionId);
    await f.transaction('rollback',b.transactionId,f.database,f.context(second));
    expect(f.registered.size).toBe(0);
  });
  test('T34 cancelling an unsent queued step does not tear down the executing step',async()=>{
    const {transactionId}=await f.transaction('begin');
    const active=f.query('SELECT SLEEP(0.35)',undefined,transactionId);
    const waiting=f.context();
    const queued=f.query('SELECT 2',undefined,transactionId,f.database,waiting);
    await delay(50);waiting.controller.abort();
    await expect(queued).rejects.toMatchObject({status:'cancelled'});
    expect((await active).transactionId).toBe(transactionId);
    expect(waiting.counts.sent).toBe(0);
    await f.transaction('rollback',transactionId);
    expect(f.registered.size).toBe(0);
  });
  test('T34 bounded independent transactions and explicit disposal release every held resource',async()=>{
    const scoped=await setup();
    try{
      for(let i=0;i<8;i++)await scoped.transaction('begin');
      await expect(scoped.transaction('begin')).rejects.toMatchObject({code:'db_session_limit'});
      expect(scoped.registered.size).toBe(8);
      scoped.adapter.dispose();
      await Promise.resolve();
      expect(scoped.registered.size).toBe(0);
      expect(scoped.tracked.size).toBe(0);
      expect(scoped.project.sshConnected).toBe(true);
    }finally{await scoped.dispose();}
  },15000);
});
