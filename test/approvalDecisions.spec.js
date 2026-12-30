const mockPanel=jest.fn();
jest.mock('vscode',()=>({window:{createWebviewPanel:mockPanel},ViewColumn:{Active:1}}));
const {askApproval}=require('../src/mcp/approval');

function panel(){
  let disposed,listener;
  return {active:true,
    webview:{onDidReceiveMessage:callback=>{listener=callback;},html:''},
    onDidDispose:callback=>{disposed=callback;},
    decide(decision){
      const token=/nonce="([0-9a-f]{32})"/.exec(this.webview.html)[1];
      listener({token,decision});
    },
    dispose:jest.fn(()=>disposed?.()),
  };
}
afterEach(()=>{mockPanel.mockReset();jest.useRealTimers();});

test.each(['abort','reject','close','timeout','run'])('approval has an unambiguous %s result with synchronous disposal',async mode=>{
  jest.useFakeTimers();
  const controller=new AbortController();
  const current=panel();
  mockPanel.mockReturnValue(current);
  const result=askApproval('live','One request','Review <server> display',controller.signal);
  expect(current.webview.html).toContain('&lt;server&gt;');
  expect(current.webview.html).toContain('id="reject" autofocus');
  if(mode==='abort')controller.abort();
  else if(mode==='timeout')jest.advanceTimersByTime(300000);
  else if(mode==='close')current.dispose();
  else current.decide(mode);
  if(mode==='run')await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toMatchObject({
    code:mode==='abort'?'cancelled':mode==='timeout'?'approval_expired':'approval_rejected',
    status:mode==='abort'?'cancelled':'denied',
  });
  expect(current.dispose).toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

test('abort during review panel construction cannot leave a decision pending',async()=>{
  const controller=new AbortController();
  const current=panel();
  mockPanel.mockImplementation(()=>{ controller.abort();return current; });
  await expect(askApproval('live','One request','Review',controller.signal)).rejects.toMatchObject({status:'cancelled'});
  expect(current.dispose).toHaveBeenCalled();
});
