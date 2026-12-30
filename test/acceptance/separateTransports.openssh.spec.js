'use strict';
const {randomUUID}=require('node:crypto');
const {scenario,quietLink,until}=require('./networkLifecycle.fixture');
const {loadLab}=require('./managedSshLab');
const {MysqlAdapter}=require('../../src/mysql/adapter');
const {databaseSecret}=require('../../src/mysql/settings');
const keys=require('../../src/core/remote-client/hostKeyStore');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;

// FTP control and an independent OpenSSH console for one Local binding.
// Break the selected TCP stream only, without modifying a running server.
suite('T12 T13 independent FTP, SSH and MySQL lifetimes',()=>{
  test.each(['ssh','ftp'])('loss of %s retires only its results and transports',async lost=>{
    const lab=loadLab(),ssh=lab.ssh(),adapter=new MysqlAdapter(),relay=await quietLink(ssh);
    const store=keys.checkHostKey;
    keys.checkHostKey=(host,port,fp)=>lab.auth.verifyHostKey(fp,host,port);
    try {
      await scenario({mode:'ftp',manual:true,separateSsh:{host:ssh.host,username:ssh.username,privateKeyPath:lab.file('client'),port:relay.port,workingDirectory:lab.cwd},
        database:adapter,watch:true},async f=>{
        const {p}=f;
        const db=lab.db('writer');
        const binding={databaseId:randomUUID(),alias:'Records',policy:'fullAccess',host:db.host,port:db.port,
          username:db.user,schema:db.database,tls:true,caPath:lab.file('ssh/ca.pem')};
        const read=p.secretStorage.get;
        const target=databaseSecret(p,binding);
        p.secretStorage.get=async name=>name===target?db.password:read(name);
        Object.assign(p.policy,{aiAccess:lost==='ssh'?'manual':'onConnect',databases:[binding],
          directoryConfirmed:true,workingDirectory:lab.cwd});
        await f.connect();
        await p.explicit('ssh');
        if(p.policy.aiAccess==='manual')await p.grant();
        const sdk=await f.sdk(),ctx=f.current();
        const exec=(name,args)=>sdk.call(name,{...ctx,requestId:randomUUID(),...args});
        expect(p.filesConnected&&p.sshConnected).toBe(true);
        await f.write('copy.txt');
        const upload=await sdk.upload('copy.txt');
        expect(upload.uploaded).toBe(1);
        const command=await exec('ssh_exec',{command:'printf READY'});
        expect(command.result?.exitCode).toBe(0);
        const transaction=await exec('db_transaction',{databaseId:binding.databaseId,action:'begin'});
        expect(transaction.result?.transactionState).toBe('active');
        const transactionId=transaction.result.transactionId;
        if(lost==='ftp')await f.server.disconnectClients();
        else await relay.close();
        await until(()=>f.metrics.lost.length>0,'single transport loss');
        expect(p.state()).toBe('granted');
        expect(p.sessionId).toBe(ctx.sessionId);
        expect(p.filesConnected).toBe(lost!=='ftp');
        expect(p.sshConnected).toBe(lost!=='ssh');
        const data=await sdk.call('uploads_wait',{...ctx,operationId:upload.operationId});
        const result=await sdk.call('ssh_wait',{...ctx,operationId:command.operationId});
        if(lost==='ftp') {
          expect(data.ok).toBe(false);
          expect(result.result.exitCode).toBe(0);
          expect(adapter.activeTransactions(p)).toBe(1);
          const query=await exec('db_query',{databaseId:binding.databaseId,sql:'SELECT 42',transactionId});
          expect(Number(query.result.rows[0][0])).toBe(42);
          const ended=await exec('db_transaction',{databaseId:binding.databaseId,action:'rollback',transactionId});
          expect(ended.result.transactionState).toBe('rolledBack');
          expect((await sdk.upload('copy.txt')).error.code).toBe('session_required');
          expect(f.box.connectionCount).toBe(1);
        } else {
          expect(data.uploaded).toBe(1);
          expect(result.ok).toBe(false);
          await until(()=>adapter.activeTransactions(p)===0,'dependent transaction closed');
          expect((await exec('ssh_exec',{command:'pwd'})).error.code).toBe('session_required');
          await f.write('next.txt','next version');
          expect((await sdk.upload('next.txt')).uploaded).toBe(1);
          expect((await f.box.read('/site/next.txt')).toString()).toBe('next version');
        }
        expect(relay.metrics.accepted).toBe(1);
        await p.disconnect();
      });
    } finally {
      keys.checkHostKey=store;
      adapter.dispose();
      if(lost!=='ssh' || !relay.metrics.closedAt)await relay.close();
    }
  },30000);
});
