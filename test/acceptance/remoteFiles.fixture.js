// Real OpenSSH with per-test synthetic service state. Every transfer uses
// the extension's SFTPFileSystem. Only the editor and grant UI are doubles.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {loadLab} = require('./managedSshLab');

async function remoteFixture() {
  const {digest} = require('../../src/access/storage');
  const {inScope} = require('../../src/access/scope');
  const {fileActions} = require('../../src/access/state');
  const {SFTPFileSystem} = require('../../src/core/fs');
  const {initBackupCatalog} = require('../../src/core/backup');
  const {remoteFiles} = require('../../src/remote/files');
  const upath = require('../../src/core/upath').default;
  const lab = loadLab();
  const options = {...lab.ssh(), protocol:'sftp', debug:()=>{}, limitOpenFilesOnRemote:127};
  const sftp = new SFTPFileSystem(upath, {clientOption:options});
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'remote-file-test-'));
  const storage = path.join(temp, 'private');
  const workspace = path.join(temp, 'workspace');
  await fs.mkdir(workspace);
  const id = randomUUID();
  const site = '/home/lab/stage4/public/' + id;
  const privateDir = '/home/lab/stage4/private/' + id;
  const targetId = digest(id);
  const lifetime = new AbortController();
  const grants = new AbortController();
  const access = new AbortController();
  const config = {
    host:options.host, port:options.port, username:options.username, protocol:'sftp',
    remotePath:site, privateStageDirectory:privateDir, targetId, remoteMode:true,
    backup:{enabled:true, location:'local', folder:'copies', versions:2, onDelete:true},
    privateBackupConfirmed:true, assertCurrent:()=>{}, ignore:name=>name.startsWith(site+'/excluded'),
  };
  const service = {
    baseDir:workspace, workspace, getConfig:()=>config, id:3, isConnectionFile:()=>false,
    getConnectionLabel:()=>'Synthetic DEV', getRemoteFileSystem:async()=>sftp,
  };
  const project = {
    service, config, targetId, generation:1, isRemote:true, filesConnected:true, connectionId:id,
    sessionId:randomUUID(), profile:'DEV', label:'Synthetic DEV', signal:lifetime.signal, aiSignal:grants.signal,
    saved:{encoding:'utf-8', encodings:{}}, serviceSignal:()=>access.signal,
    policy:{directOverwrite:false, privateDirectory:privateDir, files:[{path:'.',actions:[...fileActions]}]},
    openFiles:async()=>sftp, run:(_config,_action,_file,fn)=>inScope({service,ai:false,signal:lifetime.signal,check:()=>{}},fn),
  };
  service.access = project;
  const files = opts => remoteFiles(project, opts);
  const ctx = {config, remoteFs:sftp, localBasePath:workspace, remoteMode:true};
  const agent = (owner,fn,opts={}) => inScope({service, ai:true, owner, signal:grants.signal, check:()=>{}},
    () => fn(files({owner,...opts})));
  const create = (file, contents) => files().write(file, Buffer.from(contents), {mode:'create',createParents:true});
  const saved = file => files().read(file, 8*1024*1024);
  const prepared = [];
  const dispose = async () => {
    lifetime.abort();
    try {
      for (const dir of prepared) {
        if (!dir.endsWith('/'+id)) throw new Error('Unrecognized fixture root');
        await sftp.chmod(dir, 0o700);
        await sftp.rmdir(dir, true);
      }
    } finally {
      sftp.end();
      await fs.rm(temp, {recursive:true,force:true});
    }
  };
  try {
    await sftp.connect(options, lab.auth);
    for (const dir of [site,privateDir]) {
      await sftp.mkdir(dir);
      prepared.push(dir);
      await sftp.chmod(dir, dir === site ? 0o750 : 0o700);
    }
    initBackupCatalog(storage);
    return {temp,workspace,storage,sftp,project,config,site,privateDir,service,lifetime,grants,access,
      ctx,files,agent,create,saved,dispose};
  } catch (error) {
    await dispose();
    throw error;
  }
}
module.exports={remoteFixture};
