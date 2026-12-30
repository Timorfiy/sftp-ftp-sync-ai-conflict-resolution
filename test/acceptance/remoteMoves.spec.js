'use strict';
jest.mock('vscode',()=>require('./remoteTransfers.fixture').makeUi());
jest.mock('../../src/modules/serviceManager',()=>({getAllFileService:()=>[]}));
jest.mock('../../src/remote/files',()=>({remoteFiles:jest.fn()}));
const ui=require('vscode');
const {makeFixture}=require('./remoteTransfers.fixture');
const {moveRemoteFiles}=require('../../src/remote/fileActions');
const {remoteFiles}=require('../../src/remote/files');
let f,stat,move,decide;

beforeEach(async()=>{
  f=await makeFixture(ui);
  f.project.active=true;
  stat=jest.fn(async(file,hash)=>hash?{type:'file',revision:'original-'+file}:undefined);
  move=jest.fn();
  remoteFiles.mockClear().mockReturnValue({stat,move});
  decide=jest.spyOn(ui.window,'showWarningMessage').mockImplementation(async(_message,options)=>options?.modal?'Move':undefined);
});
afterEach(async()=>{jest.restoreAllMocks();await f.dispose();});
const drop=(...files)=>moveRemoteFiles(f.project,f.docs,files,'archive');

test('duplicate basenames and files already in this folder require no network actions',async()=>{
  await drop('archive/a.jpg');
  expect(decide).not.toHaveBeenCalled();
  await drop('first/a.jpg','second/a.jpg');
  expect(remoteFiles).not.toHaveBeenCalled();
  expect(decide).toHaveBeenCalledTimes(1);
  expect(decide.mock.calls[0][0]).toContain('one file');
});

test('a later missing source stops the batch before confirmation and before the first move',async()=>{
  stat.mockImplementation(async file=>file==='a.jpg'?{type:'file',revision:'A'}:undefined);
  await drop('a.jpg','b.jpg');
  expect(decide.mock.calls.some(([,options])=>options?.modal)).toBe(false);
  expect(move).not.toHaveBeenCalled();
  expect(f.journal.entries()).toEqual([]);
});

test('both case-sensitive versions precede one decision, and a new generation invalidates it',async()=>{
  const seen=[];
  decide.mockImplementation(async(_message,options)=>{
    if(options?.modal) {
      seen.push(...stat.mock.calls.filter(([,hash])=>hash).map(([name])=>name));
      ++f.project.generation;
      return 'Move';
    }
  });
  await drop('A.jpg','a.jpg');
  expect(seen).toEqual(['A.jpg','a.jpg']);
  expect(move).not.toHaveBeenCalled();
  expect(f.journal.entries()).toEqual([]);
});
