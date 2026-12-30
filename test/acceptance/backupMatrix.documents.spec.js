'use strict';
// A virtual editor with real drafts, project lifetime, journal, OpenSSH and
// server bytes. The local fixture connection is independent of the app session.
const {setTimeout:delay}=require('node:timers/promises');
const fs=require('node:fs/promises');
jest.mock('vscode',()=>{
  const base=require('../fixtures/liveConflict').editor();
  const ui=require('./remoteDocuments.editor')();
  ui.workspace.getConfiguration=base.workspace.getConfiguration;
  ui.window.createOutputChannel=base.window.createOutputChannel;
  return ui;
});
jest.mock('../../src/core/remote-client/hostKeyStore',()=>({
  checkHostKey:async(host,port,fp)=>require('./managedSshLab').loadLab().auth.verifyHostKey(fp,host,port),
}));
jest.mock('../../src/modules/serviceManager',()=>({getAllFileService:()=>[]}));
jest.mock('../../src/logger',()=>({__esModule:true,default:{info(){},debug(){},warn(){},error(){},trace(){}}}));
const ui=require('vscode');
const {connectedFixture}=require('./remoteTransfers.fixture');
const {loadLab}=require('./managedSshLab');
const FileService=require('../../src/core/fileService').default;
const {Project}=require('../../src/access/project');
const {FolderStore,newConnection}=require('../../src/access/state');
const {Journal}=require('../../src/access/trace');
const {digest}=require('../../src/access/storage');
const {RemoteDocuments}=require('../../src/remote/documents');
const {remoteFiles}=require('../../src/remote/files');
const {initBackupCatalog,listManagedBackups}=require('../../src/core/backup');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const observations=[];

suite('T24 T56 interrupted human publications',()=>{
  afterAll(async()=>{
    if(process.env.SFTP_BACKUP_MATRIX_DRAFT)await fs.writeFile(process.env.SFTP_BACKUP_MATRIX_DRAFT,
      JSON.stringify(observations,null,2),{flag:'wx',mode:0o600});
  });
  test.each(['direct','safe'])('W5 %s write loses its session, draft and protected copy survive a restart and reconcile without a retry',async method=>{
    const direct=method==='direct';
    ui.initialize();
    const fx=await connectedFixture(ui);
    const file='work.txt',absolute=fx.publicDir+'/'+file;
    const original=Buffer.from('Original line\n');
    const changed='j'.repeat(1024*1024);
    let docs,project;
    try {
      await remoteFiles(fx.project).write(file,original,{mode:'create'});
      const store=new FolderStore(fx.storage,fx.source,{get:()=>undefined,update:async()=>{}});
      const saved=newConnection('Test host');
      store.state.connections.push(saved);
      const service=new FileService(fx.source,fx.source,{...loadLab().ssh(),protocol:'sftp',
        remotePath:fx.publicDir,backup:{enabled:true,location:'local',versions:1,onDelete:true,folder:'copies'}});
      let registry;
      project=new Project(service,store,saved,{
        changed:(p,event)=>registry?.changed(p,event),canUse:()=>true,legacyCredential:()=>false,secrets:{get:async()=>undefined},
      },false);
      project.policy.privateDirectory=direct?undefined:fx.privateDir;
      project.policy.directOverwrite=true;
      registry=ui.registry(project,fx.storage);
      docs=new RemoteDocuments(registry);
      await docs.initialize();
      await project.explicit('files');
      await docs.open(project,file);
      ui.replace(changed);
      expect(await ui.current().save()).toBe(true);
      expect(await fx.sftp.readFile(absolute)).toEqual(original);

      const remote=await project.run(project.config,'fixture',absolute,()=>service.getRemoteFileSystem(project.config));
      const client=project.sshClient,session=client.sftp;
      const truncate=jest.spyOn(remote,'openExisting');
      const rename=remote.renameAtomic.bind(remote);
      let cut=false;
      const atomic=jest.spyOn(remote,'renameAtomic').mockImplementationOnce(async(...args)=>{
        await rename(...args);
        cut=true;
        client._client._sock.destroy();
        // This is the boundary between the adapter acknowledgement and the
        // operation. The independent connection below verifies actual bytes.
        throw Object.assign(new Error('Lost rename acknowledgement'),{code:'ECONNRESET'});
      });
      const invoke=session.invoke;
      session.invoke=function(name,method,args) {
        if(direct && name==='write' && !cut) {
          const done=args.at(-1);
          args[args.length-1]=function(error,...values) {
            if(!error && !cut) {
              cut=true;
              client._client._sock.destroy();
            }
            return done.call(this,error,...values);
          };
        }
        return invoke.call(this,name,method,args);
      };
      await ui.call('saveToServer');
      await ui.settle();
      expect(cut).toBe(true);
      for(let n=0;n<100 && project.filesConnected;n++)await delay(5);
      expect(project.filesConnected).toBe(false);
      expect(truncate).toHaveBeenCalledTimes(direct?1:0);
      expect(atomic).toHaveBeenCalledTimes(direct?0:1);
      expect(docs.list(project)).toMatchObject([{path:file,status:'verify'}]);
      const accepted=await fx.sftp.readFile(absolute);
      expect(accepted.length).toBeGreaterThan(0);
      expect(accepted.every(n=>n===106)).toBe(true);
      if(direct)expect(accepted.length).toBeLessThan(Buffer.byteLength(changed));
      else expect(digest(accepted)).toBe(digest(changed));
      const backups=()=>listManagedBackups({config:project.config,remoteFs:fx.sftp,
        localBasePath:fx.source,remoteMode:true},absolute);
      const [old]=await backups();
      expect(old).toMatchObject({protected:true,sha256:digest(original)});
      expect(await fs.readFile(old.backupPath)).toEqual(original);
      await project.journal.flush();
      const journal=new Journal(project.folder.root,project.connectionId);
      await journal.load();
      expect(journal.entries().find(row=>row.action==='uploadRemoteDocument'))
        .toMatchObject({status:'unknown',items:[{state:'unknown',backupId:old.id}]});

      ui.close();
      await ui.settle();
      await docs.dispose();
      ui.initialize();
      initBackupCatalog(fx.storage);
      docs=new RemoteDocuments(registry);
      await docs.initialize();
      expect(project.filesConnected).toBe(false);
      expect(docs.list(project)).toMatchObject([{path:file,status:'verify'}]);
      expect((await backups())[0].id).toBe(old.id);
      await project.explicit('files');
      await docs.open(project,file);
      expect(digest(ui.current().getText())).toBe(digest(changed));
      expect(project.sshClient.hasSftp).toBe(false);
      await project.sshClient.ensureSftp(project.guard());
      const later=project.sshClient.sftp;
      const resumed=jest.spyOn(later,'invoke');
      await ui.call('saveToServer');
      await ui.call('compareWithServer');
      await ui.settle();
      expect(digest(ui.current().getText())).toBe(digest(changed));
      expect(digest(await fx.sftp.readFile(absolute))).toBe(digest(accepted));
      expect(resumed.mock.calls.filter(([op])=>['write','rename','unlink','ext_openssh_rename'].includes(op))).toHaveLength(0);
      if(direct)expect(docs.list(project)).toMatchObject([{path:file,status:'conflict'}]);
      else expect(docs.list(project)).toEqual([]);
      expect((await backups())[0].protected).toBe(true);
      observations.push({method,attempted:Buffer.byteLength(changed),accepted:accepted.length,
        directOpens:truncate.mock.calls.length,atomicRenames:atomic.mock.calls.length,
        reported:'unknown',restoredDraft:digest(ui.current().getText())===digest(changed),
        statusAfterCompare:docs.list(project)[0]?.status||'clean',mutationsAtReconnect:0,protected:true});
    } finally {
      jest.restoreAllMocks();
      await ui.settle();
      await docs?.dispose();
      project?.dispose();
      await project?.folder.flush();
      await fx.dispose();
    }
  },30000);
});
