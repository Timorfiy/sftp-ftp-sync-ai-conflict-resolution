import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import { homedir } from 'os';
import * as path from 'path';
import { TypedFailure } from '../../errors/actionable';

// Existing workspace-scoped and legacy keys must remain usable by 0.10.0.
const store = path.join(homedir(), '.vscode-sftp', 'known_hosts.json');
type KnownHosts = Record<string, string>;
const hexDigest = /^[a-f0-9]{64}$/i;

export function fingerprint(keyBuffer: Buffer): string {
  return createHash('sha256').update(keyBuffer).digest('hex');
}

export function displayFingerprint(hex: string): string {
  return 'SHA256:' + Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
}

export type HostKeyDecision = 'accept' | 'reject';

function failure(code: string, message: string) {
  return Object.assign(new TypedFailure(
    code === 'host_key_changed' || code === 'host_key_conflict' ? 'host-key.changed' : 'host-key.rejected',
    message, {protocol:'sftp'}
  ), {code});
}

async function load(): Promise<KnownHosts> {
  let text: string;
  try {
    text = await fs.readFile(store, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw failure('host_key_store_unavailable', 'Cannot read known_hosts.json. Check its permissions.');
  }
  try {
    const entries = JSON.parse(text);
    if (entries && typeof entries === 'object' && !Array.isArray(entries) &&
        Object.entries(entries).every(([key, hash]) =>
          /:\d+(?:$|:)/.test(key) && typeof hash === 'string' && hexDigest.test(hash))) {
      return entries;
    }
  } catch { /* A damaged store must never be treated as a first connection. */ }
  throw failure('host_key_store_invalid', 'Restore the damaged SSH known_hosts.json before connecting.');
}

function verify(records: KnownHosts, key: string, legacy: string, candidate: string) {
  if (records[key] && records[key] !== candidate) {
    throw failure('host_key_changed', 'SSH host key has CHANGED. Verify both fingerprints with the server owner. ' +
      'Stored ' + displayFingerprint(records[key]) + ', received ' + displayFingerprint(candidate) + '.');
  }
  if (records[legacy] && records[legacy] !== candidate) {
    throw failure('host_key_conflict',
      'A legacy SSH host key conflicts with the received key. Verify known_hosts.json with the server owner.');
  }
}

async function remember(key: string, legacy: string, candidate: string) {
  // Lock only the read/modify/write, never the consent dialog. Another window
  // may have recorded a different key while the first prompt was still open.
  const temporary = store + '.lock';
  let lock: fs.FileHandle | undefined;
  try {
    await fs.mkdir(path.dirname(store), {recursive:true, mode:0o700});
    lock = await fs.open(temporary, 'wx', 0o600);
    const latest = await load();
    verify(latest, key, legacy, candidate);
    latest[key] = candidate;
    await lock.writeFile(JSON.stringify(latest, null, 2) + '\n');
    await lock.sync();
    await lock.close();
    await fs.rename(temporary, store);
    lock = undefined;
  } catch (error) {
    if (error instanceof TypedFailure) throw error;
    throw failure('host_key_store_unavailable',
      'Cannot update known_hosts.json. Check write access and any outstanding known_hosts.json.lock.');
  } finally {
    if (lock) {
      await lock.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
    }
  }
}

export async function checkHostKey(
  host: string,
  port: number,
  keyFingerprint: string,
  promptAccept: (fp: string, host: string) => Promise<HostKeyDecision>,
  workspace?: string,
  readOnly = false
): Promise<boolean> {
  if (!hexDigest.test(keyFingerprint)) {
    throw failure('host_key_invalid', 'SSH server did not supply a valid SHA-256 fingerprint.');
  }
  const legacy = host + ':' + port;
  const key = workspace ? legacy + ':' + workspace : legacy;
  const known = await load();
  verify(known, key, legacy, keyFingerprint);
  if (known[key]) return true;
  if (!known[legacy]) {
    if (readOnly) {
      throw failure('host_key_unknown', 'Verify the SSH host key in the editor before connecting.');
    }
    const label = (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
    if (await promptAccept(keyFingerprint, label) !== 'accept') {
      throw failure('host_key_rejected', 'The SSH host identity was rejected.');
    }
  }
  if (!readOnly) await remember(key, legacy, keyFingerprint);
  return true;
}
