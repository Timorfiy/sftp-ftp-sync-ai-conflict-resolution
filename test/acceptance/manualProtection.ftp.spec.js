'use strict';
// Real Local commands and one disposable loopback FTP server per profile.
// Simulate the editor and its Git API only. No checkout or Git process is used.
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
require('./generationMatrix.fixture');
const ui=require('vscode');
ui.extensions={};
const ftp=require('../fixtures/ftpServer');
const FileService=require('../../src/core/fileService').default;
const localFs=require('../../src/core/localFs').default;
const {Project}=require('../../src/access/project');
const {FolderStore,newConnection}=require('../../src/access/state');
const {serviceSecretKey}=require('../../src/access/transport');
const {inScope}=require('../../src/access/guards');
const {initBackupCatalog}=require('../../src/core/backup');
const {initRemoteBaselineStore}=require('../../src/fileHandlers/transfer/remoteBaseline');
const {activityStore}=require('../../src/modules/activity');
const {createFileCommand,createFileMultiCommand,createCommand}=jest.requireActual('../../src/commands/abstract/createCommand');
// The Jest transformer processes one file at a time and cannot inline the
// const enum declared by the VS Code Git API in src/modules/git/git.d.ts.
jest.mock('../../src/modules/git/git',()=>({Status:{
  INDEX_MODIFIED:0,INDEX_ADDED:1,INDEX_DELETED:2,INDEX_RENAMED:3,MODIFIED:5,DELETED:6,UNTRACKED:7,
}}),{virtual:true});
const {Status}=require('../../src/modules/git');
const commands={
  force:[createFileCommand,require('../../src/commands/fileCommandUploadForce').default],
  git:[createCommand,require('../../src/commands/commandUploadChangedFiles').default],
  all:[createFileMultiCommand,require('../../src/commands/fileMultiCommandUploadFileToAllProfiles').default],
  folder:[createFileMultiCommand,require('../../src/commands/fileMultiCommandUploadFolderToAllProfiles').default],
  forceAll:[createFileMultiCommand,require('../../src/commands/fileMultiCommandUploadForceToAllProfiles').default],
};
const profiles=['DEV','QA','MANUAL','PENDING'];
const targets=['DEV','QA'];
const site=profile=>'/'+profile.toLowerCase();
const payload=name=>'synthetic file '+name;
const report=process.env.SFTP_PROTECTION_REPORT;
const observations=[];
jest.setTimeout(30000);
afterAll(async()=>{
  if(report)await fs.writeFile(report,JSON.stringify(observations,null,2),{flag:'wx',mode:0o600});
});

async function using(run,backup=true) {
  const folder=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'local-commands-'));
  const privateRoot=path.join(folder,'private-state');
  const servers={},boxes={},configs={},secrets=new Map(),values=new Map();
  const memento={get:(k,d)=>values.get(k)??d,update:async(k,v)=>values.set(k,v)};
  const file=name=>path.join(folder,name);
  const uri=name=>ui.Uri.file(file(name));
  const write=async name=>{
    await fs.mkdir(path.dirname(file(name)),{recursive:true});
    await fs.writeFile(file(name),payload(name));
  };
  let service,p;
  const extensions=ui.extensions;
  try {
    for(const profile of profiles) {
      const server=servers[profile]=await ftp();
      const box=boxes[profile]=server.sandbox;
      await box.mkdir(site(profile));
      configs[profile]={port:server.port,remotePath:site(profile),username:box.credentials.username,password:'secretStorage'};
    }
    configs.QA.ignore=['qa-only.txt'];
    configs.MANUAL.ssh={host:'127.0.0.1',port:servers.MANUAL.port,username:'fixture',privateKeyPath:file('named-credential.bin')};
    await fs.writeFile(file('patterns.txt'),'from-file.txt\n');
    const settings={name:'Local controls',protocol:'ftp',host:'127.0.0.1',port:servers.DEV.port,
      username:boxes.DEV.credentials.username,password:'secretStorage',remotePath:'/base',
      defaultProfile:'DEV',profiles:configs,ignore:['ignored.txt'],ignoreFile:file('patterns.txt'),
      keepalive:0,conflictCheck:false,useTempFile:false,uploadOnSave:false,watcher:{files:false},
      backup:{enabled:backup,versions:2,onDelete:true,location:'local',folder:'my-archive'}};
    ui.services=[];ui.errors=[];ui.warnings=[];
    service=new FileService(folder,folder,settings);
    ui.services.push(service);
    require('../../src/host').pathRelativeToWorkspace=name=>path.relative(folder,name);
    const saved=newConnection(settings.name,'c'.repeat(64),'DEV');
    const store=new FolderStore(privateRoot,folder,memento);
    store.state.connections.push(saved);
    p=new Project(service,store,saved,{canUse:()=>true,changed(){},legacyCredential:()=>false,
      secrets:{get:async key=>secrets.get(key)}},false);
    for(const profile of profiles) {
      const {targetId,host,port,username}=service.getConfig(profile);
      Object.assign(saved.targets[targetId],{aiAccess:'disabled',connectionMode:profile==='MANUAL'?'manual':'automatic',
        targetConfirmed:profile!=='PENDING'});
      const key=serviceSecretKey(targetId,JSON.stringify([0,host,port,username,'password']));
      secrets.set(key,boxes[profile].credentials.password);
    }
    activityStore.reset();
    initBackupCatalog(privateRoot);
    initRemoteBaselineStore(memento);
    const repository={rootUri:uri(''),ui:{selected:true},state:{}};
    ui.extensions={getExtension:id=>id==='vscode.git'?{exports:{getAPI:()=>({repositories:[repository]})}}:undefined};
    const logger=require('../../src/logger').default;
    logger.log=()=>{};
    const errors=[];
    jest.spyOn(logger,'error').mockImplementation(e=>errors.push(e?.code||e?.message||'unknown'));
    jest.spyOn(require('../../src/helper/error'),'reportError').mockImplementation(e=>errors.push(e.code||e.message));
    const hooks=jest.spyOn(require('../../src/modules/hooks'),'runHook');
    const reads=jest.spyOn(localFs,'get');
    const invoke=async (key,...names)=>{
      const [create,options]=commands[key];
      const Command=create({...options,name:options.id});
      const args=names.map(uri);
      const before=profiles.map(profile=>boxes[profile].operations.length);
      await new Command().run(args[0],args);
      if(report)observations.push({test:expect.getState().currentTestName,command:options.id,
        endpoints:profiles.map((profile,index)=>{
          const box=boxes[profile],actions=box.operations.slice(before[index]);
          return {profile,connections:box.connectionCount,commands:actions.length,
            changes:actions.filter(op=>['STOR','MKD','RNFR','RNTO','DELE','RMD'].includes(op.operation))};
        })});
    };
    const git=async changes=>{
      repository.state={indexChanges:changes.filter(c=>c.status<=4),workingTreeChanges:changes.filter(c=>c.status>4)};
      await invoke('git');
    };
    const operations=(profile,verb)=>boxes[profile].operations.filter(op=>op.operation===verb).map(op=>op.target);
    const clear=()=>{for(const box of Object.values(boxes))box.clearOperations();hooks.mockClear();reads.mockClear();};
    const stored=async (profile,names)=>{
      const remote=name=>site(profile)+'/'+name;
      expect(operations(profile,'STOR').sort()).toEqual(names.map(remote).sort());
      for(const name of names)expect((await boxes[profile].read(remote(name))).toString()).toBe(payload(name));
    };
    await run({folder,service,p,boxes,write,invoke,git,file,uri,operations,clear,stored,errors,hooks,reads});
    expect(p.profile).toBe('DEV');
    for(const profile of ['MANUAL','PENDING'])expect(boxes[profile].connectionCount).toBe(0);
  } finally {
    jest.restoreAllMocks();
    ui.extensions=extensions;ui.services=[];
    service?.dispose();
    await p?.journal.flush();
    await p?.folder.flush();
    await Promise.all(Object.values(servers).map(s=>s.close()));
    await fs.rm(folder,{recursive:true,force:true});
  }
}

const protectedFiles=[
  'private-state/fixture.bin','my-archive/version.bak','nested/.sftp-sync-ai/private.bin',
  'nested/.kent-tmp/sftp-conflicts/state.bin','nested/.git/fixture','nested/.env.local',
  'nested/sftp.json','nested/key.pem','named-credential.bin',
];
const change=(f,name,status=Status.UNTRACKED)=>({uri:f.uri(name),originalUri:f.uri(name),status});

test.each(['force','all','forceAll','git'])('T18 %s refuses protected selections before file reads, hooks and login',key=>
  using(async f=>{
    for(const name of protectedFiles)await f.write(name);
    const request=async names=>key==='git'?f.git(names.map(name=>change(f,name))):f.invoke(key,...names);
    await request(protectedFiles);
    expect(f.errors.filter(code=>code==='protected_path')).toHaveLength(protectedFiles.length*(key==='all'||key==='forceAll'?2:1));
    expect(f.hooks).not.toHaveBeenCalled();
    expect(f.reads).not.toHaveBeenCalled();
    for(const box of Object.values(f.boxes))expect(box.connectionCount).toBe(0);
    const name='allowed.txt';
    await f.write(name);
    await request([...protectedFiles,name]);
    const all=key==='all'||key==='forceAll';
    for(const profile of targets)await f.stored(profile,profile==='DEV'||all?[name]:[]);
    expect(f.hooks.mock.calls.filter(([kind])=>kind==='preUpload')).toHaveLength(all?2:1);
    expect(f.reads).toHaveBeenCalled();
  }));

test('T18 Git skips ignored additions, modifications and deletions but publishes allowed changes',()=>using(async f=>{
  for(const name of ['ignored.txt','from-file.txt','changed.txt','added.txt','deleted.txt'])await f.write(name);
  await f.git([change(f,'ignored.txt'),change(f,'from-file.txt',Status.INDEX_MODIFIED)]);
  expect(f.hooks).not.toHaveBeenCalled();
  expect(f.boxes.DEV.connectionCount).toBe(0);
  await f.invoke('force','ignored.txt','deleted.txt');
  await f.stored('DEV',['ignored.txt','deleted.txt']);
  f.clear();
  await f.git([change(f,'ignored.txt',Status.DELETED),change(f,'from-file.txt',Status.MODIFIED),
    change(f,'changed.txt',Status.MODIFIED),change(f,'added.txt',Status.INDEX_ADDED),change(f,'deleted.txt',Status.INDEX_DELETED)]);
  await f.stored('DEV',['added.txt','changed.txt']);
  expect(f.operations('DEV','DELE')).toEqual(['/dev/deleted.txt']);
  expect((await f.boxes.DEV.read('/dev/ignored.txt')).toString()).toBe(payload('ignored.txt'));
  expect(await f.boxes.DEV.exists('/dev/deleted.txt')).toBe(false);
  expect(f.errors).toEqual([]);
}));

test('T18 Git respects ignored paths in both directions of a rename',()=>using(async f=>{
  const rename=(from,to)=>({status:Status.INDEX_RENAMED,uri:f.uri(to),originalUri:f.uri(from),renameUri:f.uri(to)});
  const excluded=[rename('ignored.txt','new.txt'),rename('ordinary.txt','from-file.txt')];
  await f.git(excluded);
  expect(f.boxes.DEV.connectionCount).toBe(0);
  for(const name of ['ignored.txt','ordinary.txt']) {
    await f.write(name);
    await f.invoke('force',name);
  }
  await f.stored('DEV',['ignored.txt','ordinary.txt']);
  f.clear();
  await f.git(excluded);
  expect(f.boxes.DEV.operations).toEqual([]);
  expect({
    from:f.operations('DEV','RNFR'),to:f.operations('DEV','RNTO'),
    remaining:await f.boxes.DEV.exists('/dev/ignored.txt'),ordinary:await f.boxes.DEV.exists('/dev/ordinary.txt'),
    moved:await f.boxes.DEV.exists('/dev/new.txt')?(await f.boxes.DEV.read('/dev/new.txt')).toString():null,
  }).toEqual({from:[],to:[],remaining:true,ordinary:true,moved:null});
  f.errors.length=0;
  await f.git([rename('ordinary.txt','moved.txt')]);
  expect(f.errors).toEqual([]);
  expect(f.operations('DEV','RNFR')).toEqual(['/dev/ordinary.txt']);
  expect(f.operations('DEV','RNTO')).toEqual(['/dev/moved.txt']);
  expect((await f.boxes.DEV.read('/dev/moved.txt')).toString()).toBe(payload('ordinary.txt'));
}));

test('T18 Git refuses a protected deletion or either protected endpoint of a move',()=>using(async f=>{
  for(const name of protectedFiles) {
    const regular=f.uri('regular.txt'),protectedUri=f.uri(name);
    await f.git([
      change(f,name,Status.INDEX_DELETED),
      {status:Status.INDEX_RENAMED,uri:regular,originalUri:protectedUri,renameUri:regular},
      {status:Status.INDEX_RENAMED,uri:protectedUri,originalUri:regular,renameUri:protectedUri},
    ]);
  }
  expect(f.errors.filter(code=>code==='protected_path')).toHaveLength(protectedFiles.length*3);
  expect(f.boxes.DEV.connectionCount).toBe(0);
  expect(f.reads).not.toHaveBeenCalled();
}));

test('T18 Bitrix configuration paths remain blocked for AI and available to an explicit human selection',()=>using(async f=>{
  const names=['bitrix/.settings.php','bitrix/php_interface/dbconn.php'];
  for(const name of names) {
    await f.write(name);
    expect(()=>inScope({service:f.service,ai:true,signal:f.p.signal,check:f.p.guard()},
      ()=>f.p.config.assertCurrent(f.file(name)))).toThrow(expect.objectContaining({code:'protected_path'}));
  }
  expect(f.boxes.DEV.connectionCount).toBe(0);
  // Sequential requests isolate file permissions from competing creation
  // of the same missing parent directory.
  for(const name of names)await f.invoke('forceAll',name);
  expect(f.errors.filter(code=>!['target_required','session_required'].includes(code))).toEqual([]);
  for(const profile of targets)await f.stored(profile,names);
}));

test.each(['folder','forceAll'])('T18 %s does not send protected children of a selected folder',key=>using(async f=>{
  for(const name of ['keep/.env','keep/key.pem','keep/.sftp-sync-ai/state.bin'])await f.write(name);
  await f.invoke(key,'keep');
  for(const profile of targets) {
    await f.stored(profile,[]);
    expect(f.boxes[profile].operations.some(op=>/\.env|key\.pem|\.sftp-sync-ai/.test(op.target))).toBe(false);
  }
  expect(f.reads).not.toHaveBeenCalled();
  await f.write('clean/ok.txt');
  await f.invoke(key,'clean');
  for(const profile of targets)await f.stored(profile,['clean/ok.txt']);
}));

test('T18 T43 folder selections retain profile-specific ignore rules and Force can override user exclusions',()=>using(async f=>{
  const files=['common.txt','ignored.txt','from-file.txt','qa-only.txt'];
  for(const prefix of ['ordinary','forced'])for(const name of files)await f.write(prefix+'/'+name);
  await f.invoke('folder','ordinary');
  await f.stored('DEV',['ordinary/common.txt','ordinary/qa-only.txt']);
  await f.stored('QA',['ordinary/common.txt']);
  expect(f.errors).toEqual(expect.arrayContaining(['session_required','target_required']));
  f.clear();
  await f.invoke('forceAll','forced');
  for(const profile of targets)await f.stored(profile,files.map(name=>'forced/'+name));
}));

test('T18 T43 explicit single-file selection retains the original per-profile override of user exclusions',()=>using(async f=>{
  for(const name of ['ignored.txt','from-file.txt'])await f.write(name);
  await f.invoke('all','ignored.txt','from-file.txt');
  for(const profile of targets)await f.stored(profile,['ignored.txt','from-file.txt']);
}));

const selections=['forceAll','all'].flatMap(key=>['theme.txt','nested/theme.txt'].map(second=>[key,second]));
test.each(selections)('T44 one selection creates a shared parent per profile via %s for index.txt and %s',(key,second)=>using(async f=>{
  const names=['new-site/index.txt','new-site/'+second];
  for(const name of names)await f.write(name);
  for(const profile of targets)expect(await f.boxes[profile].exists(site(profile)+'/new-site')).toBe(false);
  await f.invoke(key,...names);
  expect({
    errors:f.errors.filter(code=>!['target_required','session_required'].includes(code)),
    stores:targets.map(profile=>f.operations(profile,'STOR').sort()),
  }).toEqual({errors:[],stores:targets.map(profile=>names.map(name=>site(profile)+'/'+name).sort())});
  for(const profile of targets) {
    // basic-ftp uses CWD plus relative MKD, and ensures every ancestor again
    // when it later opens a nested directory. Count only sibling creation.
    if(!second.includes('/')) {
      expect(f.operations(profile,'MKD').filter(target=>path.posix.basename(target)==='new-site')).toHaveLength(1);
    }
    await f.stored(profile,names);
  }
}));

test('T44 one selection shares missing parents for Git additions and moves without backups',()=>using(async f=>{
  const names=['group/one.txt','group/two.txt'];
  for(const name of names)await f.write(name);
  await f.git(names.map(name=>change(f,name,Status.INDEX_ADDED)));
  expect(f.errors).toEqual([]);
  await f.stored('DEV',names);
  expect(f.operations('DEV','MKD').filter(target=>path.posix.basename(target)==='group')).toHaveLength(1);
  f.clear();
  const dest=name=>'moved/'+path.posix.basename(name);
  await f.git(names.map(name=>({status:Status.INDEX_RENAMED,uri:f.uri(dest(name)),
    originalUri:f.uri(name),renameUri:f.uri(dest(name))})));
  expect(f.errors).toEqual([]);
  expect(f.operations('DEV','MKD').filter(target=>path.posix.basename(target)==='moved')).toHaveLength(1);
  expect(f.operations('DEV','RNTO').sort()).toEqual(names.map(name=>'/dev/'+dest(name)).sort());
  for(const name of names) {
    expect(await f.boxes.DEV.exists('/dev/'+name)).toBe(false);
    expect((await f.boxes.DEV.read('/dev/'+dest(name))).toString()).toBe(payload(name));
  }
},false));

test.each(['automatic','manual'])('T42 T43 Disconnect blocks %s commands without replay after an explicit login',mode=>
  using(async f=>{
    const names=['forced.txt','scm.txt','all.txt','later.txt'];
    for(const name of names)await f.write(name);
    f.p.policy.connectionMode=mode;
    const submit=async()=>{
      await f.invoke('force','forced.txt');
      await f.git([change(f,'scm.txt')]);
      await f.invoke('forceAll','all.txt');
    };
    if(mode==='manual') {
      await f.invoke('force','forced.txt');
      await f.git([change(f,'scm.txt')]);
      expect(f.boxes.DEV.connectionCount).toBe(0);
    }
    await f.p.disconnect();
    await submit();
    for(const box of Object.values(f.boxes))expect(box.connectionCount).toBe(0);
    expect(f.reads).not.toHaveBeenCalled();
    expect(f.hooks).not.toHaveBeenCalled();
    await f.p.explicit('files');
    await f.invoke('force','later.txt');
    await f.stored('DEV',['later.txt']);
    await f.stored('QA',[]);
    f.clear();
    await submit();
    await f.stored('DEV',names.slice(0,3));
    await f.stored('QA',['all.txt']);
  }));
