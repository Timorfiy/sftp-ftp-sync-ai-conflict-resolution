'use strict';
const fs=require('node:fs/promises');
const {scenario,ui}=require('./networkLifecycle.fixture');
const host=require('../../src/host');
const {selectContext}=require('../../src/commands/shared');
const {handleCtxFromUri,allHandleCtxFromUri}=require('../../src/fileHandlers/createFileHandler');
const {createFileCommand}=jest.requireActual('../../src/commands/abstract/createCommand');
const {activityStore}=require('../../src/modules/activity');
const commands=['UploadProject','DownloadProject','UploadProjectToAllProfiles',
  'SyncLocalToRemote','SyncRemoteToLocal','SyncBothDirections'];
const current={profiles:{DEV:{remotePath:'/site'},PROD:{remotePath:'/prod'}}};
const mixed=run=>scenario(current,a=>scenario({},b=>scenario({mode:'sftp',remote:true},other=>run(a,b,other))));
const definition=name=>require('../../src/commands/'+(name.endsWith('AllProfiles')?'fileMultiCommand':'fileCommand')+name).default;
beforeEach(()=>{host.getActiveTextEditor=()=>undefined;});
afterEach(()=>{
  delete host.getActiveTextEditor;
  delete ui.window.showInputBox;
  ui.decide=undefined;
  jest.restoreAllMocks();
  activityStore.reset();
});

test.each(['CreateFile','CreateFolder'].flatMap(kind=>['stable','switch','reconnect','cancel'].map(phase=>[kind,phase])))(
  'T41 %s preserves the selected service during name input, %s',async(kind,phase)=>{
    await scenario(current,async f=>{
      await f.connect();
      const command=definition(kind),name='entry #1%25';
      const directory=await command.getFileTarget(f.uri(''));
      const ctx=handleCtxFromUri(directory);
      ui.window.showInputBox=async()=>{
        if(phase==='switch')await f.p.switchProfile('PROD',false);
        if(phase==='reconnect')f.service.renewTreeIdentity();
        return phase==='cancel'?undefined:name;
      };
      f.box.clearOperations();
      const request=command.handleFile(ctx);
      if(phase==='stable'||phase==='cancel')await request;
      else await expect(request).rejects.toMatchObject({code:'session_revoked'});
      expect(await f.box.exists('/site/'+name)).toBe(phase==='stable');
      expect(await f.box.exists('/prod/'+name)).toBe(false);
      if(phase==='stable')expect((await f.box.stat('/site/'+name)).isDirectory()).toBe(kind==='CreateFolder');
      else expect(f.count('STOR','MKD')).toBe(0);
    });
  });

test('T41 changing only the file connection while confirming sync invalidates the old decision',async()=>{
  await scenario({},async f=>{
    await f.connect();
    f.box.clearOperations();
    await f.write('keep.txt','not transferred');
    ui.decide=(_message,_details,buttons)=>{
      f.service.renewTreeIdentity();
      return buttons[0];
    };
    const sync=definition('SyncLocalToRemote');
    await expect(sync.handleFile(handleCtxFromUri(f.uri('')))).rejects.toMatchObject({code:'session_revoked'});
    expect(f.count('STOR','LIST','DELE','RETR')).toBe(0);
  });
});

test.each(commands)('T41 T43 %s retains the selected Local service and rejects stale choices',async name=>{
  await mixed(async(a,b,other)=>{
    expect(other.p.isRemote).toBe(true);
    const resolve=name.endsWith('AllProfiles')?allHandleCtxFromUri:handleCtxFromUri;
    const command=definition(name);
    const pick=jest.spyOn(ui.window,'showQuickPick');
    for(const phase of ['stable','cancel','switch','switch back','file session lost']){
      pick.mockImplementationOnce(async rows=>{
        expect(rows).toHaveLength(2);
        const row=rows.find(item=>item.detail.includes(a.folder));
        expect(row.description).toContain('127.0.0.1:'+a.server.port);
        expect(rows.every(item=>!item.detail.includes(other.folder))).toBe(true);
        if(phase==='cancel')return;
        if(phase.startsWith('switch'))await a.p.switchProfile('PROD',false);
        if(phase==='switch back')await a.p.switchProfile(null,false);
        if(phase==='file session lost')a.service.renewTreeIdentity();
        return row;
      });
      const target=await command.getFileTarget();
      if(phase==='stable'){
        const contexts=[].concat(resolve(target));
        expect(contexts).toHaveLength(name.endsWith('AllProfiles')?2:1);
        expect(contexts.every(item=>item.fileService===a.service)).toBe(true);
      }else if(phase==='cancel')expect(target).toBeUndefined();
      else expect(()=>resolve(target)).toThrow(expect.objectContaining({code:'session_revoked'}));
      if(phase==='switch')await a.p.switchProfile(null,false);
    }
    expect(pick).toHaveBeenCalledTimes(5);
    expect([a,b,other].map(f=>f.box.connectionCount)).toEqual([0,0,0]);
  });
});

test.each(['UploadProject','DownloadProject'])('T43 %s changes only the chosen folder on loopback FTP',async name=>{
  await mixed(async(a,b,other)=>{
    const upload=name==='UploadProject',file='chosen.txt';
    await a.connect();
    await b.connect();
    for(const f of [a,b]){
      await f.write(file,'previous local');
      await f.box.seed('/site/'+file,'previous server');
    }
    jest.spyOn(ui.window,'showQuickPick').mockImplementation(async rows=>rows.find(row=>row.detail.includes(b.folder)));
    const Command=createFileCommand({...definition(name),name});
    await new Command().run();
    expect(a.count('STOR','RETR')).toBe(0);
    expect(b.count('STOR','RETR')).toBe(1);
    expect(other.box.connectionCount).toBe(0);
    expect(await fs.readFile(a.file(file),'utf8')).toBe('previous local');
    expect((await a.box.read('/site/'+file)).toString()).toBe('previous server');
    expect(await fs.readFile(b.file(file),'utf8')).toBe(upload?'previous local':'previous server');
    expect((await b.box.read('/site/'+file)).toString()).toBe(upload?'previous local':'previous server');
  });
});

test('T43 only one eligible Local needs no picker and a virtual document cannot start Local Sync',async()=>{
  await scenario({mode:'sftp',remote:true},async remote=>{
    const pick=jest.spyOn(ui.window,'showQuickPick');
    expect(await selectContext()).toBeUndefined();
    await scenario({},async local=>{
      expect(handleCtxFromUri(await selectContext()).fileService).toBe(local.service);
      const uri={scheme:'sftp-sync-remote',fsPath:local.file('inactive.txt')};
      host.getActiveTextEditor=()=>({document:{uri}});
      expect(()=>handleCtxFromUri(uri)).toThrow(expect.objectContaining({code:'wrong_connection'}));
      for(const name of commands.filter(n=>n.startsWith('Sync')))expect(await definition(name).getFileTarget()).toBeUndefined();
      expect(local.box.connectionCount).toBe(0);
    });
    expect(pick).not.toHaveBeenCalled();
    expect(remote.box.connectionCount).toBe(0);
  });
});
