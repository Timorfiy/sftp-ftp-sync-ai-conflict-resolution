'use strict';
const {EventEmitter} = require('node:events');
jest.mock('vscode', () => {
  class Event {
    constructor() { this.listeners = new Set(); }
    event = listener => this.listeners.add(listener);
    fire(data) { for(const callback of this.listeners)callback(data); }
    dispose() { this.listeners.clear(); }
  }
  return {
    EventEmitter:Event,
    window:{
      createTerminal:jest.fn(options=>({...options,show:jest.fn()})),
      showWarningMessage:jest.fn(),
    },
  };
});
const vscode = require('vscode');
const {openTerminal} = require('../../src/ssh/terminal');

function shell(ok = true) {
  const ch = new EventEmitter();
  ch.resume = jest.fn();
  ch.pause = jest.fn();
  ch.close = jest.fn(()=>ch.emit('close'));
  ch.setWindow = jest.fn();
  ch.write = jest.fn(text=>{
    const token = /\\036([0-9a-f]{32})1/.exec(text);
    if (!token) return;
    const bytes = Buffer.from('\x1e'+token[1]+(ok?'1':'0')+'ввод');
    queueMicrotask(()=>{
      ch.emit('data',bytes.subarray(0,6));
      ch.emit('data',bytes.subarray(6));
    });
  });
  return ch;
}

afterEach(()=>jest.clearAllMocks());

test('T08 terminal uses one transient pseudoterminal and forwards resize and raw input to its own shell',async()=>{
  const ch = shell();
  const client = {shell:jest.fn(async()=>ch)};
  const finished = jest.fn();
  const term = await openTerminal(client,'Project · DEV','/directory',finished);
  expect(term.name).toBe('Project · DEV');
  expect(term.isTransient).toBe(true);
  expect(term.show).toHaveBeenCalledTimes(1);
  const write = jest.fn(),closed = jest.fn();
  term.pty.onDidWrite(write);
  term.pty.onDidClose(closed);
  term.pty.open({columns:80,rows:24});
  term.pty.setDimensions({columns:128,rows:42});
  term.pty.handleInput('я\x1b[A\x03\x04');
  expect(ch.setWindow).toHaveBeenNthCalledWith(1,24,80,0,0);
  expect(ch.setWindow).toHaveBeenNthCalledWith(2,42,128,0,0);
  expect(ch.write).toHaveBeenLastCalledWith('я\x1b[A\x03\x04');
  ch.emit('data',Buffer.from('\x1b]52;x;'));
  ch.emit('data',Buffer.from('data\x07ok'));
  expect(write.mock.calls).toEqual([['ввод'],['ok']]);
  term.pty.close();
  term.pty.close();
  term.pty.handleInput('x');
  expect(ch.write).toHaveBeenCalledTimes(2);
  expect(ch.close).toHaveBeenCalledTimes(1);
  expect(finished).toHaveBeenCalledTimes(1);
  expect(closed).toHaveBeenCalledTimes(1);
});

test('T07 an unavailable directory offers a default shell and opens it only after an explicit choice',async()=>{
  const first = shell(false),second=shell();
  const client = {shell:jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)};
  vscode.window.showWarningMessage.mockResolvedValueOnce('Open Home Directory');
  const term = await openTerminal(client,'Site · DEV','/missing',jest.fn());
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
  expect(vscode.window.showWarningMessage.mock.calls[0][1].detail).toContain('/missing');
  expect(client.shell).toHaveBeenCalledTimes(2);
  expect(second.write).not.toHaveBeenCalled();
  term.pty.close();
  expect(second.close).toHaveBeenCalledTimes(1);
});

test('T07 a multiline shell path cannot inject input and cancellation closes the channel',async()=>{
  const ch = shell();
  const client = {shell:jest.fn(async()=>ch)};
  vscode.window.showWarningMessage.mockResolvedValueOnce(undefined);
  await expect(openTerminal(client,'Site','/folder\nnext',jest.fn())).rejects.toThrow('cancelled');
  expect(ch.write).not.toHaveBeenCalled();
  expect(ch.close).toHaveBeenCalledTimes(1);
  expect(vscode.window.createTerminal).not.toHaveBeenCalled();
});
