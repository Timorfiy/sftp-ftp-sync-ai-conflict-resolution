import { createHash } from 'crypto';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { McpLaunchConfiguration } from './conflictContract';
import { FileJob, FileRequest, fileRequestSchema, newFileJob } from './uploadContract';

// The normal bridge exchanges JSON files. Dry runs must leave no request,
// result or temporary files, so only previews use a local, session-scoped
// pipe. It feeds the same editor queue and cannot dispatch writes.
function address(config: McpLaunchConfiguration) {
  const digest = (label: string) => createHash('sha256').update(label).update(config.capability).digest('hex');
  const name = 'sftp-preview-' + digest('pipe').slice(0, 32);
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(os.tmpdir(), name);
  return { pipe, token: digest('read-only') };
}

function receive(socket: net.Socket, limit: number, done: (value: Record<string, unknown> | null) => void) {
  let text = '';
  socket.setTimeout(3000, () => socket.destroy());
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    text += chunk;
    if (text.length > limit) socket.destroy();
    else if (text.endsWith('\n')) {
      socket.removeAllListeners('data');
      try { done(JSON.parse(text)); } catch { socket.destroy(); }
    }
  });
}

export async function listenForPreviews(
  config: McpLaunchConfiguration, enqueue: (root: string, job: FileJob) => void
) {
  const { pipe, token } = address(config);
  const previews = new Map<string, FileJob>();
  const server = net.createServer(socket => {
    socket.on('error', () => socket.destroy());
    receive(socket, 512 * 1024, input => {
      if (input?.capability !== token || typeof input.operationId !== 'string') return socket.destroy();
      const workspace = config.workspaces.find(w => w.bucket === input.workspace);
      if (!workspace) return socket.destroy();
      let job = previews.get(input.operationId);
      if (!job && input.dryRun === true) {
        const request = fileRequestSchema.parse(input);
        if (Math.abs(Date.now() - Date.parse(request.createdAt)) > 120_000) return socket.destroy();
        if (previews.size >= 100) {
          const finished = [...previews.values()].find(p => p.terminal);
          if (!finished) return socket.destroy();
          previews.delete(finished.operationId);
        }
        job = newFileJob(config, request);
        previews.set(job.operationId, job);
        enqueue(workspace.root, job);
      }
      socket.end(JSON.stringify(job?.workspace === workspace.bucket ? job : null) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, resolve);
  });
  server.unref();
  return server;
}

export function previewExchange(
  config: McpLaunchConfiguration, request: FileRequest | Pick<FileRequest, 'operationId' | 'workspace'>
): Promise<unknown> {
  const { pipe, token } = address(config);
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipe, () => socket.write(JSON.stringify({ ...request, capability: token }) + '\n'));
    const fail = () => reject(new Error('Preview unavailable in this editor session. Reload the extension.'));
    socket.on('error', fail).on('close', fail);
    receive(socket, 4 * 1024 * 1024, result => { resolve(result); socket.end(); });
  });
}
