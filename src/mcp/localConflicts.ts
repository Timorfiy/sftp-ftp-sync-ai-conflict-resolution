import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { TextDecoder } from 'util';
import type { Project } from '../access/project';
import { fileRight, protectedPath } from '../access/guards';
import {
  applyConflictRequest, ConflictRequest, ConflictSession, currentConflicts, waitForConflictChange,
} from '../fileHandlers/transfer/conflictBridge';
import { workspaceBucketId } from '../fileHandlers/transfer/conflictStateStore';
import { isConflictStatePath } from '../fileHandlers/transfer/conflictStateIsolation';
import { localPathContains, localPathKey } from '../helper/localPaths';
import { toRemotePath } from '../helper/paths';
import { requireSafeLocalPath, SafeLocalPathError } from '../helper/safeLocalPath';
import { containsSecret, secretWindow } from '../security/redaction';
import { MAX_DIFF_BYTES_PER_SIDE } from './conflictContract';
import { OperationContext, OperationError, ToolData } from './operationContext';
import { validateCall } from './tools';
import { textEncoding, textRangePage } from '../remote/text';

type Side = 'local' | 'remote';
const terminal = new Set(['uploaded', 'cancelled', 'failed', 'orphaned']);
const mutable = new Set(['pending', 'reviewing']);

function fail(code: string, message: string): never {
  throw new OperationError(code, message, 'blocked');
}

function workspace(project: Project) {
  return project.folder.bucket || workspaceBucketId(project.service.workspace);
}

/** Grant metadata and content separately. An authorized project in a
 * different profile (including DEV → PROD → DEV) cannot inherit a snapshot. */
function access(project: Project, session: ConflictSession, ctx: OperationContext) {
  const { record } = session;
  const service = project.service;
  if (session.serviceId !== service.id || record.targetId !== project.targetId ||
      session.projectGeneration !== project.generation || (session.owner && session.owner !== ctx.owner) ||
      (session.accessId && session.accessId !== project.sessionId) ||
      localPathKey(record.workspaceRoot) !== localPathKey(service.workspace) ||
      !localPathContains(service.baseDir, record.localFile)) return;
  const relative = path.relative(service.baseDir, record.localFile).split(path.sep).join('/');
  const config = project.config;
  if (project.saved && record.encoding && record.encoding !== textEncoding(project, relative)) return;
  if (!relative || protectedPath(relative, true) || containsSecret(relative) || containsSecret(record.remoteFile) ||
      isConflictStatePath(record.localFile) ||
      service.isConnectionFile(record.localFile, config) || config.ignore?.(record.localFile) ||
      (config.backup?.folder && localPathContains(path.join(service.baseDir, config.backup.folder), record.localFile)) ||
      record.remoteFile !== toRemotePath(record.localFile, service.baseDir, config.remotePath)) return;
  const read = project.legacyFiles || fileRight(project.policy, relative, 'read');
  const write = read && (project.legacyFiles || fileRight(project.policy, relative, 'write'));
  if (!read && !fileRight(project.policy, relative, 'metadata')) return;
  return { read, write };
}

async function validateFiles(session: ConflictSession) {
  const record = session.record;
  const directory = path.join(session.root, record.id);
  if (record.reportFile !== path.join(directory, 'conflict.json')) fail('invalid_record', 'Unexpected conflict identity.');
  try { await requireSafeLocalPath(session.root, record.reportFile, { type: 'file' }); }
  catch (error) {
    if (error instanceof SafeLocalPathError && error.reason === 'unavailable') throw error;
    fail('invalid_record', 'The stored conflict failed path validation.');
  }
  await requireSafeLocalPath(record.workspaceRoot, record.localFile, { allowMissingLeaf: true, type: 'file' });
  for (const snapshot of [record.remoteSnapshot, record.localSnapshot]) {
    if (!snapshot) continue;
    if (path.dirname(snapshot) !== directory) fail('invalid_record', 'Unexpected conflict snapshot.');
    await requireSafeLocalPath(session.root, snapshot, { allowMissingLeaf: true, type: 'file' });
  }
}

function publicRecord(project: Project, session: ConflictSession, read: boolean) {
  const { record } = session;
  const metadata = (value: typeof record.local) => ({
    mtime: value.mtime, size: value.size, sha256: read ? value.sha256 : null,
  });
  const result = record.result;
  return {
    conflictId: record.id,
    workspace: workspace(project),
    workspaceName: path.basename(record.workspaceRoot),
    path: path.relative(record.workspaceRoot, record.localFile).split(path.sep).join('/'),
    remotePath: record.remoteFile,
    status: record.status, revision: record.revision, reason: record.reason,
    detectedAt: record.detectedAt, updatedAt: record.updatedAt, staleReason: record.staleReason,
    local: metadata(record.local), remote: metadata(record.remote),
    remoteSnapshot: record.remoteSnapshot
      ? { available: true } : { available: false, reason: 'Remote snapshot is unavailable.' },
    localRecovery: record.localSnapshot
      ? { available: true } : { available: false, reason: 'Local recovery snapshot is unavailable.' },
    candidate: read && record.candidate ? { ...record.candidate } : null,
    result: result && {
      uploadedAt: result.uploadedAt, cancelledAt: result.cancelledAt, orphanedAt: result.orphanedAt,
      failedAt: result.failedAt, ...(result.error ? { error: 'Upload failed. Inspect Activity in the editor.' } : {}),
    },
  };
}

interface Scan {
  identity: string;
  sha256: string;
  secretRevision: number;
  bom: boolean;
}
const inspected = new WeakMap<ConflictSession, Partial<Record<Side, Scan>>>();
function identity(stat: fs.Stats) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs, stat.birthtimeMs].join('/');
}
function exactText(text: string) {
  if (text.includes('\0')) fail('binary_content', 'Binary conflict data cannot be edited as text.');
  if (containsSecret(text)) fail('protected_content', 'The file contains protected credentials. Review it in the editor.');
}

/** Validate the whole authorized revision once, retaining only an identity and
 * digest. An overlap detects a credential split across buffers or MCP pages. */
async function scan(
  file: fs.promises.FileHandle, stat: fs.Stats, session: ConflictSession, side: Side, check: () => void
): Promise<Scan> {
  const policy = secretWindow();
  const version = identity(stat);
  const known = inspected.get(session) || {};
  const old = known[side];
  if (old && old.identity === version && old.secretRevision === policy.revision) return old;
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const encoding = session.record.encoding || 'utf-8';
  let bom = false;
  let overlap = '';
  for (let offset = 0; offset < stat.size;) {
    check();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
    if (!bytesRead) fail('stale', 'The conflict changed during reading.');
    const bytes = buffer.subarray(0, bytesRead);
    hash.update(bytes);
    if (offset === 0) bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const text = overlap + (encoding === 'utf-8' ? decoder.decode(bytes, { stream: true })
      : textRangePage(bytes, encoding, offset, bytes.length * 3, offset + bytes.length, false).content);
    exactText(text);
    overlap = policy.maxChars > 1 ? text.slice(1 - policy.maxChars) : '';
    offset += bytesRead;
  }
  exactText(overlap + decoder.decode());
  check();
  if (identity(await file.stat()) !== version || secretWindow().revision !== policy.revision) {
    fail('stale', 'File content or access changed. Read the current conflict again.');
  }
  const sha256 = hash.digest('hex');
  if (side === 'remote' && sha256 !== session.record.remote.sha256) fail('invalid_record', 'The stored snapshot changed.');
  const result = { identity: version, sha256, secretRevision: policy.revision, bom };
  known[side] = result;
  inspected.set(session, known);
  return result;
}

async function chunk(
  session: ConflictSession, side: Side, offset: number, max: number, check: () => void, allowFirstOverrun = true
) {
  check();
  const { record } = session;
  const filename = side === 'local' ? record.localFile : record.remoteSnapshot;
  if (!filename) fail('snapshot_unavailable', 'The remote snapshot is unavailable.');
  const root = side === 'local' ? record.workspaceRoot : session.root;
  const before = (await requireSafeLocalPath(root, filename, { type: 'file' }))!;
  check();
  const file = await fs.promises.open(filename, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || identity(stat) !== identity(before)) fail('stale', 'The file changed while opening.');
    const version = await scan(file, stat, session, side, check);
    const start = Math.min(offset, stat.size);
    const base = Math.max(0, start - 3);
    const bytes = Buffer.alloc(Math.min(stat.size - base, max + 6));
    let received = 0;
    while (received < bytes.length) {
      check();
      const { bytesRead } = await file.read(bytes, received, bytes.length - received, base + received);
      if (!bytesRead) fail('stale', 'The file changed while paging.');
      received += bytesRead;
    }
    const encoding = record.encoding || 'utf-8';
    const continuation = (p: number) => encoding === 'utf-8' && p < stat.size && (bytes[p - base] & 0xc0) === 0x80;
    let actual = start;
    while (actual > base && continuation(actual)) --actual;
    let end = Math.min(stat.size, actual + max);
    while (end > actual && continuation(end)) --end;
    // 0.10.0 permits one complete leading character to overrun a tiny page.
    if (allowFirstOverrun && max && end === actual && end < stat.size) {
      ++end;
      while (continuation(end)) ++end;
    }
    let content: string;
    if (encoding === 'windows-1251' && max) {
      const page = textRangePage(bytes.subarray(actual - base), encoding, actual, max, stat.size, false);
      content = page.content;
      end = page.nextOffset ?? stat.size;
    } else {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: actual !== 0 })
        .decode(bytes.subarray(actual - base, end - base));
    }
    const after = (await requireSafeLocalPath(root, filename, { type: 'file' }))!;
    if (identity(after) !== version.identity || version.secretRevision !== secretWindow().revision ||
        (side === 'remote' && record.remoteSnapshot !== filename)) fail('stale', 'The file changed while paging.');
    check();
    exactText(content);
    return {
      side, offset: actual, ...(actual === offset ? {} : { requestedOffset: offset }),
      bytesRead: end - actual, nextOffset: end < stat.size ? end : null, truncated: end < stat.size,
      sha256: version.sha256, content, encoding, bom: version.bom, size: stat.size,
    };
  } catch (error) {
    if (error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') fail('binary_content', 'Conflict content is not valid UTF-8.');
    if (['encoding_unsupported', 'binary_unsupported', 'page_too_small'].includes(error?.code)) fail(error.code, error.message);
    throw error;
  } finally { await file.close(); }
}

function boundedDiff(remote: string, local: string) {
  const before = remote.split(/\r?\n/);
  const after = local.split(/\r?\n/);
  const lines = ['--- remote', '+++ local'];
  const count = Math.max(before.length, after.length);
  for (let i = 0; i < count; ++i) {
    const pair = before[i] === after[i] ? [' ' + before[i]] :
      [before[i] === undefined ? undefined : '-' + before[i], after[i] === undefined ? undefined : '+' + after[i]];
    for (const line of pair) {
      if (line === undefined) continue;
      if (lines.length === 4000) return { diff: lines.join('\n'), truncated: true };
      lines.push(line);
    }
  }
  return { diff: lines.join('\n'), truncated: false };
}

function requestFor(tool: string, args: ToolData, ctx: OperationContext): ConflictRequest {
  const shared = { requestId: args.requestId || ctx.operationId, expectedRevision: args.expectedRevision };
  if (tool === 'conflicts_resolve') return { ...shared, kind: 'resolve', action: args.action };
  if (tool === 'conflicts_submit_local') return { ...shared, kind: 'submit_local',
    content: args.content, expectedLocalSha256: args.expectedLocalSha256 };
  if (tool === 'conflicts_acknowledge_local') return { ...shared, kind: 'acknowledge_local',
    expectedLocalSha256: args.expectedLocalSha256 };
  return fail('invalid_request', 'Choose a Local conflict tool.');
}

async function execute(project: Project, tool: string, args: ToolData, ctx: OperationContext): Promise<ToolData> {
  const root = project.service.workspace;
  const config = project.config;
  const generation = project.generation;
  const grant = project.sessionId;
  const check = () => {
    ctx.check();
    if (ctx.signal.aborted) fail('cancelled', 'This request was cancelled.');
    if (generation !== project.generation || grant !== project.sessionId ||
        (args.sessionId && args.sessionId !== grant)) fail('session_revoked', 'Refresh get_capabilities.');
    if (project.isRemote) fail('local_conflict_flow_disabled', 'Read the Remote file and prepare a new change.');
    if (project.manual && !project.filesConnected) fail('session_required', 'Connect the project in the editor.');
    config.assertCurrent?.();
  };
  check();
  if ((args.workspace && args.workspace !== workspace(project) && args.workspace !== workspaceBucketId(root) &&
      (!path.isAbsolute(args.workspace) || localPathKey(args.workspace) !== localPathKey(root))) ||
      (args.connectionId && args.connectionId !== project.connectionId)) {
    fail('wrong_workspace', 'Select a connection in the current workspace.');
  }
  const sessions = currentConflicts(root);
  if (tool === 'conflicts_list') {
    const conflicts: ToolData[] = [];
    for (const session of sessions.sort((a, b) => Date.parse(b.record.updatedAt) - Date.parse(a.record.updatedAt))) {
      if (!args.includeTerminal && terminal.has(session.record.status)) continue;
      const rights = access(project, session, ctx);
      if (!rights) continue;
      try { await validateFiles(session); }
      catch (error) {
        if (error instanceof SafeLocalPathError && error.reason === 'unavailable') continue;
        throw error;
      }
      check();
      const currentRights = access(project, session, ctx);
      if (currentRights) conflicts.push(publicRecord(project, session, currentRights.read));
      if (conflicts.length === args.limit) break;
    }
    return { ok: true, conflicts };
  }
  const session = sessions.find(row => row.record.id === args.conflictId);
  const rights = session && access(project, session, ctx);
  if (!session || !rights) fail('not_found', 'No accessible conflict with this ID exists in the current session.');
  const current = (kind: 'metadata' | 'read' | 'write') => {
    check();
    const allowed = access(project, session, ctx);
    if (!allowed || (kind !== 'metadata' && !allowed[kind])) fail('file_access_denied', 'Review the permitted file actions and paths.');
  };
  const { record } = session;
  if (tool === 'conflicts_wait') {
    const until = Date.now() + args.timeoutSeconds * 1000;
    while (record.revision === args.expectedRevision && !terminal.has(record.status) && Date.now() < until) {
      await waitForConflictChange(session, args.expectedRevision, ctx.signal, until - Date.now());
      current('metadata');
      if (!currentConflicts(root).includes(session)) fail('not_found', 'This conflict is no longer in the live history.');
    }
  }
  await validateFiles(session);
  current('metadata');
  const summary = () => ({ ok: true, ...publicRecord(project, session, rights.read) });
  if (tool === 'conflicts_get') return summary();
  if (tool === 'conflicts_wait') {
    const done = terminal.has(record.status);
    const stale = !done && record.revision !== args.expectedRevision;
    return { ...summary(), terminal: done, stale, ...(!done && !stale ? { timedOut: true } : {}) };
  }
  const revision = record.revision;
  const read = () => {
    check();
    if (record.revision !== revision) fail('stale', 'Read the latest revision.');
  };
  current('read');
  if (tool === 'conflicts_read') {
    const page = await chunk(session, args.side, args.offset, args.maxBytes, read);
    current('read');
    read();
    return { ...summary(), ...page };
  }
  if (tool === 'conflicts_diff') {
    const remote = await chunk(session, 'remote', 0, MAX_DIFF_BYTES_PER_SIDE, read, false);
    const local = await chunk(session, 'local', 0, MAX_DIFF_BYTES_PER_SIDE, read, false);
    const result = boundedDiff(remote.content, local.content);
    current('read');
    read();
    return { ...summary(), diff: result.diff, truncated: result.truncated || remote.truncated || local.truncated };
  }
  current('write');
  if (!mutable.has(record.status)) fail('terminal_conflict', 'This conflict cannot be changed in its current state.');
  const request = requestFor(tool, args, ctx);
  if (request.kind !== 'resolve' || request.action !== 'cancel') {
    if (request.kind === 'submit_local') exactText(request.content);
    await chunk(session, 'local', 0, 0, read);
    if (record.remoteSnapshot) await chunk(session, 'remote', 0, 0, read);
  }
  const result = await applyConflictRequest(session, request, {
    check: () => current('write'),
    beforeSend: () => ctx.beforeSend(),
    confirmed: async () => {
      session.owner = ctx.owner;
      session.accessId = grant;
      await ctx.confirmed();
    },
    refused: () => ctx.refused(),
  });
  current('write');
  if (!result.accepted) {
    return { ok: false, error: {
      code: result.error, message: result.message, revision: result.revision, status: result.status, stale: !!result.stale,
    } };
  }
  return { ok: true, ...result };
}

/** Invoked only by the authenticated Extension Host router. Stdio has no
 * filesystem capability and cannot recover a session from a historical ID. */
export async function localConflict(
  project: Project, tool: string, input: Record<string, any>, ctx: OperationContext
): Promise<Record<string, unknown>> {
  try {
    ctx.check();
    const result = await execute(project, tool, validateCall(tool, input), ctx);
    ctx.check();
    return result;
  } catch (error) {
    if (error instanceof OperationError) return { ok: false, error: { code: error.code, message: error.message } };
    if (error instanceof SafeLocalPathError) return { ok: false, error: {
      code: error.reason === 'unavailable' ? 'unavailable' : 'unsupported_file',
      message: 'Conflict content is unavailable or failed path verification.',
    } };
    const code = ['session_revoked', 'session_required', 'grant_required', 'file_access_denied', 'cancelled'].includes(error?.code)
      ? error.code : 'invalid_record';
    return { ok: false, error: { code, message: 'Refresh project access and inspect the conflict in the editor.' } };
  }
}
