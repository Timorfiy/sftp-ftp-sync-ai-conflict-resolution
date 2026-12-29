import { randomBytes } from 'crypto';
import type SSHClient from '../core/remote-client/sshClient';
import { closeShell, prepareShell } from './shell';

export type Availability = 'available' | 'unavailable' | 'unknown';
export interface SshDiagnostics {
  transport: Availability;
  hostKey: Availability;
  authentication: Availability;
  sftp: Availability;
  exec: Availability;
  shell: Availability;
  workingDirectory: Availability;
  forwarding: Availability;
}

async function probeExec(client: SSHClient) {
  const token = randomBytes(16).toString('hex');
  const ch = await client.exec("printf '" + token + "'");
  return new Promise<boolean>(resolve => {
    let output = '';
    const timer = setTimeout(() => {
      closeShell(ch);
      resolve(false);
    }, 5_000);
    ch.on('data', (data:Buffer) => { output = (output + data.toString('utf8')).slice(-64); });
    ch.stderr?.resume();
    ch.once('close', (code: number) => {
      clearTimeout(timer);
      resolve(code === 0 && output.endsWith(token));
    });
  });
}

/** Probe an already authenticated connection. The caller owns its lifetime. */
export async function testSsh(
  client: SSHClient,
  directory?: string,
  forwardTarget?: {host:string; port:number}
): Promise<SshDiagnostics> {
  const status: SshDiagnostics = {
    transport:'unavailable', hostKey:'unknown', authentication:'unknown',
    sftp:'unknown', exec:'unknown', shell:'unknown', workingDirectory:'unknown', forwarding:'unknown',
  };
  if (client.isClosed()) return status;
  status.transport = status.hostKey = status.authentication = 'available';
  const existed = client.hasSftp;
  try {
    await client.ensureSftp();
    status.sftp = 'available';
    if (!existed) client.releaseIdleSftp();
  } catch { status.sftp = 'unavailable'; }

  try { status.exec = await probeExec(client) ? 'available' : 'unavailable'; }
  catch { status.exec = 'unavailable'; }

  try {
    const shell = await client.shell(80, 24);
    try {
      const probe = await prepareShell(shell, directory);
      status.shell = 'available';
      if (directory !== undefined) status.workingDirectory = probe.ok ? 'available' : 'unavailable';
    } finally { closeShell(shell); }
  } catch { status.shell = 'unavailable'; }

  if (forwardTarget) {
    try {
      const ch = await client.forward(forwardTarget.host, forwardTarget.port);
      closeShell(ch);
      status.forwarding = 'available';
    } catch { status.forwarding = 'unavailable'; }
  }
  if (client.isClosed()) status.transport = 'unavailable';
  return status;
}
