import { StringDecoder } from 'string_decoder';
import { stripVTControlCharacters } from 'util';
import type SSHClient from '../core/remote-client/sshClient';
import { redactOutput } from '../security/redaction';
import { closeShell } from './shell';
import { TerminalOutput } from './terminalOutput';

export interface CommandResult {
  exitCode?: number;
  signal?: string;
  stopped?: 'timeout' | 'interrupted' | 'lost';
  stdout: string;
  stderr: string;
  truncated: boolean;
}

interface Conditions {
  signal: AbortSignal;
  check(): void;
  timeoutSeconds: number;
  maxOutputBytes: number;
}

function utf8(bytes: Buffer) {
  // Do not turn a cut through the last character into a replacement character.
  return new StringDecoder('utf8').write(bytes);
}

/** Keep at most one shared budget of output. Always drain both SSH streams. */
class Output {
  private used = 0;
  private streams = {
    stdout: {bytes:Buffer.alloc(0), length:0, clipped:false},
    stderr: {bytes:Buffer.alloc(0), length:0, clipped:false},
  };
  constructor(private limit: number) {}
  push(name: 'stdout' | 'stderr', chunk: Buffer) {
    const target = this.streams[name];
    const count = Math.min(chunk.length, this.limit - this.used);
    if (count < chunk.length) target.clipped = true;
    if (!count) return;
    if (!target.bytes.length) target.bytes = Buffer.allocUnsafe(this.limit - this.used);
    chunk.copy(target.bytes, target.length, 0, count);
    target.length += count;
    this.used += count;
  }

  finish(interrupted: boolean) {
    let truncated = interrupted;
    let remaining = this.limit;
    const take = (key: 'stdout' | 'stderr') => {
      const {bytes,length,clipped} = this.streams[key];
      const raw = bytes.subarray(0,length);
      // The first pass protects literal matches, the second also protects
      // credentials split by formatting inserted by the remote program.
      const literal = redactOutput(utf8(raw),clipped || interrupted);
      raw.fill(0);
      const screen = new TerminalOutput().write(Buffer.from(literal));
      const plain = stripVTControlCharacters(screen).replace(/\r\n?/g, '\n')
        .replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu,'');
      const clean = Buffer.from(redactOutput(plain,clipped || interrupted));
      if (clipped || clean.length > remaining) truncated = true;
      const text = utf8(clean.subarray(0,remaining));
      remaining -= Buffer.byteLength(text);
      return text;
    };
    return {stdout:take('stdout'), stderr:take('stderr'), truncated};
  }
}

/**
 * The caller marks a possible send before crossing this boundary. A channel
 * close only ends observation. It is not proof the process exited or stopped.
 */
export function runChannel(client: SSHClient, command: string, options: Conditions): Promise<CommandResult> {
  const {signal} = options;
  options.check();
  return new Promise((resolve,reject) => {
    const output = new Output(options.maxOutputBytes);
    let channel: any;
    let settled = false;
    let exitCode: number | undefined;
    let exitSignal: string | undefined;
    let stopped: CommandResult['stopped'];
    const timeout = setTimeout(() => stop('timeout'), options.timeoutSeconds * 1000);
    const stdout = (chunk: Buffer) => output.push('stdout',chunk);
    const stderr = (chunk: Buffer) => output.push('stderr',chunk);
    const interrupt = () => stop('interrupted');
    const lost = () => stop('lost');
    function record(code?: number, name?: string) {
      if (Number.isSafeInteger(code) && code! >= 0) exitCode = code;
      if (typeof name === 'string' && /^[A-Z0-9]{1,16}$/.test(name)) exitSignal = name;
    }
    function cleanup() {
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', interrupt);
      channel?.removeListener('data',stdout);
      channel?.stderr.removeListener('data',stderr);
      channel?.removeListener('exit',record);
      channel?.removeListener('error',lost);
      channel?.removeListener('close',finish);
    }
    function finish(code?: number, name?: string) {
      if (settled) return;
      record(code,name);
      cleanup();
      resolve({...output.finish(!!stopped), exitCode, signal:exitSignal, stopped});
    }
    function stop(reason: CommandResult['stopped']) {
      if (settled || stopped) return;
      if (exitCode === undefined && !exitSignal) stopped = reason;
      if (channel) {
        try {
          if (stopped && stopped !== 'lost') channel.signal('TERM');
        } catch { /* The server may reject signal requests. */ }
        try { closeShell(channel); } catch { /* Channel already gone. */ }
      }
      finish();
    }
    function denied(error: unknown) {
      if (settled) return;
      cleanup();
      reject(error);
    }
    signal.addEventListener('abort', interrupt, {once:true});
    const check = () => {
      options.check();
      if (settled || signal.aborted) throw new Error('SSH operation interrupted.');
    };
    try {
      check();
      client.exec(command,check).then(opened => {
        if (settled) { closeShell(opened); return; }
        channel = opened;
        channel.on('data', stdout);
        channel.stderr.on('data',stderr);
        channel.once('exit',record).once('error',lost).once('close',finish);
        channel.end(); // exec has no interactive stdin or PTY
      }).catch(denied);
    } catch (error) { denied(error); }
  });
}
