'use strict';
// A synthetic source disappears between real handler preflight and dispatch.
// Server counters are scoped to one isolated fixture and contain no arguments.
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {Readable}=require('node:stream');
const {generateKeyPairSync,randomUUID}=require('node:crypto');
const {utils}=require('ssh2');
const {using,A,B,C}=require('./backupMatrix.fixture');
const {digest}=require('../../src/access/storage');
const {Journal,Trace,withTrace}=require('../../src/access/trace');
const {FTPFileSystem,SFTPFileSystem}=require('../../src/core/fs');
const localFs=require('../../src/core/localFs').default;
const upath=require('../../src/core/upath').default;
const {TransferDirection}=require('../../src/core/transferTask');
const {transfer,sync}=require('../../src/fileHandlers/transfer/transfer');
const {initBackupCatalog,prepareBackup,recordBackupChange}=require('../../src/core/backup');
const {remoteBackupsProvider}=require('../../src/modules/remoteBackups');
const restore=require('../../src/commands/commandRemoteBackupsRestore').default.handleCommand;
const ui=require('vscode');
const ftp=require('../fixtures/ftpServer');
const sftp=require('../fixtures/sftpServer');
const wire=[];
const onlyLab=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
jest.setTimeout(30000);

afterAll(async()=>{
  if(process.env.SFTP_BACKUP_MATRIX_WIRE)await fs.writeFile(process.env.SFTP_BACKUP_MATRIX_WIRE,
    JSON.stringify(wire,null,2),{flag:'wx',mode:0o600});
});

const protocols=['sftp','ftp','explicit','implicit','control'];
async function connected(mode,work) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'matrix-wire-'));
  const source=path.join(root,'item.txt'),target='/site/item.txt';
  const ssh=mode==='sftp';
  const secure=mode==='explicit'?true:mode==='ftp'||ssh?false:mode;
  const hostKey=generateKeyPairSync('ec',{namedCurve:'prime256v1',privateKeyEncoding:{type:'sec1',format:'pem'}}).privateKey;
  const pin=digest(utils.parseKey(hostKey).getPublicSSH());
  const server=ssh?await sftp({hostKey}):await ftp({secure});
  const {sandbox}=server;
  const config={protocol:ssh?'sftp':'ftp',host:'127.0.0.1',port:server.port,
    username:sandbox.credentials.username,password:sandbox.credentials.password,
    debug(){},connectTimeout:4000,remotePath:'/site',secure,conflictCheck:true,assertCurrent(){},targetId:digest(mode),
    secureOptions:{ca:await fs.readFile(require.resolve('../fixtures/ftp-test-cert.pem'))},
    backup:{enabled:false,location:'local',folder:'unavailable/backups',onDelete:true,versions:1}};
  const remote=new (ssh?SFTPFileSystem:FTPFileSystem)(upath,{clientOption:config});
  const count=verb=>sandbox.operations.filter(op=>op.operation===verb).length;
  try {
    await remote.connect(config,{requestSecret:async()=>undefined,verifyHostKey:async hex=>hex===pin});
    await remote.mkdir('/site');
    await remote.put(Readable.from([A]),target,{flags:'wx'});
    expect(count(ssh?'OPEN_WRITE':'STOR')).toBe(1);
    if(secure)expect(count('PROT')).toBe(1);
    initBackupCatalog(path.join(root,'private'));
    await work({root,source,target,remote,sandbox,config,ssh,count});
  } finally {
    remote.end();
    await server.close();
    await fs.rm(root,{recursive:true,force:true});
  }
}

test.each(protocols)('T24 L1 %s actual preflight, lost source before or after open, no upload command',mode=>
  connected(mode,async({root,source,target,remote,sandbox,config,ssh,count})=>{
    let checks=0;
    async function queue(perserveTargetMode) {
      const tasks=[];
      await transfer({
        srcFs:localFs,srcFsPath:source,targetFs:remote,targetFsPath:target,
        transferDirection:TransferDirection.LOCAL_TO_REMOTE,transferOption:{
          serviceConfig:config,backup:config.backup,remotePath:config.remotePath,localBasePath:root,
          perserveTargetMode,useTempFile:false,
          beforeFileTransfer:async ctx=>{
            const incoming=await fs.readFile(source);
            expect(incoming).toEqual(B);
            ctx.expectedLocalSha256=digest(incoming);
            ctx.expectedRemoteSha256=digest(A);
            ++checks;
          },
        },
      },task=>tasks.push(task));
      expect(tasks).toHaveLength(1);
      return tasks[0];
    }
    for(const preserve of [true,false])for(const when of ['queued','opened']) {
      await fs.writeFile(source,B);
      const before=await sandbox.read(target);
      sandbox.clearOperations();
      const task=await queue(preserve);
      const unavailable=source+'.gone';
      let hook;
      if(when==='queued')await fs.rename(source,unavailable);
      else {
        const get=localFs.get.bind(localFs);
        hook=jest.spyOn(localFs,'get').mockImplementationOnce(async input=>{
          const handle=await get(input);
          await fs.rename(source,unavailable);
          return handle;
        });
      }
      try {await expect(task.run()).rejects.toBeDefined();}
      finally {hook?.mockRestore();}
      expect(await fs.readFile(unavailable)).toEqual(B);
      await fs.unlink(unavailable);
      const after=await sandbox.read(target);
      expect(after).toEqual(A);
      expect(before).toEqual(after);
      const attempts={STOR:count('STOR'),OPEN_WRITE:count('OPEN_WRITE'),DELE:count('DELE'),REMOVE:count('REMOVE')};
      expect(Object.values(attempts).every(n=>n===0)).toBe(true);
      wire.push({mode,preserve,when,before:digest(before),after:digest(after),attempts,
        serverEvents:sandbox.operations.map(row=>row.operation)});
    }
    expect(checks).toBe(4);

    // Loss of an ordinary copy remains a warning for Local publication.
    await fs.writeFile(source,B);
    await fs.writeFile(path.join(root,'unavailable'),'occupied');
    config.backup.enabled=true;
    sandbox.clearOperations();
    const direct=await queue(true);
    await direct.run();
    expect(direct.getWarnings()).toMatchObject([{failureId:'backup.overwrite-failed'}]);
    expect(count(ssh?'OPEN_WRITE':'STOR')).toBe(1);
    expect(count(ssh?'REMOVE':'DELE')).toBe(0);
    expect(await sandbox.read(target)).toEqual(B);
  }));

test.each(protocols.flatMap(mode=>[[mode,'deleted'],[mode,'existing']]))
  ('T24 I3 %s %s target changes while recording restore intent',(mode,kind)=>
  connected(mode,async({root,target,remote,sandbox,config,ssh,count})=>{
    config.backup.enabled=true;
    config.backup.folder='copies';
    config.backup.versions=2;
    const saved=await prepareBackup({config,remoteFs:remote,localBasePath:root},target,
      {deleting:true,expectedSha256:digest(A)});
    if(kind==='deleted')await remote.unlink(target);
    else await remote.put(Readable.from([B]),target,{flags:'w'});
    await saved.finish('confirmed');
    if(kind==='deleted')await recordBackupChange(config,target);
    const connectionId=randomUUID();
    const journal=new Journal(root,connectionId);
    const trace=new Trace(journal,{connectionId,targetId:config.targetId,profile:'DEV',environment:'DEV'},
      'User','restore',()=>{});
    const persist=journal.save.bind(journal);
    let injected=false;
    journal.save=async entry=>{
      await persist(entry);
      if(!injected && entry.items.some(item=>item.state==='sending')) {
        await remote.put(Readable.from([C]),target,{flags:kind==='deleted'?'wx':'w'});
        injected=true;
        sandbox.clearOperations();
      }
    };
    ui.prompts=[];
    ui.service={id:1,baseDir:root,getConfig:()=>config,getConnectionLabel:()=>'Synthetic DEV',
      getRemoteFileSystem:async()=>remote,access:{generation:1,run:(_cfg,_action,_file,fn)=>withTrace(trace,fn)}};
    remoteBackupsProvider.setSelectedFile(1,target);
    const [item]=await remoteBackupsProvider.getChildren();
    expect(item.id).toBe(saved.id);
    const outcome=await restore(item).then(()=>'completed',()=>'blocked');
    expect(injected).toBe(true);
    const actual=await sandbox.read(target);
    wire.push({mode,case:'changedDuringJournal',kind,outcome,expected:digest(C),actual:digest(actual),
      STOR:count('STOR'),OPEN_WRITE:count('OPEN_WRITE'),serverEvents:sandbox.operations.map(row=>row.operation)});
    expect(digest(actual)).toBe(digest(C));
    expect(outcome).toBe('blocked');
    expect(trace.entry.items[0].state).toBe('refused');
    if(!ssh)expect(count('STOR')).toBe(0);
  }));

onlyLab('T24 Local exceptions on OpenSSH',()=>{
  test('L2 direct versus refused atomic rename, no target unlink, no retry',()=>
    using({mode:'Local',stage:true},async f=>{
      const file='publish.txt';
      await f.put(file,A,{useTempFile:false});
      const server=await f.current();
      const direct=jest.spyOn(server,'openExisting');
      const staged=jest.spyOn(server,'renameAtomic');
      await f.put(file,B,{useTempFile:false});
      expect(direct).toHaveBeenCalledTimes(1);
      expect(await f.bytes(file)).toEqual(B);
      await f.fx.sftp.chmod(f.site,0o500);
      try {await expect(f.put(file,C,{useTempFile:true})).rejects.toBeDefined();}
      finally {await f.fx.sftp.chmod(f.site,0o750);}
      expect(staged).toHaveBeenCalledTimes(1);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(f.unlinkCount(file)).toBe(0);
      expect(await f.bytes(file)).toEqual(B);
      expect(await f.fx.sftp.list(f.privateStage)).toEqual([]);
    }));
  test('L3 sync deletion honors protected descendants but promises no automatic backup',()=>
    using({mode:'Local',stage:false},async f=>{
      const dir='sync',sub=dir+'/sub',protectedFile=sub+'/.env',ordinary=sub+'/item.txt';
      await fs.mkdir(f.local(dir));
      for(const folder of [dir,sub])await f.fx.sftp.mkdir(f.absolute(folder));
      const publish=name=>f.fx.sftp.put(Readable.from([A]),f.absolute(name),{flags:'wx'});
      const run=()=>f.run(dir,async()=>sync({
        srcFs:localFs,srcFsPath:f.local(dir),targetFs:await f.current(),targetFsPath:f.absolute(dir),
        transferDirection:TransferDirection.LOCAL_TO_REMOTE,transferOption:{
          serviceConfig:f.p.config,localBasePath:f.fx.source,perserveTargetMode:true,delete:true,
        },
      },()=>{}));
      await publish(protectedFile);
      await expect(run()).rejects.toMatchObject({code:'protected_path'});
      expect(f.unlinkCount(protectedFile)).toBe(0);
      expect(await f.bytes(protectedFile)).toEqual(A);
      await f.fx.sftp.unlink(f.absolute(protectedFile));
      await publish(ordinary);
      await run();
      expect(f.unlinkCount(ordinary)).toBe(1);
      await expect(f.bytes(ordinary)).rejects.toMatchObject({code:2});
      expect(await f.versionsFor(ordinary)).toHaveLength(0);
    }));
});
