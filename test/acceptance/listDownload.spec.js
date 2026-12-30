'use strict';
// Real Local commands and FTP on loopback. Only the picker and editor are
// simulated. Save or switch while a chosen row is still being processed.
const fs=require('node:fs/promises');
const {scenario,ui}=require('./networkLifecycle.fixture');
const host=require('../../src/host');
const {activityStore}=require('../../src/modules/activity');
const commands=[
  ['List',require('../../src/commands/commandList').default],
  ['List All',require('../../src/commands/commandListAll').default],
  ['Active Folder',require('../../src/commands/commandListActiveFolder').default],
];
const select=(rows,label)=>{
  const choice=rows.find(item=>item.label===label);
  expect(choice).toBeDefined();
  return choice;
};
afterEach(()=>{
  jest.restoreAllMocks();
  delete host.getActiveTextEditor;
  delete host.showTextDocument;
  activityStore.reset();
});

describe.each(commands)('T41 T44 Local %s',(name,command)=>{
  test.each(['picker','stream'])('T47 revoking only AI access during %s leaves a personal download active',async phase=>{
    await scenario({},async f=>{
      const file='chosen.txt',uri=await f.write(file,'local');
      await f.box.seed('/site/'+file,'service version');
      const remote=await f.connect();
      const revision=f.service.id;
      const read=remote.get.bind(remote);
      host.getActiveTextEditor=()=>({document:{uri}});
      host.showTextDocument=jest.fn();
      jest.spyOn(ui.window,'showQuickPick').mockImplementation(async rows=>{
        if(phase==='picker')await f.p.revoke();
        return select(rows,file);
      });
      jest.spyOn(remote,'get').mockImplementation(async(...args)=>{
        if(phase==='stream')await f.p.revoke();
        return read(...args);
      });
      await command.handleCommand();
      expect(f.p.state()).toBe('revoked');
      expect(f.service.id).toBe(revision);
      expect(f.count('RETR')).toBe(1);
      expect(f.p.journal.entries()).toMatchObject([{status:'completed'}]);
      expect(await fs.readFile(f.file(file),'utf8')).toBe('service version');
      expect(host.showTextDocument).toHaveBeenCalledTimes(1);
    });
  });

  test('selecting a folder downloads its children without opening a text document',async()=>{
    await scenario({},async f=>{
      await f.connect();
      const uri=await f.write('active.txt','unchanged');
      await f.box.seed('/site/folder/chosen.txt','folder content');
      host.getActiveTextEditor=()=>({document:{uri}});
      host.showTextDocument=jest.fn();
      const choices=['folder/','.'];
      jest.spyOn(ui.window,'showQuickPick').mockImplementation(async rows=>select(rows,choices.shift()));
      await command.handleCommand();
      expect(choices).toHaveLength(0);
      expect(f.count('RETR')).toBe(1);
      expect(await fs.readFile(f.file('folder/chosen.txt'),'utf8')).toBe('folder content');
      expect(host.showTextDocument).not.toHaveBeenCalled();
    });
  });

  test.each(['stable','saved','switch','switch back','file session lost','type changed'])('%s while a file is selected',async phase=>{
    await scenario({profiles:{PROD:{remotePath:'/prod'}}},async f=>{
      const file='selected.txt',target='/site/'+file;
      const uri=await f.write(file,'local original');
      await f.box.seed(target,'site selection');
      await f.box.mkdir('/prod');
      await f.box.seed('/prod/'+file,'other profile');
      host.getActiveTextEditor=()=>({document:{uri}});
      host.showTextDocument=jest.fn();
      const remote=await f.connect();
      let picked=false,checked=false;
      const stat=remote.lstat.bind(remote);
      jest.spyOn(remote,'lstat').mockImplementation(async path=>{
        if(picked&&!checked&&path===target){
          checked=true;
          if(phase==='saved')await f.write(file,'independent save');
          if(phase==='type changed'){
            await fs.unlink(f.box.assertAllowed(target));
            await f.box.mkdir(target);
          }
        }
        return stat(path);
      });
      jest.spyOn(ui.window,'showQuickPick').mockImplementation(async rows=>{
        if(!rows.some(row=>row.label===file))return select(rows,'Network fixture');
        picked=true;
        if(phase.startsWith('switch')){
          await f.p.switchProfile('PROD',false);
          if(phase==='switch back')await f.p.switchProfile(null,false);
        }
        // A separate SSH session may keep the project generation alive.
        if(phase==='file session lost')f.service.renewTreeIdentity();
        return select(rows,file);
      });
      const request=command.handleCommand();
      if(phase==='stable')await request;
      else if(phase==='saved')await expect(request).rejects.toMatchObject({code:'conflict'});
      else if(phase==='type changed')await expect(request).rejects.toMatchObject({code:'source_changed'});
      else await expect(request).rejects.toMatchObject({code:'session_revoked'});
      expect(picked).toBe(true);
      expect(checked).toBe(!phase.startsWith('switch')&&phase!=='file session lost');
      expect(await fs.readFile(f.file(file),'utf8')).toBe(
        phase==='stable'?'site selection':phase==='saved'?'independent save':'local original');
      expect(f.count('RETR')).toBe(phase==='stable'?1:0);
      expect(f.count('STOR','DELE')).toBe(0);
      expect(host.showTextDocument).toHaveBeenCalledTimes(phase==='stable'?1:0);
    });
  });
});

describe.each(commands.slice(0,2))('T43 explicit selection in %s',(_name,command)=>{
  test.each([['.','/site'],['','.'],['..','/site'],['','@root']])(
    'name "%s" at "%s" never implies approval to download the whole folder',async(name,remotePath)=>{
      await scenario({name,remotePath},async f=>{
        const file='untouched.txt';
        await f.write(file,'original');
        await f.box.seed((remotePath==='.'?'':remotePath)+'/'+file,'server version');
        await f.connect();
        const pick=jest.spyOn(ui.window,'showQuickPick').mockResolvedValue(undefined);
        await command.handleCommand();
        expect(pick).toHaveBeenCalledTimes(1);
        expect(pick.mock.calls[0][0].some(row=>row.label===file)).toBe(true);
        expect(f.count('RETR','STOR','DELE')).toBe(0);
        expect(await fs.readFile(f.file(file),'utf8')).toBe('original');
      });
    });
});

test('T43 browsing back to the same remote path on a different service keeps the file on the selected site',async()=>{
  await scenario({},a=>scenario({},async b=>{
    const file='same.txt';
    await a.connect();
    await b.connect();
    host.showTextDocument=jest.fn();
    for(const f of [a,b])await f.write(file,'original');
    await a.box.seed('/site/'+file,'first server');
    await b.box.seed('/site/'+file,'second server');
    const choices=[0,'..',1,file];
    jest.spyOn(ui.window,'showQuickPick').mockImplementation(async rows=>{
      const choice=choices.shift();
      if(typeof choice==='number'){
        expect(new Set(rows.map(row=>row.description)).size).toBe(2);
        for(const row of rows){
          const owner=[a,b][row.value.index];
          expect(row.description).toContain('127.0.0.1:'+owner.server.port);
          expect(row.detail).toContain(owner.service.workspace);
        }
      }
      return typeof choice==='number'?rows.find(row=>row.value.index===choice):select(rows,choice);
    });
    await commands[0][1].handleCommand();
    expect(choices).toHaveLength(0);
    expect(a.count('RETR')).toBe(0);
    expect(b.count('RETR')).toBe(1);
    expect(await fs.readFile(a.file(file),'utf8')).toBe('original');
    expect(await fs.readFile(b.file(file),'utf8')).toBe('second server');
  }));
});
