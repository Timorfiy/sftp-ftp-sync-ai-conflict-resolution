import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { COMMAND_OPEN_TROUBLESHOOTING } from '../../constants';
import * as fileOperations from '../../core/fileBaseOperations';
import { FileStats, FileType } from '../../core/fs/fileSystem';
import { inspectPath } from '../../core/fs/guardedPath';
import localFs from '../../core/localFs';
import { localPathKey } from '../../helper/localPaths';
import { activityStore, currentActivity } from '../../modules/activity';
import {
  requireSafeLocalPath,
  SafeLocalPathError,
} from '../../helper/safeLocalPath';
import { getOpenTextDocuments } from '../../host';
import logger from '../../logger';
import { CONFLICT_PROTOCOL_VERSION, MAX_CANDIDATE_BYTES } from '../../mcp/conflictContract';
import { commitDownload } from '../../modules/watcherSuppression';
import { AccessScope, activeScope, inScope } from '../../access/scope';
import { codeError, digest, SerialWrites } from '../../access/storage';
import type { FileHandlerContext } from '../createFileHandler';
import type { Project } from '../../access/project';
import { Encoding, encodeText, textBom, textEncoding } from '../../remote/text';
import { redactedErrorMessage } from '../../security/redaction';
import { diff } from '../diff';
import type { FileTransferContext } from './transfer';
import type { RemoteBaseline } from './remoteBaseline';
import {
  ConflictRetentionPolicy,
  ConflictStateStatus,
  ConflictStateStore,
  StoredConflictRecord,
} from './conflictStateStore';
import {
  clearConflictStateIsolation,
  configureConflictStateIsolation,
} from './conflictStateIsolation';

export { atomicWriteJson } from './conflictStateStore';

export type UploadConflictReason =
  | 'remote-changed'
  | 'baseline-missing'
  | 'timestamp-unavailable';

export type ConflictStatus = ConflictStateStatus;

export type ConflictDecisionAction = 'overwrite' | 'overwrite_all' | 'cancel';
export type ConflictDecisionSource = 'mcp' | 'cursor' | 'batch';

interface ConflictFileMetadata {
  mtime: number;
  size: number;
  sha256: string | null;
}

interface ConflictDecision {
  requestId?: string;
  action: ConflictDecisionAction;
  source: ConflictDecisionSource;
  requestedAt: string;
  acceptedAt: string;
}

interface ConflictCandidate {
  source: 'submitted' | 'acknowledged';
  sha256: string;
  preparedAt: string;
}

export interface ConflictRecord extends StoredConflictRecord {
  targetId?: string;
  encoding?: Encoding;
  revision: number;
  reason: UploadConflictReason;
  workspaceRoot: string;
  batchId: string;
  localFile: string;
  remoteFile: string;
  local: ConflictFileMetadata;
  remote: ConflictFileMetadata;
  baseline: Pick<RemoteBaseline, 'mtime' | 'size'> | null;
  localSnapshot: string | null;
  recoverySha256?: string;
  localSnapshotError?: string;
  candidate?: ConflictCandidate;
  staleReason?: string;
  remoteMissingAt?: string;
  decision?: ConflictDecision;
}

export interface ConflictSession {
  root: string;
  record: ConflictRecord;
  generation: number;
  serviceId?: number;
  projectGeneration?: number;
  owner?: string;
  accessId?: string;
}

export interface ConflictReportRef {
  root: string;
  id: string;
  generation: number;
}

export type ConflictRequest = { requestId: string; expectedRevision: number } & (
  | { kind: 'submit_local'; expectedLocalSha256: string | null; content: string }
  | { kind: 'acknowledge_local'; expectedLocalSha256: string }
  | { kind: 'resolve'; action: 'upload' | 'cancel' }
);

export interface ConflictControl {
  check(): void;
  beforeSend(): Promise<void>;
  confirmed(): Promise<void>;
  refused(): Promise<void>;
}

interface PendingConflict {
  session: ConflictSession;
  context?: FileTransferContext;
  scope?: AccessScope;
  queue: SerialWrites;
  guard: () => void;
  finish?: (decision: ConflictDecisionAction) => void;
  release?: () => void;
  changed: Set<() => void>;
  cancelled?: boolean;
}

const activeQuickPicks = new Map<string, vscode.QuickPick<vscode.QuickPickItem>>();
const live = new Map<string, PendingConflict>();
let stateStore: ConflictStateStore | undefined;
let bridgeGeneration = 0;
const activeConflictPaths = new Map<string, number>();
const terminalRetentionMs = 10 * 60 * 1000;

function now(): string {
  return new Date().toISOString();
}

function signalChange(id: string) {
  const entry = live.get(id);
  if (!entry) return;
  for (const notify of [...entry.changed]) notify();
}

/** Only current-process records are capabilities for the live conflict flow.
 * Private history remains available to the user after a restart. */
export function currentConflicts(workspace: string): ConflictSession[] {
  const sessions: ConflictSession[] = [];
  for (const [id, entry] of live) {
    const { session } = entry;
    if (isTerminal(session.record.status) && Date.now() - Date.parse(session.record.updatedAt) >= terminalRetentionMs) {
      live.delete(id);
      continue;
    }
    if (pathKey(session.record.workspaceRoot) === pathKey(workspace)) sessions.push(session);
  }
  return sessions;
}

export function waitForConflictChange(
  session: ConflictSession, revision: number, signal: AbortSignal, timeoutMs: number
): Promise<void> {
  const entry = live.get(session.record.id);
  if (!entry || entry.session !== session || signal.aborted || session.record.revision !== revision ||
      isTerminal(session.record.status) || timeoutMs <= 0) return Promise.resolve();
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      entry.changed.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    signal.addEventListener('abort', finish, { once: true });
    entry.changed.add(finish);
  });
}

function cleanError(error: unknown): string {
  return redactedErrorMessage(error);
}

function bridgeError(message: string, cause: unknown): Error {
  const error = new Error(message);
  Object.defineProperty(error, 'cause', { value: cause });
  return error;
}

function isNotFoundError(error: any): boolean {
  return error?.code === 'ENOENT' || error?.code === 2 || error?.message === 'file not exist';
}

function isTerminal(status: unknown): boolean {
  return (
    status === 'uploaded' ||
    status === 'cancelled' ||
    status === 'failed' ||
    status === 'orphaned'
  );
}

function pathKey(file: string): string {
  return localPathKey(file);
}

export function isConflictPathActive(file: string): boolean {
  return activeConflictPaths.has(pathKey(file));
}

function holdConflictPath(file: string): void {
  const key = pathKey(file);
  activeConflictPaths.set(key, (activeConflictPaths.get(key) || 0) + 1);
}

function releaseConflictPath(file: string): void {
  const key = pathKey(file);
  const n = activeConflictPaths.get(key);
  if (!n || n <= 1) activeConflictPaths.delete(key);
  else activeConflictPaths.set(key, n - 1);
}

function requireStateStore(): ConflictStateStore {
  if (!stateStore) {
    throw new Error('Conflict state is not configured.');
  }
  return stateStore;
}

async function writeConflictRecord(root: string, record: ConflictRecord): Promise<void> {
  await requireStateStore().writeRecord(root, record);
  signalChange(record.id);
  try {
    activityStore.registerConflict({ id: record.id, status: record.status, revision: record.revision,
      reason: record.reason, staleReason: record.staleReason }, record.localFile, record.remoteFile, record.workspaceRoot);
  } catch { logger.warn('Refresh Activity to inspect the saved conflict state.'); }
}

async function updateSession(
  session: ConflictSession,
  status: ConflictStatus,
  changes: Partial<ConflictRecord> = {}
): Promise<void> {
  if (session.generation !== bridgeGeneration) throw new Error('Conflict bridge session expired.');
  Object.assign(session.record, changes);
  session.record.status = status;
  session.record.updatedAt = now();
  await writeConflictRecord(session.root, session.record);
}

async function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const input = fs.createReadStream(file);
    input.on('error', reject);
    input.on('data', chunk => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

async function hashFileOrNull(file: string): Promise<string | null> {
  try {
    return await hashFile(file);
  } catch (_error) {
    return null;
  }
}

async function captureLocalRecovery(
  session: ConflictSession,
  localFile: string
): Promise<void> {
  if (session.record.localSnapshot) {
    return;
  }
  const store = requireStateStore();
  let stat: fs.Stats;
  let directory: string;
  try {
    stat = (await requireSafeLocalPath(session.record.workspaceRoot, localFile, {
      type: 'file',
    }))!;
    directory = path.dirname(session.record.reportFile);
    await requireSafeLocalPath(session.root, directory, { type: 'directory' });
  } catch (error) {
    if (!(error instanceof SafeLocalPathError)) {
      throw error;
    }
    session.record.localSnapshotError =
      'A local recovery snapshot requires a regular file without symbolic links.';
    return;
  }
  const admission = await store.reserveSnapshot(stat.size);
  if (!admission.allowed) {
    session.record.localSnapshotError = admission.reason;
    return;
  }
  const extension = path.extname(localFile) || '.bin';
  const temporary = path.join(directory, `local-recovery-${randomUUID()}${extension}.tmp`);
  const permanent = temporary.slice(0, -4);
  try {
    await Promise.all([
      requireSafeLocalPath(directory, temporary, { allowMissingLeaf: true, type: 'file' }),
      requireSafeLocalPath(directory, permanent, { allowMissingLeaf: true, type: 'file' }),
    ]);
    await fs.promises.copyFile(localFile, temporary, fs.constants.COPYFILE_EXCL);
    const finalized = await store.finalizeSnapshot(admission.reservation, temporary);
    if (!finalized.allowed) {
      await fs.promises.rm(temporary, { force: true });
      session.record.localSnapshotError = finalized.reason;
      return;
    }
    await replaceSnapshot(temporary, permanent, directory);
    session.record.localSnapshot = permanent;
    session.record.recoverySha256 = await hashFile(permanent);
    session.record.localSnapshotError = undefined;
  } catch (error) {
    store.releaseSnapshot(admission.reservation);
    await fs.promises.rm(temporary, { force: true });
    session.record.localSnapshotError = cleanError(error);
  }
}

export interface ConflictBridgeInitializationOptions {
  globalStorageRoot: string;
  policy?: Partial<ConflictRetentionPolicy>;
  sessionId?: string;
  processId?: number;
  now?: () => Date;
  processIsAlive?: (pid: number) => boolean;
  notifications?: boolean;
}

export async function initializeConflictBridge(
  workspaces: readonly string[],
  version: string,
  options: ConflictBridgeInitializationOptions
): Promise<void> {
  await disposeConflictBridge();
  stateStore = new ConflictStateStore({
    globalStorageRoot: options.globalStorageRoot,
    workspaces,
    extensionVersion: version,
    policy: options.policy,
    sessionId: options.sessionId,
    processId: options.processId,
    now: options.now,
    processIsAlive: options.processIsAlive,
  });
  activeConflictPaths.clear();
  configureConflictStateIsolation(stateStore.stateRoot, workspaces);
  try {
    await stateStore.reconcileLegacyIfPresent();
  } catch (error) {
    logger.error(error, 'migrate legacy conflict state');
    void vscode.window.showErrorMessage(
      'SFTP/FTP Sync + AI Conflict Resolution could not migrate legacy conflict state. ' +
        'The project copy remains protected from transfer; reload the editor or use Clear Conflict State after resolving filesystem access.'
    );
  }
}

export async function disposeConflictBridge(): Promise<void> {
  bridgeGeneration += 1;
  for (const quickPick of [...activeQuickPicks.values()]) {
    quickPick.hide();
  }
  activeQuickPicks.clear();
  for (const [id, entry] of live) {
    entry.cancelled = true;
    entry.release?.();
    entry.finish?.('cancel');
    signalChange(id);
  }
  live.clear();
  const store = stateStore;
  stateStore = undefined;
  activeConflictPaths.clear();
  clearConflictStateIsolation();
  await store?.dispose();
}

export async function clearConflictState(workspaces: readonly string[]) {
  const result = await requireStateStore().clear(workspaces);
  const roots = new Set(workspaces.map(pathKey));
  for (const [id, { session }] of live) {
    if (roots.has(pathKey(session.record.workspaceRoot)) && isTerminal(session.record.status)) live.delete(id);
  }
  return result;
}

export async function listConflictState(
  workspaces: readonly string[]
): Promise<ConflictRecord[]> {
  return (await requireStateStore().list(workspaces)) as ConflictRecord[];
}

export async function captureConflict(
  workspaceRoot: string,
  batchId: string,
  context: FileTransferContext,
  reason: UploadConflictReason,
  remote: Pick<FileStats, 'mtime' | 'size'>,
  baseline?: RemoteBaseline,
  handler?: FileHandlerContext
): Promise<ConflictSession> {
  const scope = activeScope();
  const service = handler?.fileService ?? scope?.service;
  const config = handler?.config ?? service?.getConfig();
  const access = service?.access;
  const project = access && 'saved' in access && access.saved ? access as Project : undefined;
  const relative = config?.remotePath && path.posix.relative(config.remotePath, context.targetFsPath);
  const encoding = project && relative ? textEncoding(project, relative) : 'utf-8';
  const generation = bridgeGeneration;
  const guard = () => {
    if (generation !== bridgeGeneration || scope?.signal.aborted) throw codeError('session_revoked', 'The conflict session expired.');
    scope?.check();
    config?.assertCurrent?.();
  };
  guard();
  try {
    await requireSafeLocalPath(workspaceRoot, context.srcFsPath, { type: 'file' });
  } catch (error) {
    if (error instanceof SafeLocalPathError) {
      throw bridgeError('unsupported_file', error);
    }
    throw error;
  }
  const store = requireStateStore();
  const detectedAt = now();
  const id = randomUUID();
  const root = await store.prepareConflict(workspaceRoot, id);
  const directory = path.join(root, id);
  const extension = path.extname(context.srcFsPath) || '.bin';
  const remoteSnapshot = path.join(directory, `remote${extension}`);
  const reportFile = path.join(directory, 'conflict.json');
  const record: ConflictRecord = {
    version: 2,
    id,
    status: 'capturing',
    revision: 1,
    reason,
    detectedAt,
    updatedAt: detectedAt,
    workspaceRoot: path.resolve(workspaceRoot),
    targetId: config?.targetId,
    encoding,
    sessionId: store.sessionId,
    batchId,
    localFile: context.srcFsPath,
    remoteFile: context.targetFsPath,
    remoteSnapshot,
    localSnapshot: null,
    reportFile,
    local: {
      mtime: context.sourceMtime,
      size: context.sourceSize,
      sha256: await hashFileOrNull(context.srcFsPath),
    },
    remote: {
      mtime: remote.mtime,
      size: remote.size,
      sha256: null,
    },
    baseline: baseline ? { mtime: baseline.mtime, size: baseline.size } : null,
  };
  const session: ConflictSession = {
    root, record, generation, serviceId: service?.id, projectGeneration: access?.generation,
    owner: scope?.ai ? scope.owner || randomUUID() : undefined,
    accessId: scope?.ai && access && 'sessionId' in access ? String(access.sessionId) : undefined,
  };
  guard();
  holdConflictPath(context.srcFsPath);
  const entry: PendingConflict = {
    session, context, scope, queue: new SerialWrites(), changed: new Set(), guard: () => {
      guard();
      if (entry.cancelled) throw codeError('cancelled', 'The original transfer was cancelled.');
    },
  };
  live.set(record.id, entry);
  try {
    await writeConflictRecord(root, record);
    await captureLocalRecovery(session, context.srcFsPath);
    guard();
    if (config?.assertCurrent) await inspectPath(context.targetFs, context.targetFsPath, FileType.File, guard);
    await captureRemoteSnapshot(session, context);
    guard();
    return session;
  } catch (error) {
    if (live.get(id) === entry) {
      signalChange(id);
      live.delete(id);
      releaseConflictPath(context.srcFsPath);
      await updateSession(session, 'failed', { result: { failedAt: now(), error: 'Conflict capture failed.' } }).catch(() => undefined);
    }
    throw error;
  }
}

async function captureRemoteSnapshot(session: ConflictSession, context: FileTransferContext): Promise<void> {
  const store = requireStateStore();
  const { root, record } = session;
  const directory = path.dirname(record.reportFile);
  const remoteSnapshot = record.remoteSnapshot!;
  const admission = await store.reserveSnapshot(record.remote.size);
  if (!admission.allowed) {
    await updateSession(session, 'pending', {
      remoteSnapshot: null,
      snapshotError: admission.reason,
    });
    return;
  }
  const temporarySnapshot = `${remoteSnapshot}.snapshot.tmp`;
  try {
    await requireSafeLocalPath(root, directory, { type: 'directory' });
    await Promise.all([
      requireSafeLocalPath(directory, temporarySnapshot, {
        allowMissingLeaf: true,
        type: 'file',
      }),
      requireSafeLocalPath(directory, remoteSnapshot, {
        allowMissingLeaf: true,
        type: 'file',
      }),
    ]);
    await fileOperations.transferFile(
      context.targetFsPath,
      temporarySnapshot,
      context.targetFs,
      localFs
    );
    const finalized = await store.finalizeSnapshot(
      admission.reservation,
      temporarySnapshot
    );
    if (!finalized.allowed) {
      await fs.promises.rm(temporarySnapshot, { force: true });
      await updateSession(session, 'pending', {
        remoteSnapshot: null,
        snapshotError: finalized.reason,
      });
      return;
    }
    await replaceSnapshot(temporarySnapshot, remoteSnapshot, directory);
    record.remote.sha256 = await hashFile(remoteSnapshot);
    await updateSession(session, 'pending', { snapshotError: undefined });
  } catch (error) {
    store.releaseSnapshot(admission.reservation);
    await fs.promises.rm(temporarySnapshot, { force: true });
    await updateSession(session, 'pending', {
      remoteSnapshot: null,
      snapshotError: cleanError(error),
    });
    logger.warn(
      `Could not capture remote conflict snapshot for ${context.targetFsPath}: ${cleanError(error)}`
    );
  }

}

async function openNativeDiff(
  session: ConflictSession,
  context: FileTransferContext
): Promise<void> {
  if (!isTerminal(session.record.status)) {
    await updateSession(session, 'reviewing');
  }
  try {
    const snapshot = session.record.remoteSnapshot;
    if (snapshot && fs.existsSync(snapshot)) {
      try {
        await requireSafeLocalPath(
          path.dirname(session.record.reportFile),
          snapshot,
          { type: 'file' }
        );
      } catch (error) {
        if (error instanceof SafeLocalPathError) {
          throw bridgeError('unsupported_file', error);
        }
        throw error;
      }
      await vscode.commands.executeCommand(
        'vscode.diff',
        vscode.Uri.file(snapshot),
        vscode.Uri.file(context.srcFsPath),
        `${path.basename(context.srcFsPath)} (remote ↔ local)`
      );
    } else {
      await diff(vscode.Uri.file(context.srcFsPath));
    }
  } catch (error) {
    logger.warn(`Could not open conflict diff for ${context.targetFsPath}: ${cleanError(error)}`);
    throw error;
  }
}

async function replaceSnapshot(
  source: string,
  destination: string,
  root: string
): Promise<void> {
  await Promise.all([
    requireSafeLocalPath(root, source, { type: 'file' }),
    requireSafeLocalPath(root, destination, { allowMissingLeaf: true, type: 'file' }),
  ]);
  await fs.promises.rename(source, destination);
}

async function refreshRemoteSnapshot(
  session: ConflictSession,
  context: FileTransferContext,
  remote: Pick<FileStats, 'mtime' | 'size'>
): Promise<{ changed: boolean; supersededSnapshot?: string }> {
  const store = requireStateStore();
  const directory = path.dirname(session.record.reportFile);
  const extension = path.extname(context.srcFsPath) || '.bin';
  const permanent = path.join(directory, `remote-${randomUUID()}${extension}`);
  const temporary = path.join(directory, `remote-check-${randomUUID()}${extension}`);
  await requireSafeLocalPath(session.root, directory, { type: 'directory' });
  await Promise.all([
    requireSafeLocalPath(directory, permanent, { allowMissingLeaf: true, type: 'file' }),
    requireSafeLocalPath(directory, temporary, { allowMissingLeaf: true, type: 'file' }),
  ]);
  const admission = await store.reserveSnapshot(remote.size);
  if (!admission.allowed) {
    const supersededSnapshot = session.record.remoteSnapshot || undefined;
    session.record.remoteSnapshot = null;
    session.record.snapshotError = admission.reason;
    return { changed: true, supersededSnapshot };
  }
  try {
    await fileOperations.transferFile(
      context.targetFsPath,
      temporary,
      context.targetFs,
      localFs
    );
    const finalized = await store.finalizeSnapshot(admission.reservation, temporary);
    if (!finalized.allowed) {
      await fs.promises.rm(temporary, { force: true });
      const supersededSnapshot = session.record.remoteSnapshot || undefined;
      session.record.remoteSnapshot = null;
      session.record.snapshotError = finalized.reason;
      return { changed: true, supersededSnapshot };
    }
    const remoteHash = await hashFile(temporary);
    const changed = remoteHash !== session.record.remote.sha256;
    let supersededSnapshot: string | undefined;
    if (changed || !session.record.remoteSnapshot) {
      supersededSnapshot = session.record.remoteSnapshot || undefined;
      await replaceSnapshot(temporary, permanent, directory);
      session.record.remoteSnapshot = permanent;
    } else {
      await fs.promises.unlink(temporary);
    }
    session.record.remote = {
      mtime: remote.mtime,
      size: remote.size,
      sha256: remoteHash,
    };
    session.record.snapshotError = undefined;
    return { changed, supersededSnapshot };
  } catch (error) {
    store.releaseSnapshot(admission.reservation);
    const supersededSnapshot = session.record.remoteSnapshot || undefined;
    session.record.remoteSnapshot = null;
    session.record.snapshotError = cleanError(error);
    try {
      await fs.promises.unlink(temporary);
    } catch (_cleanupError) {
      // Nothing else to clean up.
    }
    return { changed: true, supersededSnapshot };
  }
}

async function removeSupersededSnapshot(
  session: ConflictSession,
  supersededSnapshot?: string
): Promise<void> {
  if (
    !supersededSnapshot ||
    supersededSnapshot === session.record.remoteSnapshot ||
    path.dirname(supersededSnapshot) !== path.dirname(session.record.reportFile)
  ) {
    return;
  }
  try {
    await fs.promises.rm(supersededSnapshot, { force: true });
  } catch (error) {
    logger.warn(
      `Could not remove superseded conflict snapshot ${path.basename(supersededSnapshot)}: ${cleanError(error)}`
    );
  }
}

export async function revalidateConflict(
  session: ConflictSession,
  context: FileTransferContext,
  allowedLocalHash?: string
): Promise<{ valid: boolean; revision: number }> {
  const guard = live.get(session.record.id)?.guard;
  guard?.();
  let localStat: fs.Stats;
  try {
    localStat = (await requireSafeLocalPath(
      session.record.workspaceRoot,
      context.srcFsPath,
      { type: 'file' }
    ))!;
  } catch (error) {
    if (error instanceof SafeLocalPathError) {
      throw bridgeError('unsupported_file', error);
    }
    throw error;
  }
  const localHash = await hashFileOrNull(context.srcFsPath);
  const localChanged =
    localHash !== session.record.local.sha256 && localHash !== allowedLocalHash;
  let remoteChanged = false;
  let supersededSnapshot: string | undefined;
  let remoteMissing = false;
  let remote: FileStats | undefined;

  try {
    if (session.record.targetId) {
      remote = await inspectPath(context.targetFs, context.targetFsPath, FileType.File, guard);
      if (!remote) remoteMissing = true;
    } else remote = await context.targetFs.lstat(context.targetFsPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      remoteMissing = true;
    } else {
      throw error;
    }
  }

  if (remoteMissing) {
    const stateChanged =
      !session.record.remoteMissingAt ||
      localChanged ||
      Boolean(session.record.candidate) ||
      Boolean(session.record.decision) ||
      Boolean(session.record.result) ||
      session.record.staleReason !==
        [localChanged ? 'local-changed' : '', 'remote-missing']
          .filter(Boolean)
          .join(',');
    if (stateChanged) {
      session.record.revision += 1;
    }
    session.record.remoteMissingAt ||= now();
    session.record.local = {
      mtime: localStat.mtimeMs,
      size: localStat.size,
      sha256: localHash,
    };
    session.record.decision = undefined;
    session.record.candidate = undefined;
    session.record.result = undefined;
    session.record.staleReason = [
      localChanged ? 'local-changed' : '',
      'remote-missing',
    ]
      .filter(Boolean)
      .join(',');
    await updateSession(session, 'pending');
    return { valid: false, revision: session.record.revision };
  }

  if (remote) {
    // Revalidate content before a conflict decision, even within one server timestamp tick.
    const refreshed = await refreshRemoteSnapshot(session, context, remote);
    remoteChanged = refreshed.changed;
    supersededSnapshot = refreshed.supersededSnapshot;
  }
  guard?.();

  if (localChanged || remoteChanged) {
    session.record.revision += 1;
    session.record.local = {
      mtime: localStat.mtimeMs,
      size: localStat.size,
      sha256: localHash,
    };
    session.record.decision = undefined;
    session.record.candidate = undefined;
    session.record.result = undefined;
    session.record.staleReason = [
      localChanged ? 'local-changed' : '',
      remoteChanged ? 'remote-changed' : '',
    ]
      .filter(Boolean)
      .join(',');
    await updateSession(session, 'pending');
    await removeSupersededSnapshot(session, supersededSnapshot);
    return { valid: false, revision: session.record.revision };
  }

  if (remote) {
    session.record.remote.mtime = remote.mtime;
    session.record.remote.size = remote.size;
  }
  session.record.local = {
    mtime: localStat.mtimeMs,
    size: localStat.size,
    sha256: localHash,
  };
  context.sourceMtime = localStat.mtimeMs;
  context.sourceSize = localStat.size;
  session.record.staleReason = undefined;
  await writeConflictRecord(session.root, session.record);
  await removeSupersededSnapshot(session, supersededSnapshot);
  return { valid: true, revision: session.record.revision };
}

function conflictDetail(reason: UploadConflictReason): string {
  switch (reason) {
    case 'remote-changed':
      return 'The remote modification time or byte size no longer matches the last observed version.';
    case 'baseline-missing':
      return 'This existing remote file differs from local metadata, but no previous remote baseline is stored yet.';
    case 'timestamp-unavailable':
      return 'The FTP server did not provide an exact remote modification time, so a safe comparison is not possible.';
  }
}

function showQuickPickOnce(
  session: ConflictSession,
  context: FileTransferContext
): Promise<ConflictDecisionAction | 'open_diff' | 'troubleshoot' | 'copy_agent_prompt' | undefined> {
  return new Promise(resolve => {
    activeQuickPicks.get(session.record.id)?.hide();
    const quickPick = vscode.window.createQuickPick();
    quickPick.title = `SFTP/FTP Sync + AI Conflict Resolution blocked upload of ${path.basename(context.srcFsPath)}`;
    quickPick.placeholder = conflictDetail(session.record.reason);
    quickPick.ignoreFocusOut = true;
    quickPick.items = [
      { label: 'Open Diff', description: 'Compare the captured remote file with local content' },
      { label: 'Copy Agent Prompt', description: 'Copy a request for your editor agent' },
      { label: 'Troubleshoot', description: 'Open the bundled recovery guide' },
      { label: 'Overwrite', description: 'Upload this file' },
      { label: 'Overwrite All', description: 'Upload every remaining conflict in this batch' },
      { label: 'Cancel upload', description: 'Keep the remote file unchanged' },
    ];
    activeQuickPicks.set(session.record.id, quickPick);
    let finished = false;
    const finish = (
      value: ConflictDecisionAction | 'open_diff' | 'troubleshoot' | 'copy_agent_prompt' | undefined
    ) => {
      if (finished) {
        return;
      }
      finished = true;
      activeQuickPicks.delete(session.record.id);
      accepted.dispose();
      hidden.dispose();
      quickPick.dispose();
      resolve(value);
    };
    const accepted = quickPick.onDidAccept(() => {
      const label = quickPick.selectedItems[0]?.label;
      if (label === 'Copy Agent Prompt') {
        finish('copy_agent_prompt');
      } else if (label === 'Open Diff') {
        finish('open_diff');
      } else if (label === 'Troubleshoot') {
        finish('troubleshoot');
      } else if (label === 'Overwrite') {
        finish('overwrite');
      } else if (label === 'Overwrite All') {
        finish('overwrite_all');
      } else if (label === 'Cancel upload') {
        finish('cancel');
      }
    });
    const hidden = quickPick.onDidHide(() => {
      finish(undefined);
    });
    quickPick.show();
  });
}

export async function showConflictActions(id: string): Promise<void> {
  const entry = live.get(id);
  // A palette command starts outside the originating upload's async scope.
  // It can finish that decision while Finish and Switch rejects new work.
  if (entry?.scope && !activeScope()) return inScope(entry.scope, () => showConflictActions(id));
  if (!entry?.context || isTerminal(entry.session.record.status)) {
    const item = activityStore.conflictItem(id);
    if (item) await vscode.window.showInformationMessage(`Conflict ${item.conflict?.status || 'unavailable'}. This upload cannot be resumed; start a new transfer after reviewing the file.`);
    return;
  }
  entry.guard();
  const { session, context } = entry;
  const revision = session.record.revision;
  const choice = await showQuickPickOnce(session, context);
  if (!choice || !entry.context || !['pending', 'reviewing'].includes(session.record.status)) return;
  entry.guard();
  if (choice === 'open_diff') await openNativeDiff(session, context);
  else if (choice === 'troubleshoot') await vscode.commands.executeCommand(COMMAND_OPEN_TROUBLESHOOTING,
    session.record.reason === 'timestamp-unavailable' ? 'ftp-timestamps' : 'conflicts');
  else if (choice === 'copy_agent_prompt') {
    await vscode.env.clipboard.writeText(`Resolve SFTP/FTP upload conflict ${session.record.id}. Read both versions and the diff through the conflict MCP tools, preserve the remote changes and my intended local edits, submit the merged local content, and wait for terminal status uploaded. Refresh stale revisions before making a decision.`);
  } else if (choice) {
    await entry.queue.run(async () => {
      if (!entry.context) return;
      entry.guard();
      const decision = await acceptDecision(session, context, choice, 'cursor', revision);
      if (decision.accepted) finishDecision(entry, choice);
      else if (decision.stale) void vscode.window.showWarningMessage('The file changed. Review the current conflict before choosing again.');
    });
  }
}

function isDirtyDocument(file: string): boolean {
  const target = pathKey(file);
  return getOpenTextDocuments().some(
    document =>
      !document.isClosed &&
      document.isDirty &&
      pathKey(document.uri.fsPath) === target
  );
}

async function requireMutableLocalFile(
  session: ConflictSession
): Promise<fs.Stats> {
  if (isTerminal(session.record.status) || session.record.status === 'resolving' || session.record.status === 'uploading') {
    throw new Error('terminal_or_resolving');
  }
  if (isDirtyDocument(session.record.localFile)) {
    throw new Error('dirty_buffer');
  }
  try {
    return (await requireSafeLocalPath(
      session.record.workspaceRoot,
      session.record.localFile,
      { type: 'file' }
    ))!;
  } catch (error) {
    if (!(error instanceof SafeLocalPathError)) {
      throw error;
    }
    throw bridgeError('unsupported_file', error);
  }
}

async function replaceLocalAtomically(
  session: ConflictSession, bytes: Buffer, mode: number, control: ConflictControl
): Promise<void> {
  const { localFile: file, workspaceRoot, local } = session.record;
  const temporary = path.join(path.dirname(file), '.sftp-sync-' + randomUUID() + '.tmp');
  await requireSafeLocalPath(workspaceRoot, temporary, { allowMissingLeaf: true, type: 'file' });
  control.check();
  const staged = await fs.promises.open(temporary, 'wx', 0o600);
  let replaced = false;
  try {
    try {
      await staged.writeFile(bytes);
      await staged.chmod(mode & 0o777);
      await staged.sync();
    } finally { await staged.close(); }
    await commitDownload(file, temporary, async () => {
      control.check();
      await control.beforeSend();
      try {
        await requireMutableLocalFile(session);
        await requireSafeLocalPath(workspaceRoot, temporary, { type: 'file' });
        if (await hashFile(temporary) !== digest(bytes) || await hashFile(file) !== local.sha256) throw new Error('stale');
        control.check();
        if (isDirtyDocument(file)) throw new Error('dirty_buffer');
        // One rename keeps the original in place on failure. Never move or
        // unlink it first, including on Windows.
        await fs.promises.rename(temporary, file);
        replaced = true;
      } catch (error) {
        await control.refused();
        throw error;
      }
    });
    await control.confirmed();
    control.check();
  } finally {
    if (!replaced) {
      const current = await requireSafeLocalPath(workspaceRoot, temporary, { type: 'file', allowMissingLeaf: true })
        .catch(() => undefined);
      if (current) await fs.promises.unlink(temporary).catch(() => undefined);
    }
  }
}

async function requireRecoverySnapshot(session: ConflictSession): Promise<void> {
  if (!session.record.localSnapshot) {
    throw new Error('recovery_unavailable');
  }
  try {
    await requireSafeLocalPath(
      path.dirname(session.record.reportFile),
      session.record.localSnapshot,
      { type: 'file' }
    );
    if (!session.record.recoverySha256 ||
        await hashFile(session.record.localSnapshot) !== session.record.recoverySha256) {
      throw new Error('recovery_unavailable');
    }
  } catch (error) {
    if (error instanceof SafeLocalPathError) {
      throw bridgeError('recovery_unavailable', error);
    }
    throw error;
  }
}

async function submitLocalCandidate(
  session: ConflictSession,
  context: FileTransferContext,
  request: Extract<ConflictRequest, { kind: 'submit_local' }>,
  control: ConflictControl
): Promise<void> {
  if (request.expectedRevision !== session.record.revision) {
    throw new Error('stale');
  }
  if (Buffer.byteLength(request.content, 'utf8') > MAX_CANDIDATE_BYTES || request.content.includes('\0')) {
    throw new Error('invalid_content');
  }
  const stat = await requireMutableLocalFile(session);
  const currentHash = await hashFile(session.record.localFile);
  if (
    currentHash !== session.record.local.sha256 ||
    currentHash !== request.expectedLocalSha256
  ) {
    await revalidateConflict(session, context);
    throw new Error('stale');
  }
  await captureLocalRecovery(session, session.record.localFile);
  if (!session.record.localSnapshot) {
    await writeConflictRecord(session.root, session.record);
    throw new Error('recovery_unavailable');
  }
  await requireRecoverySnapshot(session);
  // The text contract excludes the service BOM. Preserve it in the file
  // and in the candidate hash, including on an empty replacement.
  const header = Buffer.alloc(11);
  const source = await fs.promises.open(session.record.localFile, 'r');
  try { await source.read(header, 0, header.length, 0); } finally { await source.close(); }
  const encoding = session.record.encoding || 'utf-8';
  const bom = textBom(header, encoding);
  const bytes = encodeText(bom && request.content.startsWith('\ufeff') ? request.content.slice(1) : request.content, encoding, bom);
  if (bytes.length > MAX_CANDIDATE_BYTES) throw new Error('invalid_content');
  control.check();
  if (!(await revalidateConflict(session, context)).valid) throw new Error('stale');
  control.check();
  try {
    await replaceLocalAtomically(session, bytes, stat.mode, control);
  } catch (error) {
    if (error instanceof SafeLocalPathError) {
      throw bridgeError('unsupported_file', error);
    }
    throw error;
  }
  const updated = await requireMutableLocalFile(session);
  const candidateHash = await hashFile(session.record.localFile);
  if (candidateHash !== digest(bytes)) {
    await revalidateConflict(session, context);
    throw new Error('stale');
  }
  session.record.revision += 1;
  session.record.local = {
    mtime: updated.mtimeMs,
    size: updated.size,
    sha256: candidateHash,
  };
  session.record.candidate = {
    source: 'submitted',
    sha256: candidateHash,
    preparedAt: now(),
  };
  session.record.staleReason = undefined;
  context.sourceMtime = updated.mtimeMs;
  context.sourceSize = updated.size;
  await updateSession(session, 'pending');
}

async function acknowledgeLocalCandidate(
  session: ConflictSession,
  context: FileTransferContext,
  request: Extract<ConflictRequest, { kind: 'acknowledge_local' }>,
  control: ConflictControl
): Promise<void> {
  if (request.expectedRevision !== session.record.revision) {
    throw new Error('stale');
  }
  const stat = await requireMutableLocalFile(session);
  await requireRecoverySnapshot(session);
  const hash = await hashFile(session.record.localFile);
  if (hash !== request.expectedLocalSha256) {
    await revalidateConflict(session, context);
    throw new Error('stale');
  }
  const remoteValidation = await revalidateConflict(session, context, hash);
  if (!remoteValidation.valid) {
    throw new Error('stale');
  }
  await requireMutableLocalFile(session);
  if (await hashFile(session.record.localFile) !== hash) {
    await revalidateConflict(session, context);
    throw new Error('stale');
  }
  control.check();
  await control.beforeSend();
  control.check();
  session.record.revision += 1;
  session.record.local = {
    mtime: stat.mtimeMs,
    size: stat.size,
    sha256: hash,
  };
  session.record.candidate = {
    source: 'acknowledged',
    sha256: hash,
    preparedAt: now(),
  };
  session.record.staleReason = undefined;
  context.sourceMtime = stat.mtimeMs;
  context.sourceSize = stat.size;
  await updateSession(session, 'pending');
  await control.confirmed();
}

async function acceptDecision(
  session: ConflictSession,
  context: FileTransferContext,
  action: ConflictDecisionAction,
  source: ConflictDecisionSource,
  expectedRevision: number,
  requestId?: string,
  control?: ConflictControl
): Promise<{ accepted: boolean; stale: boolean; error?: string }> {
  if (!['pending', 'reviewing'].includes(session.record.status)) {
    return { accepted: false, stale: false, error: 'already_resolved' };
  }
  if (expectedRevision !== session.record.revision) return { accepted: false, stale: true };
  if (action !== 'cancel') {
    if (source === 'mcp' && !session.record.candidate) {
      return { accepted: false, stale: false, error: 'candidate_required' };
    }
    await requireMutableLocalFile(session);
    const validation = await revalidateConflict(session, context);
    if (!validation.valid ||
        (source === 'mcp' && session.record.candidate?.sha256 !== session.record.local.sha256)) {
      return { accepted: false, stale: true };
    }
    if (!session.record.remote.sha256 || !session.record.local.sha256) {
      return { accepted: false, stale: false, error: 'snapshot_unavailable' };
    }
  }
  live.get(session.record.id)?.guard();
  control?.check();
  await control?.beforeSend();
  control?.check();
  const acceptedAt = now();
  const decision: ConflictDecision = { requestId, action, source, requestedAt: acceptedAt, acceptedAt };
  const previous = { ...session.record };
  try {
    if (action === 'cancel') {
      await updateSession(session, 'cancelled', { decision, result: { cancelledAt: acceptedAt } });
    } else {
      await updateSession(session, 'resolving', { decision });
    }
  } catch (error) {
    session.record = previous;
    await control?.refused();
    throw error;
  }
  return { accepted: true, stale: false };
}

function finishDecision(entry: PendingConflict, decision: ConflictDecisionAction): void {
  const { session } = entry;
  activeQuickPicks.get(session.record.id)?.hide();
  entry.release?.();
  entry.release = undefined;
  entry.context = undefined;
  entry.scope = undefined;
  if (decision === 'cancel') releaseConflictPath(session.record.localFile);
  entry.finish?.(decision);
  entry.finish = undefined;
  entry.guard = () => { throw codeError('already_resolved', 'This conflict already has a decision.'); };
  signalChange(session.record.id);
}

const messages: Record<string, string> = {
  already_resolved: 'Another decision already won this conflict.',
  stale: 'The file or revision changed. Read the current conflict and both versions again.',
  dirty_buffer: 'Save or revert the unsaved editor buffer first.',
  unsupported_file: 'Only regular files without symbolic links are supported.',
  invalid_content: 'Use representable text within the candidate byte limit.',
  encoding_unsupported: 'Use UTF-8 or Windows-1251 for a reversible text change.',
  encoding_unrepresentable: 'The merged text cannot be saved in the selected encoding.',
  binary_unsupported: 'Use a byte-preserving manual transfer for binary files.',
  recovery_unavailable: 'A required local recovery snapshot could not be verified.',
  snapshot_unavailable: 'The remote version could not be verified.',
  candidate_required: 'Submit or acknowledge merged content before requesting upload.',
  write_failed: 'The local change could not be confirmed. Compare the saved bytes before proceeding.',
  terminal_or_resolving: 'This conflict is already being resolved.',
};

/** The only programmatic decision path. Nothing is written to a request queue.
 * A caller rechecks its authenticated exchange while waiting behind a UI choice. */
export async function applyConflictRequest(
  session: ConflictSession, request: ConflictRequest, control: ConflictControl
) {
  const entry = live.get(session.record.id);
  const response = (error?: string) => ({
    version: CONFLICT_PROTOCOL_VERSION, requestId: request.requestId, conflictId: session.record.id,
    revision: session.record.revision, status: session.record.status, respondedAt: now(),
    accepted: !error,
    ...(error ? { error, message: messages[error], stale: error === 'stale' } : {}),
    ...(!error && request.kind !== 'resolve' ? { candidateSha256: session.record.candidate?.sha256 } : {}),
  });
  control.check();
  if (!entry || entry.session !== session || session.generation !== bridgeGeneration) return response('already_resolved');
  return entry.queue.run(async () => {
    control.check();
    const context = entry.context;
    if (!context || !['pending', 'reviewing'].includes(session.record.status)) return response('already_resolved');
    if (request.expectedRevision !== session.record.revision) return response('stale');
    const guarded: ConflictControl = {
      check: () => { entry.guard(); control.check(); },
      beforeSend: () => control.beforeSend(),
      confirmed: () => control.confirmed(),
      refused: () => control.refused(),
    };
    try {
      guarded.check();
      if (request.kind === 'resolve') {
        const action = request.action === 'upload' ? 'overwrite' : 'cancel';
        const result = await acceptDecision(session, context, action, 'mcp', request.expectedRevision, request.requestId, guarded);
        if (!result.accepted) return response(result.stale ? 'stale' : result.error || 'already_resolved');
        const reply = response();
        finishDecision(entry, action);
        await control.confirmed();
        return reply;
      }
      if (request.kind === 'submit_local') await submitLocalCandidate(session, context, request, guarded);
      else await acknowledgeLocalCandidate(session, context, request, guarded);
      guarded.check();
      return response();
    } catch (error) {
      control.check();
      if (error?.code === 'session_revoked' || error?.code === 'cancelled') throw error;
      if (Object.prototype.hasOwnProperty.call(messages, error?.code)) return response(error.code);
      const code = error instanceof Error && Object.prototype.hasOwnProperty.call(messages, error.message)
        ? error.message : 'write_failed';
      return response(code);
    }
  });
}

export async function waitForConflictDecision(
  session: ConflictSession, _context: FileTransferContext
): Promise<ConflictDecisionAction> {
  const entry = live.get(session.record.id);
  if (!entry || entry.session !== session || session.generation !== bridgeGeneration) return 'cancel';
  if (session.record.decision) return session.record.decision.action;
  const group = currentActivity()?.group;
  const signal = activeScope()?.signal;
  return new Promise<ConflictDecisionAction>(resolve => {
    const cancel = () => {
      if (!entry.context || entry.cancelled) return;
      entry.cancelled = true;
      void entry.queue.run(async () => {
        if (!entry.context || session.generation !== bridgeGeneration) return;
        try { await updateSession(session, 'cancelled', { result: { cancelledAt: now() } }); }
        catch { logger.warn('The cancelled upload requires a history check.'); }
        finishDecision(entry, 'cancel');
      });
    };
    entry.finish = decision => {
      if (decision === 'cancel' && group && !group.cancelRequested) activityStore.cancel(group.id);
      resolve(decision);
    };
    entry.release = () => {
      group?.cancellations.delete(cancel);
      signal?.removeEventListener('abort', cancel);
    };
    group?.cancellations.add(cancel);
    signal?.addEventListener('abort', cancel, { once: true });
    if (group?.cancelRequested || signal?.aborted) cancel();
  });
}

export async function acceptBatchOverwrite(
  session: ConflictSession, context: FileTransferContext
): Promise<boolean> {
  const entry = live.get(session.record.id);
  if (!entry || entry.session !== session) return false;
  return entry.queue.run(async () => {
    const accepted = await acceptDecision(session, context, 'overwrite_all', 'batch', session.record.revision);
    if (accepted.accepted) finishDecision(entry, 'overwrite_all');
    return accepted.accepted;
  });
}

export async function markConflictUploading(session: ConflictSession): Promise<ConflictReportRef> {
  const entry = live.get(session.record.id);
  if (!entry || entry.session !== session || session.generation !== bridgeGeneration || !stateStore) {
    throw new Error('Conflict bridge session expired.');
  }
  await updateSession(session, 'uploading');
  if (session.generation !== bridgeGeneration || !stateStore) throw new Error('Conflict bridge session expired.');
  if (entry.context) finishDecision(entry, 'overwrite');
  return { root: session.root, id: session.record.id, generation: session.generation };
}

async function updateConflictByReference(
  reference: ConflictReportRef, status: ConflictStatus, changes: Partial<ConflictRecord>
): Promise<void> {
  const entry = live.get(reference.id);
  if (!entry || reference.generation !== bridgeGeneration || entry.session.root !== reference.root ||
      isTerminal(entry.session.record.status)) return;
  try { await updateSession(entry.session, status, changes); }
  finally {
    if (isTerminal(status) && reference.generation === bridgeGeneration) {
      releaseConflictPath(entry.session.record.localFile);
      signalChange(reference.id);
      const old = [...live.values()].filter(row => isTerminal(row.session.record.status));
      const limit = stateStore?.policy.maxInactivePerWorkspace ?? 250;
      for (const expired of old.slice(0, Math.max(0, old.length - limit))) live.delete(expired.session.record.id);
    }
  }
}

export async function markConflictUploaded(reference: ConflictReportRef): Promise<void> {
  const uploadedAt = now();
  await updateConflictByReference(reference, 'uploaded', {
    result: { uploadedAt },
  });
}

export async function markConflictFailed(
  reference: ConflictReportRef,
  error: unknown
): Promise<void> {
  const failedAt = now();
  await updateConflictByReference(reference, 'failed', {
    result: { failedAt, error: cleanError(error) },
  });
}
