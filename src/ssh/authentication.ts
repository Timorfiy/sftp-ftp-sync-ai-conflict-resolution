import { readFile } from 'fs/promises';
import { homedir } from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { performance } from 'perf_hooks';
import { Duplex } from 'stream';
import { Config, ConnectOption, ErrorCode, SecretRequest } from '../core/remote-client/remoteClient';
import CustomError from '../core/customError';
import { TypedFailure } from '../errors/actionable';

export const disconnected = () =>
  Object.assign(new Error('SSH connection closed.'), {code: 'ssh_disconnected'});
export const connectionTimeout = () =>
  Object.assign(new Error('SSH connection timed out.'), {code: 'ssh_timeout'});

function invalid(message: string) {
  return new TypedFailure('configuration.invalid', message, {openConfig: true});
}

export function endpoint(option: ConnectOption) {
  const {host, username, port = 22} = option;
  if (typeof host !== 'string' || typeof username !== 'string' ||
      !host || !username || /\p{Cc}/u.test(host + username) ||
      !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw invalid('SSH requires a valid host, username and port for every hop.');
  }
  return {host, username, port};
}

function secret(value: unknown): string | undefined {
  return typeof value === 'string' && value !== 'prompt' && value !== 'secretStorage'
    ? value : undefined;
}

export function hasAuth(option: ConnectOption) {
  return secret(option.password) !== undefined || !!option.agent || !!option.privateKeyPath ||
    !!option.privateKey || option.interactiveAuth === true ||
    (Array.isArray(option.interactiveAuth) && option.interactiveAuth.length > 0);
}

function agentSocket(agent: string | undefined) {
  if (!agent) return;
  if (typeof agent !== 'string') throw invalid('Invalid SSH agent setting.');
  if (!agent.startsWith('$')) return agent;
  const socket = process.env[agent.slice(1)];
  if (!socket) throw invalid('The selected SSH agent is unavailable.');
  return socket;
}

async function localKey(option: ConnectOption, signal: AbortSignal) {
  const key = option.privateKeyPath;
  if (!key) return option.privateKey;
  const location = /^~[/\\]/.test(key)
    ? path.resolve(homedir(), key.slice(2))
    : path.resolve(option.workspace || '.', key);
  try {
    return await readFile(location, {encoding: 'utf8', signal});
  } catch {
    if (signal.aborted) throw disconnected();
    throw invalid('Cannot read the configured private key. Use a local key for each SSH hop.');
  }
}

function algorithms(value: ConnectOption['algorithms']) {
  if (!value) return undefined;
  const allowed: Record<string, unknown> = {};
  for (const name of ['kex', 'serverHostKey', 'cipher', 'hmac', 'compress']) {
    const list = value[name];
    if (list === undefined) continue;
    if (Array.isArray(list) && list.every(x => typeof x === 'string')) {
      allowed[name] = [...list];
      continue;
    }
    if (!list || typeof list !== 'object') throw invalid('Invalid SSH algorithm list.');
    const settings: Record<string,string[]> = {};
    for (const key of ['append', 'prepend', 'remove']) {
      const entries = list[key];
      if (entries === undefined) continue;
      if (!Array.isArray(entries) || !entries.every(x => typeof x === 'string')) {
        throw invalid('Invalid SSH algorithm list.');
      }
      settings[key] = [...entries];
    }
    allowed[name] = settings;
  }
  return allowed;
}

interface Prompt {
  echo: boolean;
  prompt: string;
}

export async function authenticate(
  client: any,
  option: ConnectOption,
  config: Config,
  signal: AbortSignal,
  localAddress?: string,
  hopIndex?: number,
) {
  const target = endpoint(option);
  const request = async (kind: SecretRequest['kind'], label: string) => {
    if (signal.aborted) throw disconnected();
    const host = hopIndex === undefined ? target.host : target.host + ':' + target.port;
    const value = await config.requestSecret({
      kind, prompt: '[' + host + ']: ' + label, persist: kind !== 'interactive-answer',
      ...(hopIndex === undefined ? {} : {endpoint: target, hopIndex}),
    });
    if (signal.aborted) throw disconnected();
    if (value === undefined) throw new CustomError(ErrorCode.CONNECT_CANCELLED, 'cancelled');
    return value;
  };

  const privateKey = await localKey(option, signal);
  const agent = agentSocket(option.agent);
  const password = hasAuth(option) ? secret(option.password) : await request('password', 'Enter your password');
  const passphrase = option.passphrase === true ||
    option.passphrase === 'prompt' || option.passphrase === 'secretStorage'
    ? await request('passphrase', 'Enter your passphrase') : secret(option.passphrase);
  const interactive = option.interactiveAuth;
  const timeout = option.connectTimeout ?? 15_000;
  if (signal.aborted) throw disconnected();

  return new Promise<number>((resolve, reject) => {
    let settled = false;
    let usedPassword = false;
    let remaining = timeout;
    let started: number;
    let timer: NodeJS.Timeout | undefined;
    function finish(error?: unknown) {
      if (settled) return;
      pause();
      settled = true;
      signal.removeEventListener('abort', cancel);
      client.removeListener('keyboard-interactive', answer);
      client.removeListener('ready', ready);
      client.removeListener('error', failed);
      client.removeListener('close', cancel);
      if (error) reject(error);
      else resolve(timeout - remaining);
    }
    function ready() {
      // SFTP consists of many small request/response frames. Avoid waiting
      // for a delayed ACK on the TCP leg. A jump stream is not a TCP socket.
      if (!option.sock) client.setNoDelay?.(true);
      finish();
    }
    function cancel() { finish(disconnected()); }
    function failed(error: any) {
      // Server messages can contain arbitrary banner text. Expose a stable reason.
      if (error.level === 'client-authentication') {
        finish(new TypedFailure('authentication.rejected', 'SSH authentication failed.'));
      } else {
        finish(new TypedFailure('network.unreachable', 'SSH connection failed.'));
      }
    }
    function resume() {
      if (settled || timeout === 0) return;
      started = performance.now();
      timer = setTimeout(() => finish(connectionTimeout()), Math.max(1, remaining));
    }
    function pause() {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      remaining -= performance.now() - started;
    }

    async function verify(key: Buffer, done: (accepted: boolean) => void) {
      pause();
      try {
        const hash = createHash('sha256').update(key).digest('hex');
        const ok = await config.verifyHostKey(hash, target.host, target.port);
        if (!ok) throw new TypedFailure('host-key.rejected', 'SSH host identity rejected.');
        resume();
        done(!signal.aborted);
      } catch (error) {
        finish(error || disconnected());
        done(false);
      }
    }

    async function answer(
      _name: string, _instructions: string, _lang: string,
      prompts: Prompt[], complete: (answers: string[]) => void
    ) {
      pause();
      try {
        const answers: string[] = [];
        for (const {echo, prompt} of prompts) {
          const label = prompt.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 256);
          const preset = Array.isArray(interactive) ? interactive[answers.length] : undefined;
          const reusable = preset ?? password;
          // A hidden challenge can be an OTP. Never spend the password on an
          // ambiguous prompt, even if it is the first non-echoed field.
          if (!echo && !usedPassword && reusable !== undefined && /^(?:password|пароль)\s*:?$/iu.test(label)) {
            answers.push(reusable);
            usedPassword = true;
          } else {
            answers.push(await request('interactive-answer', label || 'SSH verification'));
          }
        }
        if (signal.aborted || settled) return;
        resume();
        complete(answers);
      } catch (error) {
        finish(error || disconnected());
      }
    }
    signal.addEventListener('abort', cancel, {once:true});
    client.once('ready', ready).once('error', failed).once('close', cancel);
    if (interactive) client.on('keyboard-interactive', answer);
    resume();
    try {
      // Do not spread workspace configuration into ssh2. In particular hostname,
      // agentForward, authHandler and localAddress must never override the route.
      client.connect({
        ...target, password, privateKey, passphrase, agent,
        algorithms: algorithms(option.algorithms),
        ...(option.sock instanceof Duplex ? {sock: option.sock} : {}),
        ...(localAddress ? {localAddress, forceIPv4:true} : {}),
        keepaliveInterval: option.keepalive ?? 30_000,
        keepaliveCountMax: 3,
        readyTimeout: 0,
        tryKeyboard: !!interactive,
        hostVerifier: (key: Buffer, done: (accepted: boolean) => void) => { void verify(key, done); },
      });
    } catch (error) {
      finish(error instanceof TypedFailure ? error :
        invalid('Check the local SSH key, passphrase, algorithm and agent settings.'));
    }
  });
}
