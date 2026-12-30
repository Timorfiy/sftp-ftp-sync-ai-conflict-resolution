'use strict';
const {randomInt}=require('node:crypto');
const {performance}=require('node:perf_hooks');
const {setup,objectName}=require('./mysqlFixture');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

suite('Interactive transactions on MySQL 8 through one OpenSSH connection',()=>{
  let f,table;
  beforeAll(async()=>{
    f=await setup();
    table='disposable.'+objectName('tx');
    await f.query('CREATE TABLE '+table+'(id INT PRIMARY KEY,n INT) ENGINE=InnoDB');
  });
  beforeEach(async()=>{
    await f.query('DELETE FROM '+table);
    await f.query('INSERT INTO '+table+' VALUES (1,1),(2,2),(3,3)');
  });
  afterAll(async()=>{
    if(!f)return;
    try{await f.query('DROP TABLE IF EXISTS '+table);}finally{await f.dispose();}
  });
  const sum=async tx=>Number((await f.query('SELECT SUM(n) FROM '+table,undefined,tx)).rows[0][0]);
  const start=async (owner='first',db=f.database)=>(await f.transaction('begin',undefined,db,f.context(owner))).transactionId;

  test('T34 bound multirow changes remain private until COMMIT, verification is a separate action',async()=>{
    const tx=await start();
    const update=await f.query('UPDATE '+table+' SET n=n+? WHERE id IN (?,?)',[9,1,2],tx);
    expect(update).toMatchObject({affectedRows:2,changedRows:2,transactionId:tx,transactionState:'active'});
    expect(await sum(tx)).toBe(24);
    expect(await sum()).toBe(6);
    const commit=await f.transaction('commit',tx);
    expect(commit).toMatchObject({transactionState:'committed',committed:true,verified:false});
    await expect(f.query('SELECT nonexistent FROM '+table)).rejects.toMatchObject({status:'failed'});
    expect(commit.committed).toBe(true);
    await expect(f.transaction('commit',tx)).rejects.toMatchObject({code:'transaction_unavailable'});
    expect(await sum()).toBe(24);
    const undo=await start();
    await f.query('UPDATE '+table+' SET n=0',undefined,undo);
    await f.transaction('rollback',undo);
    expect(await sum()).toBe(24);
  },15000);

  test('T14 T34 an ID cannot cross exchange, identity, generation or service, even during a queued task',async()=>{
    const tx=await start();
    const events=[];
    const first=f.context('first',{beforeSend:()=>events.push('first-send'),confirmed:()=>events.push('first-reply')});
    const second=f.context('first',{beforeSend:()=>events.push('second-send'),confirmed:()=>events.push('second-reply')});
    const one=f.query('SELECT SLEEP(0.35)',undefined,tx,f.database,first);
    const two=f.query('SELECT 2',undefined,tx,f.database,second);
    await expect(f.query('SELECT 3',undefined,tx,f.database,f.context('second'))).rejects.toMatchObject({code:'not_owned'});
    await expect(f.query('SELECT 4',undefined,tx,f.add())).rejects.toMatchObject({code:'not_owned'});
    await Promise.all([one,two]);
    expect(events).toEqual(['first-send','first-reply','second-send','second-reply']);
    f.project.generation++;
    await expect(f.query('SELECT 5',undefined,tx)).rejects.toMatchObject({code:'not_owned'});
    f.project.generation--;
    await f.transaction('rollback',tx);
    expect(f.registered.size).toBe(0);
  });

  test('T34 standalone and transaction session changes never contaminate the next client',async()=>{
    const temp=objectName('temporary');
    await f.query('SET @ssa_value=77');
    expect((await f.query('SELECT @ssa_value')).rows[0][0]).toBeNull();
    const tx=await start();
    await f.query('USE disposable',undefined,tx);
    await f.query('SET @ssa_value=123',undefined,tx);
    await f.query('SET autocommit=0',undefined,tx);
    await f.query('CREATE TEMPORARY TABLE '+temp+'(n INT)',undefined,tx);
    await f.query('INSERT INTO '+temp+' VALUES (1)',undefined,tx);
    const session=await f.query('SELECT DATABASE(),@@autocommit,@ssa_value',undefined,tx);
    expect(session.rows[0][0]).toBe('disposable');
    expect(session.rows[0].slice(1).map(Number)).toEqual([0,123]);
    await expect(f.query('SELECT wrong_field FROM '+temp,undefined,tx))
      .rejects.toMatchObject({result:{transactionState:'active',transactionId:tx}});
    await f.transaction('rollback',tx);
    for(const owner of ['first','second']){
      const isolated=await f.query('SELECT DATABASE(),@@autocommit,@ssa_value',undefined,undefined,f.database,f.context(owner));
      expect(isolated.rows[0][0]).toBe('synclab');
      expect(Number(isolated.rows[0][1])).toBe(1);
      expect(isolated.rows[0][2]).toBeNull();
      await expect(f.query('SELECT * FROM disposable.'+temp,undefined,undefined,f.database,f.context(owner)))
        .rejects.toMatchObject({result:{mysqlCode:'ER_NO_SUCH_TABLE'}});
    }
    const mixed=f.add('mixed');
    const before=(await f.query('SELECT CURRENT_ROLE()',undefined,undefined,mixed)).rows[0][0];
    const roleTx=await start('first',mixed);
    await f.query("SET ROLE 'writerole'",undefined,roleTx,mixed);
    const active=(await f.query('SELECT CURRENT_ROLE()',undefined,roleTx,mixed)).rows[0][0];
    expect(before).not.toBe(active);
    await f.transaction('rollback',roleTx,mixed);
    expect((await f.query('SELECT CURRENT_ROLE()',undefined,undefined,mixed,f.context('second'))).rows[0][0]).toBe(before);
  },20000);

  test('T36 SQL transaction controls change the ID only at a new boundary',async()=>{
    const first=(await f.query('START TRANSACTION')).transactionId;
    await f.query('SAVEPOINT held',undefined,first);
    await f.query('UPDATE '+table+' SET n=100',undefined,first);
    const savepoint=await f.query('ROLLBACK TO SAVEPOINT held',undefined,first);
    expect(savepoint.transactionId).toBe(first);
    expect(await sum(first)).toBe(6);
    await f.query('UPDATE '+table+' SET n=n+1',undefined,first);
    const chained=await f.query('COMMIT AND CHAIN',undefined,first);
    expect(chained).toMatchObject({transactionState:'active',transactionChange:'chained',previousTransactionState:'committed'});
    expect(chained.transactionId).not.toBe(first);
    await expect(f.query('SELECT 1',undefined,first)).rejects.toMatchObject({code:'transaction_unavailable'});
    expect(await sum()).toBe(9);
    const rolled=await f.query('ROLLBACK AND CHAIN',undefined,chained.transactionId);
    expect(rolled.previousTransactionState).toBe('rolledBack');
    expect(rolled.transactionId).not.toBe(chained.transactionId);
    const restarted=await f.query('/* owner instruction */ BEGIN',undefined,rolled.transactionId);
    expect(restarted.transactionId).not.toBe(rolled.transactionId);
    expect((await f.query('ROLLBACK',undefined,restarted.transactionId)).transactionState).toBe('rolledBack');
  },15000);

  test('T35 T36 disconnect after COMMIT AND CHAIN loses only the new transaction',async()=>{
    const tx=await start();
    await f.query('UPDATE '+table+' SET n=n+1',undefined,tx);
    expect(f.registered.size).toBe(1);
    const [disconnect]=f.registered;
    const job=f.context('first',{confirmed:disconnect});
    job.recordDatabaseOutcome=jest.fn();
    await expect(f.query('COMMIT AND CHAIN',undefined,tx,f.database,job)).rejects.toMatchObject({
      code:'db_connection_lost',result:{transactionState:'unknown',previousTransactionState:'committed',
        transactionChange:'chained',verifyPreviousChanges:true},
    });
    expect(job.counts.confirmed).toBe(1);
    expect(job.recordDatabaseOutcome.mock.calls[0][0]).toMatchObject({
      transactionState:'active',transactionChange:'chained',previousTransactionState:'committed',
    });
    expect(f.registered.size).toBe(0);
    expect(await sum()).toBe(9);
    await expect(f.transaction('commit',tx)).rejects.toMatchObject({code:'transaction_unavailable'});
  },15000);

  test('T36 successful and failed DDL can commit prior work without any automatic replay',async()=>{
    const extra='disposable.'+objectName('ddl');
    try{
      const tx=await start();
      await f.query('UPDATE '+table+' SET n=n+1',undefined,tx);
      const ddl=await f.query('CREATE TABLE '+extra+' (n INT)',undefined,tx);
      expect(ddl).toMatchObject({transactionState:'committed',transactionChange:'implicitCommit',committed:true});
      await expect(f.query('SELECT 1',undefined,tx)).rejects.toMatchObject({code:'transaction_unavailable'});
      expect(await sum()).toBe(9);
      const next=await start();
      await f.query('UPDATE '+table+' SET n=n+1',undefined,next);
      await expect(f.query('CREATE TABLE '+extra+' (n INT)',undefined,next)).rejects.toMatchObject({
        result:{mysqlCode:'ER_TABLE_EXISTS_ERROR',transactionState:'unknown',verifyPreviousChanges:true},
      });
      expect(await sum()).toBe(12);
      await expect(f.transaction('rollback',next)).rejects.toMatchObject({code:'transaction_unavailable'});
    }finally{await f.query('DROP TABLE IF EXISTS '+extra);}
  },15000);

  test('T36 a routine can change a boundary without clearing the active transaction flag',async()=>{
    const proc='disposable.'+objectName('chain');
    try {
      await f.query('CREATE PROCEDURE '+proc+'(IN number INT) SQL SECURITY INVOKER BEGIN COMMIT AND CHAIN; SELECT number; END');
      const id=await start();
      const unchanged=await f.send({transactionId:id,sql:'CALL pages()'});
      expect(unchanged.every(page=>page.transactionId===id)).toBe(true);
      const chained=await f.send({transactionId:id,sql:'CALL '+proc+'(?)',values:[23]});
      expect(chained[0].rows[0][0]).toBe(23);
      expect(chained[0].transactionId).not.toBe(id);
      expect(chained[0].previousTransactionState).toBe('committed');
      await expect(f.transaction('commit',id)).rejects.toMatchObject({code:'transaction_unavailable'});
      await f.transaction('rollback',chained[0].transactionId);
    } finally {await f.query('DROP PROCEDURE IF EXISTS '+proc);}
  },15000);

  test('T35 deadlock victim loses its ID, survivor remains pinned',async()=>{
    const left=await start(),right=await start();
    const change=(tx,id)=>f.query('UPDATE '+table+' SET n=n+1 WHERE id=?',[id],tx);
    await change(left,1);await change(right,2);
    const blocked=change(left,2).catch(e=>e);
    await delay(100);
    const outcomes=await Promise.all([blocked,change(right,1).catch(e=>e)]);
    const victim=outcomes.find(item=>item.code==='db_deadlock');
    const survivor=outcomes.find(item=>item.transactionState==='active');
    expect(victim?.result).toMatchObject({transactionState:'rolledBack',rolledBack:true});
    const lost=survivor.transactionId===left?right:left;
    await expect(f.transaction('commit',lost)).rejects.toMatchObject({code:'transaction_unavailable'});
    await f.transaction('rollback',survivor.transactionId);
    expect(await sum()).toBe(6);
  },30000);

  test('T35 a 15-second InnoDB lock wait expires, current transaction state is refreshed',async()=>{
    const left=await start(),right=await start();
    const change=tx=>f.query('UPDATE '+table+' SET n=n+1 WHERE id=1',undefined,tx);
    await change(left);
    const timer=performance.now();
    try{
      await expect(change(right)).rejects.toMatchObject({
        code:'db_lock_timeout',result:{transactionState:'active',transactionId:right},
      });
      const ms=performance.now()-timer;
      expect(ms).toBeGreaterThan(14000);expect(ms).toBeLessThan(24500);
      console.log(JSON.stringify({lockWaitMs:Math.round(ms)}));
    }finally{await f.transaction('rollback',left);}
    expect((await change(right)).affectedRows).toBe(1);
    await f.transaction('rollback',right);
    expect(await sum()).toBe(6);
  },35000);

  test('T54 highest unsigned insert IDs are exact in the OK packet and the stored row',async()=>{
    const extra='disposable.'+objectName('bigint');
    const id='18446744073709551600';
    try{
      await f.query('CREATE TABLE '+extra+'(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,n INT) ENGINE=InnoDB AUTO_INCREMENT='+id);
      const insert=await f.query('INSERT INTO '+extra+'(n) VALUES (?)',[10]);
      expect(insert.insertId).toBe(id);
      expect((await f.query('SELECT id FROM '+extra)).rows[0][0]).toBe(id);
    }finally{await f.query('DROP TABLE IF EXISTS '+extra);}
  });

  test('T55 a real trigger and view affect only a private uncommitted lab row, restricted metadata is incomplete',async()=>{
    // Only the preinstalled fixture has trigger-creation permission. Keep the
    // test row and every trigger side effect inside one transaction.
    const tx=await start();
    const id=-randomInt(10000000,2000000000),label=objectName('row');
    try{
      await f.query('INSERT INTO cells(id,score,label) VALUES (?,?,?)',[id,0,label],tx);
      const write=await f.query('UPDATE cells SET score=score+1 WHERE id=?',[id],tx);
      expect(write.affectedRows).toBe(1);
      expect(write.verified).not.toBe(true);
      expect((await f.query('SELECT id FROM audit_log WHERE id=?',[id],tx)).rowCount).toBe(1);
      expect((await f.query('SELECT label FROM cell_names WHERE id=?',[id],tx)).rows[0][0]).toBe(label);
      const reader=f.add('reader','readOnly');
      const hidden=await f.query('SELECT TRIGGER_NAME FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()',undefined,undefined,reader);
      expect(hidden.rowCount).toBe(0);
    }finally{await f.transaction('rollback',tx);}
    expect((await f.query('SELECT id FROM cells WHERE id=?',[id])).rowCount).toBe(0);
    expect((await f.query('SELECT id FROM audit_log WHERE id=?',[id])).rowCount).toBe(0);
  },10000);
});
