'use strict';
jest.mock('vscode',()=>({
  workspace:{isTrusted:true,getConfiguration:()=>({get:()=>true})},
  window:{showQuickPick:jest.fn(),showWarningMessage:jest.fn(),showInputBox:jest.fn(),showInformationMessage:jest.fn()},
}));
const vscode=require('vscode');
const {defaultPolicy,policySchema}=require('../../src/access/state');
const {manageSshActions}=require('../../src/ssh/commands');
const {Dismissed}=require('../../src/access/choices');
const {window}=vscode;
const choose=key=>window.showQuickPick.mockImplementationOnce(async items=>items.find(row=>row.value===key));
const accept=()=>window.showWarningMessage.mockImplementationOnce(async (_heading,_detail,button)=>button);
const input=value=>window.showInputBox.mockImplementationOnce(async options=>{
  expect(options.validateInput(value)).toBeUndefined();
  return value;
});
let p;
beforeEach(()=>{
  jest.resetAllMocks();
  p={
    generation:1, active:true, label:'Site', environment:'PROD',
    sshOptions:{host:'synthetic.test',port:2222,username:'lab'},policy:defaultPolicy(false,false),
    changePolicy:jest.fn(async policy=>{p.policy=policySchema.parse(policy);}),
  };
});

test('T40 explicit Full Access on PROD lists the risks and leaves other services alone',async()=>{
  choose('mode');choose('fullAccess');accept();
  await manageSshActions(p);
  expect(window.showQuickPick.mock.calls[1][0][0].value).toBe('askEveryTime');
  expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
  const detail=window.showWarningMessage.mock.calls[0][1].detail;
  expect(detail).toContain('PROD');
  expect(detail).toContain('lab@synthetic.test:2222');
  expect(detail).toContain('backups');
  expect(detail).toContain('databases');
  expect(p.policy.sshCommands).toBe('fullAccess');
  expect(p.policy.autoServices).toBe(false);
  expect(p.policy.files).toEqual([]);
});

test('T16 a programmatic invocation, dismissed decision or switched profile cannot apply Full Access',async()=>{
  await expect(manageSshActions(p)).rejects.toBeInstanceOf(Dismissed);
  choose('mode');choose('fullAccess');
  await expect(manageSshActions(p)).rejects.toBeInstanceOf(Dismissed);
  choose('mode');choose('fullAccess');
  window.showWarningMessage.mockImplementationOnce(async (_heading,_detail,button)=>{p.generation++;return button;});
  await expect(manageSshActions(p)).rejects.toMatchObject({code:'session_revoked'});
  expect(p.changePolicy).not.toHaveBeenCalled();
  expect(p.policy.sshCommands).toBe('disabled');
});

test('T26 owner configures a typed custom action, withdrawal also removes its effective approvals',async()=>{
  choose('edit');choose('literal');choose('integer');choose('choice');choose('done');
  for(const value of ['custom.format','/usr/bin/printf','%d %s','count','1','10','item','foo,bar','','512','15'])input(value);
  accept();
  await manageSshActions(p);
  expect(p.policy.customActions).toEqual([{
    id:'custom.format',program:'/usr/bin/printf',arguments:['%d %s',
      {name:'count',type:'integer',minimum:1,maximum:10},{name:'item',type:'choice',values:['foo','bar']}],
    maxOutputBytes:512,timeoutSeconds:15,
  }]);
  p.policy.actions['custom.format']='a'.repeat(64);
  p.policy.actionPins['custom.format']='b'.repeat(64);
  choose('remove');choose('custom.format');accept();
  await manageSshActions(p);
  expect(p.policy.customActions).toEqual([]);
  expect(p.policy.actions).toEqual({});
  expect(p.policy.actionPins).toEqual({});
});

test('T03 Automatic Server Access is a separate explicit choice',async()=>{
  choose('automatic');choose('on');accept();
  await manageSshActions(p);
  expect(p.policy.autoServices).toBe(true);
  expect(p.policy.sshCommands).toBe('disabled');
  expect(p.policy.aiAccess).toBeUndefined();
});
