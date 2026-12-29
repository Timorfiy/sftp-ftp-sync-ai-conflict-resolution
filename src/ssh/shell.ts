import { randomBytes } from 'crypto';

export function quoteArgument(value: string) {
  if (value.includes('\0')) throw new Error('NUL is not a valid shell argument.');
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function changeDirectory(directory: string) {
  // A PTY interprets C0 bytes as editing/control keys before the shell sees
  // quotes. Only send a single absolute POSIX path without control characters.
  if (!directory.startsWith('/') || /\p{Cc}/u.test(directory)) {
    throw new Error('The SSH working directory must be an absolute POSIX path without control characters.');
  }
  return 'cd ' + quoteArgument(directory);
}

export function closeShell(channel: any) {
  channel.resume();
  channel.stderr?.resume();
  channel.close();
}

/** Check the shell itself, including on hosts with exec disabled. */
export async function prepareShell(channel: any, directory?: string): Promise<{ok:boolean; rest:Buffer}> {
  const cd = directory === undefined ? ':' : changeDirectory(directory);
  const nonce = randomBytes(16).toString('hex');
  const marker = Buffer.from('\x1e' + nonce);
  const command = "if " + cd + "; then printf '\\036" + nonce + "1'; else printf '\\036" + nonce + "0'; fi\r";
  return new Promise((resolve, reject) => {
    let tail = Buffer.alloc(0);
    const timeout = setTimeout(fail, 5_000);
    function done() {
      clearTimeout(timeout);
      channel.pause();
      channel.removeListener('data', read);
      channel.removeListener('close', fail);
      channel.removeListener('error', fail);
    }
    function fail() {
      done();
      reject(new Error('The SSH shell did not confirm the requested directory.'));
    }
    function read(data: Buffer) {
      tail = Buffer.concat([tail, data]);
      const index = tail.indexOf(marker);
      if (index >= 0 && tail.length > index + marker.length) {
        done();
        const value = index + marker.length;
        resolve({ok:tail[value] === 49, rest:tail.subarray(value+1)});
      } else {
        tail = tail.slice(-marker.length);
      }
    }
    channel.once('error', fail).once('close', fail).on('data', read);
    channel.stderr?.resume();
    channel.resume();
    try { channel.write(command); } catch { fail(); }
  });
}
