'use strict';
jest.mock('vscode',()=>require('./remoteTransfers.fixture').makeUi());
jest.mock('../../src/modules/serviceManager',()=>({getAllFileService:()=>[]}));
jest.mock('../../src/logger',()=>({__esModule:true,default:{debug(){},info(){},warn(){},error(){},trace(){}}}));
const fs=require('node:fs/promises');
const {writeFileSync}=require('node:fs');
const path=require('node:path');
const {digest}=require('../../src/access/storage');
const {remoteFiles}=require('../../src/remote/files');
const {listManagedBackups,requireManagedBackup}=require('../../src/core/backup');
const {isDownloadWatcherSuppressed,registerDownloadWatcher,releaseDownloadWatcher}=require('../../src/modules/watcherSuppression');
const {connectedFixture}=require('./remoteTransfers.fixture');
const ui=require('vscode');
const suite=process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;

suite('Manual transfers over real OpenSSH with the editor UI modeled',()=>{
  let f,p;
  beforeAll(async()=>{f=await connectedFixture(ui);p=f.project;});
  beforeEach(()=>ui.reset());
  afterAll(async()=>{await f?.dispose();});

  test('T18 manual Replace refuses protected destinations and protected local sources',async()=>{
    const file='allowed-replace.txt',original=Buffer.from('original');
    await remoteFiles(p).write(file,original,{mode:'create'});
    const picker=jest.spyOn(ui.window,'showOpenDialog');
    const open=jest.spyOn(f.sftp,'open');
    try {
      for(const protectedName of ['.env','.git/config','.vscode/sftp.json','folder/id_ed25519']){
        await expect(f.transfers.replace(p,protectedName)).rejects.toMatchObject({code:'protected_path'});
      }
      expect(picker).not.toHaveBeenCalled();
      ui.selection=[await f.write('special','synthetic protected source')];
      await f.transfers.replace(p,file);
      expect(picker).toHaveBeenCalledTimes(1);
      expect(ui.failures).toHaveLength(1);
      expect(open).not.toHaveBeenCalled();
    } finally {picker.mockRestore();open.mockRestore();}
    expect((await remoteFiles(p).read(file,512)).bytes).toEqual(original);
  });

  test('T23 arbitrary bytes, UTF-16, empty file, verified binary backups and a different local name',async()=>{
    // Synthetic headers and binary payloads exercise byte preservation only.
    const samples=[
      ['шаблон с пробелами.php',Buffer.from('<?php\r\necho 1;\n')],
      ['style.css',Buffer.from('\ufeffa { color: red; }\r\n')],
      ['photo.jpeg',Buffer.from([255,216,255,224,0,66,255,217])],
      ['image.png',Buffer.from([137,80,78,71,13,10,26,10,0,255])],
      ['guide.pdf',Buffer.from('%PDF-1.6\n\0fixture\n%%EOF')],
      ['docs.zip',Buffer.from([80,75,3,4,0,0,255,250])],
      ['font.woff2',Buffer.from('wOF2\0fixture\0')],
      ['video.mp4',Buffer.from('\0\0\0\x14ftypisom\0test')],
      ['other.txt',Buffer.from('\ufeffТекст','utf16le')],
      ['empty.txt',Buffer.alloc(0)],
    ];
    const uris=[];
    for(const [name,bytes] of samples)uris.push(await f.write(name,bytes));
    ui.selection=uris;ui.decisions.push('Upload Files');
    await f.transfers.upload(p,'.');
    expect(ui.failures).toEqual([]);
    expect(ui.success).toHaveLength(1);
    const check=async (name,bytes)=>{
      const stat=await remoteFiles(p).stat(name,true);
      expect(stat.size).toBe(bytes.length);
      expect(stat.sha256).toBe(digest(bytes));
    };
    for(const [name,bytes]of samples)await check(name,bytes);

    const other=Buffer.from([255,253,0,17,0]);
    ui.selection=[await f.write('another-name.bin',other)];
    ui.decisions.push('Replace Existing');
    await f.transfers.replace(p,'guide.pdf');
    expect(ui.failures).toEqual([]);
    await check('guide.pdf',other);
    expect(await remoteFiles(p).stat('another-name.bin')).toBeUndefined();
    const pathOnServer=f.publicDir+'/guide.pdf';
    const [backup]=await listManagedBackups(f.backupContext,pathOnServer);
    expect(backup.sha256).toBe(digest(samples[4][1]));
    expect((await requireManagedBackup(f.backupContext,pathOnServer,backup.id)).copy.size).toBe(samples[4][1].length);
    expect(await f.sftp.list(f.privateDir)).toEqual([]);
    expect((await fs.readdir(f.root)).sort()).toEqual(['private','source','target']);
  },30000);

  test('T22 a late SFTP creation survives the initial review and the second file is still transferred',async()=>{
    const a=await f.write('late.bin','local'),b=await f.write('fresh.bin','new');
    ui.decisions.push(async rows=>{
      await remoteFiles(p).write('late.bin',Buffer.from('parallel'),{mode:'create'});
      return rows.find(item=>item.label==='Upload Files');
    });
    await f.transfers.upload(p,'.',[a,b]);
    expect(ui.failures).toHaveLength(1);
    expect((await remoteFiles(p).stat('late.bin',true)).sha256).toBe(digest('parallel'));
    expect((await remoteFiles(p).stat('fresh.bin',true)).sha256).toBe(digest('new'));
    expect(f.journal.entries()[0].status).toBe('partial');
  },15000);

  test('T23 T25 cancellation leaves the old download untouched; the committed download is watcher-suppressed',async()=>{
    const bytes=Buffer.alloc(2*1024*1024,73);
    const uri=await f.write('stream.bin',bytes);
    ui.decisions.push('Upload Files');
    await f.transfers.upload(p,'.',[uri]);
    const file=path.join(f.target,'selected.bin');
    ui.destination=ui.Uri.file(file);
    await fs.writeFile(file,'before');
    registerDownloadWatcher(f.target);
    try{
      ui.onProgress=report=>{if(report.message?.includes('MiB processed'))ui.cancel();};
      ui.decisions.push('Replace Local File');
      await f.transfers.download(p,'stream.bin');
      expect(await fs.readFile(file,'utf8')).toBe('before');
      expect(await fs.readdir(f.target)).toEqual(['selected.bin']);
      ui.onProgress=undefined;
      ui.decisions.push('Replace Local File');
      await f.transfers.download(p,'stream.bin');
      expect(ui.failures).toEqual([]);
      expect(digest(await fs.readFile(file))).toBe(digest(bytes));
      expect(await isDownloadWatcherSuppressed(file)).toBe(true);
      await fs.writeFile(file,'human');
      expect(await isDownloadWatcherSuppressed(file)).toBe(false);
      const fresh=path.join(f.target,'new.bin');
      ui.destination=ui.Uri.file(fresh);
      await f.transfers.download(p,'stream.bin');
      expect(await isDownloadWatcherSuppressed(fresh)).toBe(true);
      expect(digest(await fs.readFile(fresh))).toBe(digest(bytes));
      expect((await fs.readdir(f.target)).sort()).toEqual(['new.bin','selected.bin']);
    } finally {releaseDownloadWatcher(f.target);}
  },30000);

  test('T23 a local target appearing after save selection is preserved and staging is removed',async()=>{
    const name='late-download.bin';
    const uri=await f.write(name,Buffer.alloc(256*1024,84));
    ui.decisions.push('Upload Files');
    await f.transfers.upload(p,'.',[uri]);
    const dest=path.join(f.target,'other-download.bin');
    ui.destination=ui.Uri.file(dest);
    ui.onProgress=report=>{
      if(report.message?.includes('MiB processed')){
        ui.onProgress=undefined;
        writeFileSync(dest,'independent writer',{flag:'wx'});
      }
    };
    await f.transfers.download(p,name);
    expect(await fs.readFile(dest,'utf8')).toBe('independent writer');
    expect(ui.failures).toHaveLength(1);
    expect((await fs.readdir(f.target)).some(file=>file.endsWith('.tmp'))).toBe(false);
  },15000);

  test('T24 unavailable safe replacement requires prior permission and a verified copy',async()=>{
    const name='direct-approval.bin';
    const original=await f.write(name,Buffer.from([1,0,254]));
    const other=await f.write('replacement.bin',Buffer.from([254,0,1]));
    ui.decisions.push('Upload Files');
    await f.transfers.upload(p,'.',[original]);
    const old=f.config.privateStageDirectory;
    try {
      f.config.privateStageDirectory=undefined;
      ui.selection=[other];
      await f.transfers.replace(p,name);
      expect(ui.failures).toHaveLength(1);
      expect(ui.failures[0]).toContain('Safe replacement is unavailable');
      expect((await remoteFiles(p).stat(name,true)).sha256).toBe(digest(Buffer.from([1,0,254])));
      p.policy.directOverwrite=true;
      ui.decisions.push(rows=>{
        const selected=rows.find(row=>row.label==='Replace Existing');
        expect(selected.detail).toContain('direct');
        return selected;
      });
      await f.transfers.replace(p,name);
      expect(ui.failures).toHaveLength(1);
      expect((await remoteFiles(p).stat(name,true)).sha256).toBe(digest(Buffer.from([254,0,1])));
      const versions=await listManagedBackups(f.backupContext,f.publicDir+'/'+name);
      expect(versions[0].sha256).toBe(digest(Buffer.from([1,0,254])));
    } finally {f.config.privateStageDirectory=old;p.policy.directOverwrite=false;}
  },15000);

  test('T24 streamed opaque replacement with a private server backup and no spool left behind',async()=>{
    const name='binary-remote-backup.mp4';
    const old=f.config.backup;
    f.config.backup={...old,location:'remote',folder:f.privateDir};
    try {
      const bytes=Buffer.alloc(3*1024*1024,0xF9);
      const first=await f.write(name,bytes);
      const second=await f.write('second-source.mp4',Buffer.alloc(bytes.length,0xAA));
      ui.decisions.push('Upload Files');
      await f.transfers.upload(p,'.',[first]);
      ui.selection=[second];
      ui.decisions.push('Replace Existing');
      await f.transfers.replace(p,name);
      expect(ui.failures).toEqual([]);
      const full=f.publicDir+'/'+name;
      const versions=await listManagedBackups(f.backupContext,full);
      expect(versions).toHaveLength(1);
      const verified=await requireManagedBackup(f.backupContext,full,versions[0].id);
      expect(verified.copy.sha256).toBe(digest(bytes));
      expect(verified.storage.fs).toBe(f.sftp);
      expect((await f.sftp.lstat(verified.copy.backupPath)).mode).toBe(0o600);
      expect(await fs.readdir(path.join(f.storage,'temporary'))).toEqual([]);
    } finally {f.config.backup=old;}
  },60000);
});
