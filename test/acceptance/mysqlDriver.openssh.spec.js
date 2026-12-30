'use strict';
const {randomBytes}=require('node:crypto');
const {RedactionScope}=require('../../src/security/redaction');
const {OperationError}=require('../../src/mcp/operationContext');
const {setup,objectName}=require('./mysqlFixture');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
suite('Embedded MySQL via SSH direct-tcpip',()=>{
  let f;
  beforeAll(async()=>{f=await setup();});
  afterAll(async()=>{await f?.dispose();});
  test('T32 confirmed TLS login and fresh SQL session',async()=>{
    await f.adapter.test(f.project,f.database);
    const row=await f.query('SELECT VERSION(), DATABASE(), @@session.time_zone, @@session.innodb_lock_wait_timeout');
    expect(row.transactionState).toBe('none');
    expect(row.rows[0][0]).toMatch(/^8\./);
    expect(row.rows[0].slice(1)).toEqual(['synclab','+00:00','15']);
    expect((await f.query("SHOW SESSION STATUS LIKE 'Ssl_version'")).rows[0][1]).toMatch(/^TLSv1\.[23]$/);
    expect(f.registered.size).toBe(0);
  });
  test('T34 explicit BEGIN, separate queries and ROLLBACK pin one physical session',async()=>{
    const opened=await f.transaction('begin');
    expect(opened.transactionState).toBe('active');
    expect(opened.transactionId).toBeDefined();
    const id=opened.transactionId;
    const first=await f.query('SELECT CONNECTION_ID(),?', ['test'],id);
    const second=await f.query('SELECT CONNECTION_ID()',undefined,id);
    expect(first.rows[0][1]).toBe('test');
    expect(first.rows[0][0]).toEqual(second.rows[0][0]);
    expect(second.transactionId).toBe(id);
    expect((await f.transaction('rollback',id)).transactionState).toBe('rolledBack');
    expect(f.registered.size).toBe(0);
  });

  test('T31 wrong identity, wrong credentials and unsupported transports do not fall back',async()=>{
    const cases=[
      [{host:'wrong.test'},'db_tls_failed'],[{caPath:undefined},'db_tls_failed'],
      [{tls:false},'db_tls_required'],[{host:'127.0.0.1'},'db_tls_name_required'],
      [{host:'/tmp/synthetic.sock'},'db_transport_unavailable'],
      [{username:'unregistered-account'},'db_authentication_failed'],
      [{caPath: f.lab.file('unavailable-ca')},'db_ca_unavailable'],
    ];
    for(const [patch,code] of cases){
      const db=f.add('tester','fullAccess',patch),job=f.context();
      await expect(f.send({sql:'SELECT 1'},db,job)).rejects.toMatchObject({code});
      expect(job.counts.sent).toBe(0);
      expect(f.registered.size).toBe(0);
    }
    const blocked=await setup('noForward');
    try {
      await expect(blocked.query('SELECT 1')).rejects.toMatchObject({code:'db_transport_unavailable'});
      expect(blocked.project.sshConnected).toBe(true);
    } finally {await blocked.dispose();}
  },25000);

  test('T32 no-CLI server, no personal terminal, no automatic SSH sign-in for human test',async()=>{
    const other=await setup('noCli');
    const opening=jest.spyOn(other.project,'openSsh');
    try{
      await other.adapter.test(other.project,other.add('reader','disabled'));
      expect(opening).not.toHaveBeenCalled();
      expect((await other.query('SELECT VERSION()')).rows[0][0]).toMatch(/^8\./);
      other.ssh.end();
      await expect(other.adapter.test(other.project,other.database)).rejects.toMatchObject({code:'session_required'});
      expect(opening).toHaveBeenCalledTimes(1);
    }finally{opening.mockRestore();await other.dispose();}
  });

  test('T33 direct read grant, schema and view discovery, actual server denial and untrusted roles',async()=>{
    const reader=f.add('reader','readOnly');
    await f.adapter.test(f.project,reader);
    expect((await f.query('SHOW TABLES',undefined,undefined,reader)).rowCount).toBeGreaterThan(0);
    expect((await f.query('SELECT id FROM cell_names LIMIT 1',undefined,undefined,reader)).rowCount).toBe(1);
    const begin=await f.transaction('begin',undefined,reader);
    const selected=await f.query('SELECT @@session.transaction_read_only',undefined,begin.transactionId,reader);
    expect(selected.transactionState).toBe('active');
    expect(Number(selected.rows[0][0])).toBe(1);
    await f.transaction('rollback',begin.transactionId,reader);
    const statement='UPDATE cells SET score=score WHERE id=0';
    await expect(f.query(statement,undefined,undefined,reader)).rejects.toMatchObject({code:'read_only',status:'denied'});
    await expect(f.query(statement,undefined,undefined,f.add('reader','fullAccess')))
      .rejects.toMatchObject({result:{mysqlCode:'ER_TABLEACCESS_DENIED_ERROR'}});
    for(const user of ['writer','mixed','callable']){
      const db=f.add(user,'readOnly'),job=f.context();
      await expect(f.send({sql:'SELECT 1'},db,job)).rejects.toMatchObject({code:'read_only_unverified',status:'denied'});
      expect(job.counts.sent).toBe(0);
    }
    expect(f.registered.size).toBe(0);
  },15000);

  test('T33 load data local and multi-statement invocation are rejected, no second execution',async()=>{
    const name='disposable.'+objectName('infile');
    await f.query('CREATE TABLE '+name+'(data TEXT) ENGINE=InnoDB');
    try{
      expect(Number((await f.query('SELECT @@global.local_infile')).rows[0][0])).toBe(1);
      const fs=require('node:fs'),path=require('node:path');
      const dir=await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(),'infile-test-'));
      const local=path.join(dir,'sample.txt');
      await fs.promises.writeFile(local,'fixture\n');
      const spies=[jest.spyOn(fs,'createReadStream'),jest.spyOn(fs,'open'),jest.spyOn(fs,'openSync'),
        jest.spyOn(fs.promises,'open'),jest.spyOn(fs.promises,'readFile')];
      try {
        await expect(f.query("LOAD DATA LOCAL INFILE '"+local.replace(/\\/g,'/').replace(/'/g,"''")+"' INTO TABLE "+name))
          .rejects.toMatchObject({code:'local_infile_disabled'});
        for(const spy of spies)expect(spy.mock.calls.some(([file])=>typeof file==='string' && path.resolve(file)===local)).toBe(false);
      } finally {
        for(const spy of spies)spy.mockRestore();
        await fs.promises.unlink(local);
        await fs.promises.rmdir(dir);
      }
      await expect(f.query('SELECT 1; INSERT INTO '+name+" VALUES ('second')")).rejects.toMatchObject({code:'db_syntax'});
      expect((await f.query('SELECT * FROM '+name)).rowCount).toBe(0);
      expect((await f.query("SELECT 'a;b'")).rows[0][0]).toBe('a;b');
      const unsupported=f.context();
      await expect(f.send({sql:'SELECT ? + ?',values:[1]},f.database,unsupported))
        .rejects.toMatchObject({code:'db_parameters_unsupported'});
      expect(unsupported.counts.sent).toBe(0);
      await expect(f.query('SELECT * FROM ?', ['cells'])).rejects.toMatchObject({code:'db_parameters_unsupported'});
      await expect(f.query('SELECT ?', [Number.MAX_SAFE_INTEGER+1])).rejects.toMatchObject({code:'unsafe_integer'});
    }finally {await f.query('DROP TABLE IF EXISTS '+name);}
  },15000);

  test('T33 T34 Disabled and rejected owner decisions cause zero SSH forwards; agreement includes exact values',async()=>{
    const denied=f.add('tester','disabled'),ask=f.add('tester','askEveryTime');
    const forward=jest.spyOn(f.ssh,'forward');
    try {
      await expect(f.query('SELECT 1',undefined,undefined,denied)).rejects.toMatchObject({code:'db_disabled'});
      const rejected=f.context('first',{approve:async()=>{throw new OperationError('approval_rejected','Refused','denied');}});
      await expect(f.transaction('begin',undefined,ask,rejected)).rejects.toMatchObject({code:'approval_rejected'});
      expect(forward).not.toHaveBeenCalled();
      const confirmations=[];
      const review=()=>f.context('first',{approve:async(_title,details)=>confirmations.push(details)});
      const {transactionId}=await f.transaction('begin',undefined,ask,review());
      const text="Привет'; ? --";
      const answer=await f.send({transactionId,sql:'SELECT ? AS named',values:[text],reason:'untrusted comment'},ask,review());
      expect(answer[0].rows[0][0]).toBe(text);
      expect(confirmations).toHaveLength(2);
      expect(confirmations[1]).toContain(JSON.stringify(text));
      expect(confirmations[1]).toContain('Agent comment (untrusted)');
      await expect(f.transaction('commit',transactionId,ask,rejected)).rejects.toMatchObject({
        status:'denied',result:{transactionState:'unknown',rollbackConfirmed:false},
      });
      await expect(f.transaction('rollback',transactionId,ask)).rejects.toMatchObject({code:'transaction_unavailable'});
      expect(forward).toHaveBeenCalledTimes(1);
    } finally {forward.mockRestore();}
  });

  test('T54 exact types, duplicate columns, typed redaction, binary omissions and stored procedure sets',async()=>{
    const sql="SELECT CAST('18446744073709551615' AS UNSIGNED) AS x, CAST(? AS DECIMAL(32,9)) AS x, "+
      "NULL AS n, CAST('2025-03-04 10:11:12.123456' AS DATETIME(6)) AS d, "+
      "CAST('-23:01:59.123456' AS TIME(6)) AS t, CAST(X'00FF' AS BINARY) AS b, '' AS empty_text";
    const row=await f.query(sql,['123456789012345.123456789']);
    expect(row.columns.slice(0,2)).toMatchObject([{name:'x',type:'BIGINT'},{name:'x',type:'DECIMAL'}]);
    expect(row.rows[0]).toEqual(['18446744073709551615','123456789012345.123456789',null,
      '2025-03-04 10:11:12.123456','-23:01:59.123456',{binary:true,byteLength:2,hex:'00ff'},'']);
    const scope=new RedactionScope();
    const secret=randomBytes(24).toString('hex');
    scope.register(secret);
    try{
      const data=await f.query('SELECT CONCAT(?,?),NULL',[secret.slice(0,20),secret.slice(20)]);
      expect(JSON.stringify(data).includes(secret)).toBe(false);
      expect(data.rows[0]).toEqual([{redacted:true},null]);
    }finally{scope.dispose();}
    const big=await f.query("SELECT REPEAT('t',90000),REPEAT(CAST('x' AS BINARY),120000),1");
    expect(big.truncated).toBe(true);
    expect(big.rows[0]).toMatchObject([{omitted:true,reason:'field_limit'},{omitted:true,binary:true},'1']);
    const sets=await f.send({sql:'CALL pages()'});
    expect(sets).toHaveLength(3);
    expect(sets.map(p=>p.resultSet)).toEqual([0,1,2]);
    expect(sets.map(p=>p.rowCount)).toEqual([1,1,0]);
    expect(sets[1].columns.map(c=>c.name)).toEqual(['second_num','third_num']);
    expect(sets[2]).toHaveProperty('affectedRows');
  },12000);

  test('T33 T54 result pages and oversized packet rejection bound memory before delivery',async()=>{
    const seq='WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<';
    const normal=await f.send({sql:seq+'151) SELECT n FROM seq'});
    expect(normal.map(item=>item.rowCount)).toEqual([50,50,50,1]);
    expect(normal.flatMap(item=>item.rows).map(row=>row[0])).toEqual(Array.from({length:151},(_,i)=>String(i+1)));
    const job=f.context();
    const capped=await f.send({sql:seq+"1000) SELECT n, REPEAT('x',8192) FROM seq"},f.database,job);
    expect(job.counts.sent).toBe(1);
    expect(job.counts.confirmed).toBe(1);
    expect(capped.length).toBeLessThanOrEqual(256);
    expect(capped.every(item=>item.truncated&&Buffer.byteLength(JSON.stringify(item))<60*1024)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThanOrEqual(2*1024*1024);
    await expect(f.query("SELECT REPEAT(CAST('x' AS BINARY),33554432)"))
      .rejects.toMatchObject({code:'db_packet_limit',status:'unknown',result:{truncated:true}});
    expect(f.registered.size).toBe(0);
    expect((await f.query('SELECT 1')).rowCount).toBe(1);
  },15000);
});
