import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export function digest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function codeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** Only an absent file means first use. Never turn damaged state into a new policy. */
export async function readPrivate(file: string, maxBytes = 4 * 1024 * 1024): Promise<unknown | undefined> {
  const checked = await readPrivateBytes(file,maxBytes);
  return checked && JSON.parse(checked.data.toString('utf8'));
}

export async function readPrivateBytes(file: string, maxBytes: number) {
  let stat: fs.Stats;
  try { stat = await fs.promises.lstat(file); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) {
    throw codeError('state_invalid', 'Private storage must be a regular file within its size limit.');
  }
  const bytes = await fs.promises.readFile(file);
  const data = bytes.subarray(65);
  const sha256 = digest(data);
  if (bytes.length > maxBytes || bytes[64] !== 10 || bytes.toString('utf8',0,64) !== sha256) {
    throw codeError('state_invalid', 'The private state is incomplete. Restore it from a known good copy.');
  }
  return {data,sha256};
}

export async function privateDirectory(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.promises.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid!() || (stat.mode & 0o077)))) {
    throw codeError('state_invalid', 'Use a private storage directory owned by your account.');
  }
}

// On Windows a reader can briefly block replacement of the prior record.
// Retry only this local rename, with the same flushed file and at most
// 120 ms of delays. A persistent failure leaves the prior record intact.
async function replacePrivate(temp: string, file: string) {
  for (let delay = 8; ; delay *= 2) {
    try { return await fs.promises.rename(temp, file); }
    catch (error) {
      if (process.platform !== 'win32' || delay > 64 ||
          (error.code !== 'EPERM' && error.code !== 'EBUSY')) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

/** A checked envelope detects truncated/corrupt state. It is not a trust boundary against the OS user. */
export async function writePrivate(file: string, value: unknown, maxBytes = 4 * 1024 * 1024): Promise<void> {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) + 65 > maxBytes) {
    throw codeError('state_limit', 'Private storage limit reached. Review unfinished operations and clear completed activity.');
  }
  await privateDirectory(path.dirname(file));
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await fs.promises.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(digest(data) + '\n' + data, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await replacePrivate(temp, file);
  } catch (error) {
    await fs.promises.unlink(temp).catch(() => undefined);
    throw error;
  }
}

export class SerialWrites {
  private tail = Promise.resolve();
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }
  flush(): Promise<void> { return this.tail; }
}
