'use strict';
const {performance}=require('node:perf_hooks');
const {setup,objectName}=require('./mysqlFixture');
const run=process.env.SFTP_SYNC_TEST_LAB && process.env.SFTP_SYNC_MYSQL_IDLE==='1'?test:test.skip;
run('T34 real ten-minute transaction expiry releases the DB session and retains project access',async()=>{
  const f=await setup();
  const table='disposable.'+objectName('idle');
  try {
    await f.query('CREATE TABLE '+table+'(id INT PRIMARY KEY) ENGINE=InnoDB');
    const {transactionId}=await f.transaction('begin');
    await f.query('INSERT INTO '+table+' VALUES (1)',undefined,transactionId);
    expect(f.registered.size).toBe(1);
    expect(f.tracked.size).toBe(1);
    const started=performance.now();
    const release=[...f.tracked][0];
    await release;
    const elapsed=performance.now()-started;
    expect(elapsed).toBeGreaterThanOrEqual(599950);
    expect(elapsed).toBeLessThan(615000);
    expect(f.registered.size).toBe(0);
    expect(f.tracked.size).toBe(0);
    await expect(f.query('SELECT 1',undefined,transactionId)).rejects.toMatchObject({code:'transaction_unavailable'});
    expect((await f.query('SELECT id FROM '+table)).rowCount).toBe(0);
    expect((await f.query('INSERT INTO '+table+' VALUES (1)')).affectedRows).toBe(1);
    expect(f.project.sshConnected).toBe(true);
    console.log(JSON.stringify({idleElapsedMs:Math.round(elapsed),transactionClosed:true,sshRetained:true}));
  } finally {try {await f.query('DROP TABLE IF EXISTS '+table);} finally {await f.dispose();}}
},650000);
