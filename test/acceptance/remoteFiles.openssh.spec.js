const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { remoteFixture } = require('./remoteFiles.fixture');
let fx;
jest.mock('vscode', () => {
  const editor = require('../fixtures/liveConflict').editor();
  editor.window.showWarningMessage = jest.fn(async (_question, _detail, action) => action);
  editor.Uri.from = fields => Object.assign(new editor.Uri(), fields);
  return editor;
});
jest.mock('../../src/modules/serviceManager', () => ({ getAllFileService: () => [fx.service] }));
jest.mock('../../src/commands/abstract/createCommand', () => ({ checkCommand: x => x }));
const {
  fileCapabilities, replacementState, closeDirectoryCursor, reserveCursor,
  pendingRemoteCleanup, cleanupRemoteStages,
} = require('../../src/remote/files');
const backup = require('../../src/core/backup');
const localFs = require('../../src/core/localFs').default;
const {digest} = require('../../src/access/storage');
const {Journal,Trace,withTrace} = require('../../src/access/trace');
const {encodingKey,encodeText} = require('../../src/remote/text');
const {reservePaths} = require('../../src/access/locks');
const {remoteBackupsProvider,backupContentProvider,createBackupUri} = require('../../src/modules/remoteBackups');
const {default:restore,bindRemoteBackupDocuments} = require('../../src/commands/commandRemoteBackupsRestore');
const suite = process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
const patch = (revision, expectedReplacement) => ({mode:'replace',expectedRevision:revision,expectedReplacement});
const text = async name => (await fx.saved(name)).bytes.toString();
const versions = name => backup.listManagedBackups(fx.ctx,fx.site+'/'+name);
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));

suite('Remote files and Backups through extension SFTP and real OpenSSH', () => {
  jest.setTimeout(30000);
  beforeEach(async () => { fx = await remoteFixture(); });
  afterEach(async () => {
    jest.restoreAllMocks();
    remoteBackupsProvider.clearSelectedFile();
    if (fx) await fx.dispose();
    fx = undefined;
  });

  test('T17 T19 revisions preserve case, Unicode, POSIX names, selected encoding and caller identity', async () => {
    const names = ['каталог/моя правка.php','Name','name','café','cafe\u0301','NUL','__proto__'];
    const revisions = [];
    for (const name of names) {
      const current = await fx.create(name, 'same');
      const read = await fx.saved(name);
      const stat = await fx.files().stat(name,true);
      expect(stat.revision).toBe(read.revision);
      expect(read.revision).toBe(current.revision);
      expect(stat.sha256).toBe(digest('same'));
      revisions.push(stat.revision);
    }
    expect(new Set(revisions).size).toBe(names.length);
    const file = names[0], old = revisions[0];
    const agent = randomUUID();
    const seen = await fx.agent(agent, files => files.stat(file,true));
    expect(seen.revision).not.toBe(old);
    await expect(fx.agent(randomUUID(), files => files.write(file,Buffer.from('x'),patch(seen.revision))))
      .rejects.toMatchObject({code:'stale_revision'});
    fx.project.saved.encodings[encodingKey(fx.project,file)] = 'windows-1251';
    await expect(fx.files().write(file,Buffer.from('x'),patch(old))).rejects.toMatchObject({code:'stale_revision'});
    delete fx.project.saved.encodings[encodingKey(fx.project,file)];
    fx.project.generation += 2;
    await expect(fx.files().write(file,Buffer.from('x'),patch(old))).rejects.toMatchObject({code:'stale_revision'});
    expect(await text(file)).toBe('same');
  });

  test('T17 an unsupported server spelling never resolves to the adjacent valid name',async()=>{
    const valid='page.txt',ambiguous='page\ufffd.txt';
    const before=await fx.create(valid,'permitted');
    const bad=fx.site+'/'+ambiguous;
    await fx.sftp.put(Readable.from(['separate']),bad,{flags:'wx'});
    const page=await fx.files().list('.');
    expect(page.entries.map(row=>row.name)).toEqual([valid]);
    const open=jest.spyOn(fx.sftp,'open');
    await expect(fx.files().read(ambiguous,100)).rejects.toMatchObject({code:'unsafe_path'});
    await expect(fx.files().write(ambiguous,Buffer.from('replacement'),patch(before.revision)))
      .rejects.toMatchObject({code:'unsafe_path'});
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
    expect(await text(valid)).toBe('permitted');
    expect(String(await fx.sftp.readFile(bad))).toBe('separate');
  });

  test('T09 T18 T39 rejects links and hidden paths before data, including the root and a swapped parent', async () => {
    const outside = fx.privateDir + '/other.txt';
    await fx.sftp.put(Readable.from(['protected']), outside, { flags: 'wx' });
    await fx.sftp.symlink(fx.privateDir, fx.site + '/link');
    await fx.sftp.symlink(outside, fx.site + '/linked.txt');
    const open = jest.spyOn(fx.sftp,'open');
    for (const name of ['link/other.txt','linked.txt','../private','a/../../b','//target','D:/file','p%2fother','a?b','\ufffd','a\nb',
      'file://local','excluded.txt','.env','.ssh/id_rsa','.git/config','.vscode/sftp.json','dir/.sftp-backup/file','.ftpconfig']) {
      await expect(fx.files().read(name,100)).rejects.toBeDefined();
    }
    expect(open).not.toHaveBeenCalled();
    const list = await fx.files().list('.');
    expect(list.entries).toEqual([]);
    const base=fx.config.remotePath;
    try {
      fx.config.remotePath = fx.site + '/link';
      await expect(fx.files().read('other.txt',100)).rejects.toMatchObject({code:'unsafe_path'});
    } finally { fx.config.remotePath = base; }
    expect(open).not.toHaveBeenCalled();
    await fx.create('bitrix/.settings.php','fixture');
    const owner = randomUUID();
    await expect(fx.agent(owner,files=>files.read('bitrix/.settings.php',100))).rejects.toMatchObject({code:'unsafe_path'});
    await fx.create('public.txt','visible');
    fx.project.policy.files = [{path:'.',actions:['metadata']}];
    const row = await fx.agent(owner,files=>files.stat('public.txt'));
    expect(row).not.toHaveProperty('sha256');
    await expect(fx.agent(owner,files=>files.stat('public.txt',true))).rejects.toMatchObject({code:'file_access_denied'});
    expect(await text('public.txt')).toBe('visible');
    const before = await fx.create('folder/other.txt','original');
    await fx.sftp.rename(fx.site+'/folder',fx.site+'/old-folder');
    await fx.sftp.symlink(fx.privateDir,fx.site+'/folder');
    await expect(fx.files().write('folder/other.txt',Buffer.from('attack'),patch(before.revision)))
      .rejects.toMatchObject({code:'unsafe_path'});
    expect(await fx.sftp.readFile(outside)).toEqual(Buffer.from('protected'));
  });

  test('T19 T38 bounded ranges and single-use directory handles expire on mutation, owner disconnect and explicit release', async () => {
    for (let i=0;i<6;i++) await fx.create('page/row-'+i,'abcdef');
    const folder = 'page';
    const raw = jest.spyOn(fx.sftp,'list');
    const read = jest.spyOn(fx.sftp,'readBlock');
    const {entries,cursor} = await fx.files({owner:'origin'}).list(folder,2);
    expect(entries).toHaveLength(2);
    expect(raw).not.toHaveBeenCalled();
    expect(cursor).toBeDefined();
    await expect(fx.files({owner:'other'}).list(folder,2,cursor)).rejects.toMatchObject({code:'cursor_expired'});
    const next = await fx.files({owner:'origin'}).list(folder,2,cursor);
    expect(next.entries).toHaveLength(2);
    await expect(fx.files({owner:'origin'}).list(folder,2,cursor)).rejects.toMatchObject({code:'cursor_expired'});
    await fx.create('page/new','data');
    await expect(fx.files({owner:'origin'}).list(folder,2,next.cursor)).rejects.toMatchObject({code:'cursor_expired'});
    const before = read.mock.calls.length;
    expect(await fx.files().readRange('page/row-1',2,2)).toEqual(Buffer.from('cd'));
    expect(read.mock.calls.length - before).toBe(1);
    expect(read.mock.calls[before][1].length).toBe(2);
    await expect(fx.files().read('page/row-1',2)).rejects.toMatchObject({code:'file_too_large'});

    const ownerSignal = new AbortController();
    const perCall = new AbortController();
    const first = await fx.files({ownerSignal:ownerSignal.signal, signal:perCall.signal}).list(folder,1);
    perCall.abort();
    const following = await fx.files({ownerSignal:ownerSignal.signal}).list(folder,1,first.cursor);
    ownerSignal.abort();
    await expect(fx.files().list(folder,1,following.cursor)).rejects.toMatchObject({code:'cursor_expired'});
    const cursors = [];
    for (let i=0;i<16;++i) cursors.push((await fx.files().list(folder,1)).cursor);
    await expect(fx.files().list(folder,1)).rejects.toMatchObject({code:'file_handle_limit'});
    await Promise.all(cursors.map(id=>closeDirectoryCursor(fx.project,'user',id)));
    expect((await fx.files().list(folder)).entries).toHaveLength(7);
    const claims=Array.from({length:128},()=>reserveCursor());
    try { expect(()=>reserveCursor()).toThrow('cursor'); } finally { claims.forEach(release=>release()); }
    expect(fx.sftp.getClient().hasSftp).toBe(true);
  });

  test('T19 T21 safe preview, unchanged bytes and same-time replacement detect external writes', async () => {
    const file='entry.php', path=fx.site+'/'+file;
    const A = await fx.create(file,'AAA');
    const api = fx.files();
    fx.project.policy.directOverwrite = true;
    const open=jest.spyOn(fx.sftp,'open');
    const initial=await api.stat(file,true);
    const count=open.mock.calls.length;
    const plan=await api.plan(file,patch(initial.revision));
    expect(plan).toMatchObject({replacement:'safe',backupRequired:true,directoriesNeeded:[]});
    expect(open.mock.calls).toHaveLength(count);
    expect(await fx.sftp.list(fx.privateDir)).toEqual([]);
    expect(await versions(file)).toEqual([]);
    expect(await api.write(file,Buffer.from('AAA'),patch(A.revision))).toMatchObject({status:'unchanged',backupCreated:false});
    expect(open.mock.calls.filter(call=>call[1]!=='r')).toHaveLength(0);
    const fd=await fx.sftp.openExisting(path);
    try {
      await fx.sftp.put(Readable.from(['BBB']),path,{fd,autoClose:false});
      await fx.sftp.futimes(fd,initial.mtime/1000,initial.mtime/1000);
    } finally {await fx.sftp.close(fd);}
    await expect(api.write(file,Buffer.from('CCC'),patch(initial.revision))).rejects.toMatchObject({code:'stale_revision'});
    expect(await text(file)).toBe('BBB');
    expect(await versions(file)).toEqual([]);
  });

  test('T22 T24 safe create parents, occupied name, rename case, confirmed move history, delete and new lifetime', async () => {
    const name='old.txt', renamed='OLD.txt', moved='new/path/file.txt';
    const a=await fx.create(name,'A');
    const b=await fx.files().write(name,Buffer.from('B'),patch(a.revision));
    const c=await fx.files().move(name,renamed,b.revision);
    expect(c.status).toBe('moved');
    const d=await fx.files().move(renamed,moved,c.revision);
    expect(d.directoriesCreated).toEqual(['new','new/path']);
    expect((await versions(moved))[0].sha256).toBe(digest('A'));
    expect(await fx.files().alreadyMoved(renamed,moved,c.revision)).toBe(true);
    expect((await fx.files().move(renamed,moved,c.revision)).status).toBe('alreadyMoved');
    const fresh=await fx.create(name,'existing');
    await expect(fx.files().move(moved,name,d.revision)).rejects.toMatchObject({code:'target_exists'});
    expect(await text(name)).toBe('existing');
    await expect(fx.files().remove(moved,fresh.revision)).rejects.toMatchObject({code:'stale_revision'});
    expect(await fx.files().remove(moved,d.revision)).toMatchObject({status:'deleted',backupCreated:true});
    expect(await fx.files().remove(moved,d.revision)).toMatchObject({status:'notFound'});
    const next=await fx.create(moved,'new bytes');
    await fx.files().write(moved,Buffer.from('new again'),patch(next.revision));
    const all=await versions(moved);
    expect(all.filter(item=>item.history.deleted)).toHaveLength(2);
    expect(all.find(item=>!item.history.deleted).sha256).toBe(digest('new bytes'));
    expect(await fx.files().alreadyMoved(renamed,moved,c.revision)).toBe(false);
  });

  test('T22 T44 traces created parents on partial failure and blocks intersecting manual paths', async () => {
    const file='dir/child/entry.bin';
    const release=reservePaths(fx.config,[fx.site+'/dir']);
    await expect(fx.create(file,'data')).rejects.toMatchObject({code:'path_busy'});
    release();
    const mkdir=fx.sftp.mkdir.bind(fx.sftp);
    jest.spyOn(fx.sftp,'mkdir').mockImplementation(async name=>{
      if(name.endsWith('/child')) throw Object.assign(new Error('server response'),{code:3});
      await mkdir(name);
    });
    await expect(fx.create(file,'data')).rejects.toMatchObject({code:'permission_denied',directoriesCreated:['dir']});
    expect((await fx.files().stat('dir')).type).toBe('directory');
    expect(await fx.files().stat(file)).toBeUndefined();
  });

  test('T24 T52 on a public-only layout, explicit direct replacement must not recreate a vanished file', async () => {
    const file='public.php';
    const a=await fx.create(file,'original');
    fx.config.privateStageDirectory=undefined;
    expect(replacementState(fx.project)).toBe('unsupported');
    await expect(fx.files().write(file,Buffer.from('x'),patch(a.revision)))
      .rejects.toMatchObject({code:'safe_commit_unsupported'});
    expect(await versions(file)).toHaveLength(0);
    fx.project.policy.directOverwrite=true;
    const b=await fx.files().write(file,Buffer.from('direct'),patch(a.revision));
    expect(b).toMatchObject({status:'updated',replacement:'direct',backupCreated:true});
    expect(fileCapabilities(fx.project).directReplace).toBe('available');
    const direct=fx.sftp.openExisting.bind(fx.sftp);
    jest.spyOn(fx.sftp,'openExisting').mockImplementationOnce(async name=>{
      await fx.sftp.unlink(name);
      return direct(name);
    });
    await expect(fx.files().write(file,Buffer.from('new'),patch(b.revision))).rejects.toMatchObject({code:'stale_revision'});
    expect(await fx.files().stat(file)).toBeUndefined();
    expect((await versions(file)).some(copy=>copy.sha256===digest('direct'))).toBe(true);
  });

  test('T24 T52 never downgrade after method, attribute or mandatory copy failure', async () => {
    const file='test.txt';
    const a=await fx.create(file,'original');
    fx.project.policy.directOverwrite=true;
    const attempt=()=>fx.files().write(file,Buffer.from('different'),patch(a.revision,'safe'));
    const direct=jest.spyOn(fx.sftp,'openExisting');
    const privateDir=fx.config.privateStageDirectory;
    fx.config.privateStageDirectory=undefined;
    await expect(attempt()).rejects.toMatchObject({code:'replacement_changed'});
    fx.config.privateStageDirectory=privateDir;
    jest.spyOn(localFs,'put').mockRejectedValueOnce(Object.assign(new Error('quota'),{code:'ENOSPC'}));
    await expect(attempt()).rejects.toMatchObject({code:'backup_unavailable'});
    jest.spyOn(fx.sftp,'preserveAttributes').mockRejectedValueOnce(Object.assign(new Error('access'),{code:3}));
    await expect(attempt()).rejects.toMatchObject({code:'attributes_unsupported'});
    await fx.sftp.chmod(privateDir,0o750);
    await expect(attempt()).rejects.toMatchObject({code:'private_stage_required'});
    expect(direct).not.toHaveBeenCalled();
    expect(await text(file)).toBe('original');
  });

  test.each(['before','after'])('T24 T56 %s rename lost confirmation retains a verified copy and exposes only owned staging for cleanup', async moment => {
    const file='index.php';
    const a=await fx.create(file,'original');
    const journal=new Journal(fx.storage,fx.project.connectionId);
    const trace=new Trace(journal,{connectionId:fx.project.connectionId,targetId:fx.project.targetId,profile:'DEV',environment:'DEV'},
      'User','uploadRemoteDocument',()=>{});
    const rename=fx.sftp.renameAtomic.bind(fx.sftp);
    const monitored=jest.spyOn(fx.sftp,'renameAtomic').mockImplementationOnce(async (from,to)=>{
      if(moment==='after') await rename(from,to);
      throw Object.assign(new Error('suppressed acknowledgement'),{code:'ECONNRESET'});
    });
    await expect(withTrace(trace,()=>fx.files().write(file,Buffer.from('new'),patch(a.revision))))
      .rejects.toMatchObject({code:'outcome_unknown'});
    expect(monitored).toHaveBeenCalledTimes(1);
    expect(await text(file)).toBe(moment==='after'?'new':'original');
    const [copy]=await versions(file);
    expect(copy.protected).toBe(true);
    expect(await fs.readFile(copy.backupPath,'utf8')).toBe('original');
    const restart=new Journal(fx.storage,fx.project.connectionId);
    await restart.load();
    expect(restart.entries()[0]).toMatchObject({status:'unknown',items:[{state:'unknown',backupId:copy.id}]});
    expect(await pendingRemoteCleanup(fx.project)).toBe(1);
    const other=fx.privateDir+'/.sftp-sync-'+randomUUID()+'.tmp';
    await fx.sftp.put(Readable.from(['foreign']),other,{flags:'wx'});
    expect(await cleanupRemoteStages(fx.project)).toEqual({removed:moment==='before'?1:0,retained:0});
    expect(await fx.sftp.readFile(other)).toEqual(Buffer.from('foreign'));
    expect(await pendingRemoteCleanup(fx.project)).toBe(0);
  });

  test('T24 T48 T52 verified Remote restore through the common API, Windows-1251 preview and dirty protection', async () => {
    const file='page.php';
    fx.project.saved.encoding='windows-1251';
    const bytes=content=>encodeText(content,'windows-1251');
    const A=await fx.create(file,bytes('А'));
    const B=await fx.files().write(file,bytes('Б'),patch(A.revision));
    await fx.files().write(file,bytes('В'),patch(B.revision));
    remoteBackupsProvider.setSelectedFile(fx.service.id,fx.site+'/'+file);
    const stored=await remoteBackupsProvider.getChildren();
    const source=stored.find(row=>row.sha256===digest(bytes('Б')));
    expect(source).toBeDefined();
    expect(await backupContentProvider.provideTextDocumentContent(createBackupUri(source))).toBe('Б');
    const changed=jest.fn(async()=>{});
    bindRemoteBackupDocuments({assertClean:()=>{throw Object.assign(new Error(),{code:'dirty_remote_buffer'});},changed});
    await expect(restore.handleCommand(source)).rejects.toMatchObject({code:'dirty_remote_buffer'});
    bindRemoteBackupDocuments({assertClean:()=>{},changed});
    await restore.handleCommand(source);
    expect(changed).toHaveBeenCalledWith(fx.project,file);
    expect((await fx.saved(file)).bytes).toEqual(bytes('Б'));
    expect((await versions(file)).map(row=>row.sha256).sort()).toEqual([digest(bytes('Б')),digest(bytes('В'))].sort());
    expect(fileCapabilities(fx.project).restore).toBe('available');
  });

  test('T53 an external write after the last check demonstrates the absence of a remote compare-and-swap', async () => {
    const file='race.txt';
    const a=await fx.create(file,'A');
    const atomic=fx.sftp.renameAtomic.bind(fx.sftp);
    jest.spyOn(fx.sftp,'renameAtomic').mockImplementationOnce(async(from,to)=>{
      await fx.sftp.put(Readable.from(['external']),to);
      expect(await fx.sftp.readFile(to)).toEqual(Buffer.from('external'));
      await atomic(from,to);
    });
    const result=await fx.files().write(file,Buffer.from('planned'),patch(a.revision));
    expect(result.status).toBe('updated');
    expect(await text(file)).toBe('planned');
    expect((await versions(file))[0].sha256).toBe(digest('A'));
  });

  test('T52 SFTP v3 cannot prove an unseen POSIX ACL survives an inode replacement', async () => {
    const file = 'permissions.txt';
    const absolute = fx.site + '/' + file;
    if (!/^\/home\/lab\/stage4\/public\/[a-f0-9-]{36}\/permissions\.txt$/.test(absolute)) {
      throw new Error('Invalid fixture location.');
    }
    // The test image already contains PHP CLI and libacl. This independent
    // lab observation is never part of a production file operation.
    async function extended(set = false) {
      const body = [
        '$name="' + absolute + '";',
        '$acl=FFI::cdef("int acl_extended_file(const char*); void *acl_from_text(const char*); int acl_set_fd(int,void*); int acl_free(void*);","libacl.so.1");',
        ...(set ? [
          '$lib=FFI::cdef("int open(const char*,int); int close(int);","libc.so.6");',
          '$fd=$lib->open($name,0); if($fd<0)exit(21);',
          '$rules=$acl->acl_from_text("u::rw-,u:65534:r--,g::r--,m::r--,o::---");',
          'if(!$rules || $acl->acl_set_fd($fd,$rules)!==0)exit(22);',
          '$acl->acl_free($rules); $lib->close($fd);',
        ] : []),
        'echo $acl->acl_extended_file($name);',
      ].join('');
      const channel = await fx.sftp.getClient().exec("php -r '" + body + "'");
      const ended = once(channel,'close');
      let value = '';
      channel.on('data', chunk => { value = (value + chunk).slice(0, 5); });
      channel.stderr.resume();
      expect((await ended)[0]).toBe(0);
      expect(value).toMatch(/^[01]$/);
      return Number(value);
    }
    const initial = await fx.create(file, 'original');
    expect(await extended(true)).toBe(1);
    const before = await fx.sftp.lstat(absolute);
    expect(before.mode).toBe(0o640);
    fx.project.policy.directOverwrite = true;
    fx.config.privateStageDirectory = undefined;
    const direct = await fx.files().write(file,Buffer.from('direct'),patch(initial.revision));
    expect(direct.replacement).toBe('direct');
    expect(await extended()).toBe(1);
    fx.config.privateStageDirectory = fx.privateDir;
    const staged = await fx.files().write(file,Buffer.from('staged'),patch(direct.revision));
    expect(staged.replacement).toBe('safe');
    const after = await fx.sftp.lstat(absolute);
    expect([after.uid,after.gid,after.mode]).toEqual([before.uid,before.gid,before.mode]);
    expect(await extended()).toBe(0);
  });

  test('T23 cancellation while the first block is in flight leaves no local replacement', async () => {
    const file='large.bin';
    await fx.create(file,Buffer.alloc(1024*1024,73));
    const destination=path.join(fx.workspace,'download.bin');
    await fs.writeFile(destination,'keep');
    const stop=new AbortController();
    await expect(fx.files({signal:stop.signal,progress:()=>stop.abort()}).download(file,destination))
      .rejects.toMatchObject({code:'cancelled'});
    expect(await fs.readFile(destination,'utf8')).toBe('keep');
    expect(await fs.readdir(fx.workspace)).toEqual(['download.bin']);
    const control=new AbortController();
    const page=await fx.files({ownerSignal:control.signal}).list('.',1);
    control.abort();
    await delay(10);
    if(page.cursor) await expect(fx.files().list('.',1,page.cursor)).rejects.toMatchObject({code:'cursor_expired'});
  });
});
