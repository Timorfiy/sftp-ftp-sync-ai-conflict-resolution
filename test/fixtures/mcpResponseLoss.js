'use strict';
// A single busy SDK client is waiting on this disposable transport. Discard
// the first delivery at its receiving boundary, without touching the actual
// server job. The SDK's own timeout and cancellation notification still run.
async function loseFirstReply(transport,send,timeout=1800) {
  const receive=transport.onmessage;
  let observed;
  transport.onmessage=function(message,...rest){
    const value=message?.result?.structuredContent;
    if(!observed && value){
      observed={status:value.status,code:value.error?.code,terminal:value.terminal,operationId:value.operationId};
      return;
    }
    return receive.call(this,message,...rest);
  };
  try {
    await expect(send({timeout})).rejects.toMatchObject({code:-32001});
    expect(observed).toBeDefined();
    return observed;
  } finally {transport.onmessage=receive;}
}
module.exports={loseFirstReply};
