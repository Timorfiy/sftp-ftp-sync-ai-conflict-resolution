import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import type { Memento } from 'vscode';
import type { ServiceConfig } from '../core/fileService';
import { localPathKey } from '../helper/localPaths';
import { absolutePath, customActions } from '../ssh/actionSettings';
import { codeError, digest, readPrivate, SerialWrites, writePrivate } from './storage';

const name = z.string().min(1).max(512).regex(/^[^\p{Cc}]+$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const fileActions = ['metadata', 'read', 'create', 'createParents', 'write', 'rename', 'move', 'delete'] as const;
export type FileAction = typeof fileActions[number];
const port = z.number().int().min(1).max(65535);
const auth = z.strictObject({
  host: name, username: name, port, privateKeyPath: name.optional(), agent: name.optional(),
  networkInterface: name.optional(), interactiveAuth: z.boolean().optional(),
});
const binding = auth.extend({
  name, remotePath: name, workingDirectory: name.optional(), connectTimeout: z.number().int().positive().optional(),
  keepalive: z.number().int().min(0).optional(), hop: z.array(auth).max(16).optional(),
  ignore: z.array(name).optional(),
  backup: z.strictObject({
    enabled: z.boolean(), versions: z.number().int().min(0), location: z.enum(['local', 'remote']),
    folder: name, onDelete: z.boolean(),
  }),
});
const database = z.strictObject({
  databaseId: z.string().uuid(), alias: name, host: name, port, username: name,
  schema: name, tls: z.boolean(), caPath: name.optional(),
  policy: z.enum(['disabled', 'readOnly', 'askEveryTime', 'fullAccess']),
});
const tunnel = z.strictObject({
  id: z.string().uuid(), name, host: name, port, localPort: z.number().int().min(0).max(65535),
  bind: z.enum(['127.0.0.1', '::1']),
});
export const policySchema = z.strictObject({
  environment: z.enum(['DEV', 'PROD', 'unknown']),
  connectionMode: z.enum(['automatic', 'manual']),
  aiAccess: z.enum(['disabled', 'manual', 'onConnect']).optional(),
  // Only a private, exact prior grant can take this branch. 0.10.0 itself
  // did not emit such evidence, so installing it is never sufficient.
  legacyFileGrant: z.strictObject({ targetId: hash, bucket: hash, version: z.literal('0.10.0') }).optional(),
  revoked: z.boolean(),
  automationConfirmed: z.boolean(),
  files: z.array(z.strictObject({ path: name, actions: z.array(z.enum(fileActions)) })),
  askChanges: z.boolean(),
  sshCommands: z.enum(['disabled', 'askEveryTime', 'approvedActions', 'fullAccess']),
  autoServices: z.boolean(),
  workingDirectory: name.optional(),
  directoryConfirmed: z.boolean(),
  privateDirectory: name.optional(),
  privateBackupConfirmed: z.boolean(),
  privateBackupFolder: name.optional(),
  directOverwrite: z.boolean(),
  actions: z.record(z.string(), hash),
  actionPins: z.record(z.string(), hash).optional(),
  errorLog: absolutePath.optional(),
  customActions: customActions.optional(),
  databases: z.array(database).refine(rows => new Set(rows.map(row => row.databaseId)).size === rows.length),
  tunnels: z.array(tunnel).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  timeoutSeconds: z.number().int().min(1).max(86400),
  approvedHooks: z.record(z.string(), hash),
  targetConfirmed: z.boolean(),
});
export type Policy = z.infer<typeof policySchema>;
export type Database = z.infer<typeof database>;
export type Tunnel = z.infer<typeof tunnel>;
export type RemoteBinding = z.infer<typeof binding>;
const connection = z.strictObject({
  id: z.string().uuid(), localKey: hash.optional(), label: name, fileMode: z.enum(['local', 'remote']),
  remote: binding.optional(), profile: name.nullable(), encoding: z.enum(['utf-8', 'windows-1251']),
  remoteProfiles: z.record(name, binding).optional(),
  localProfile: name.nullable().optional(),
  saveBehavior: z.enum(['local', 'server']), blocked: z.boolean(),
  targets: z.record(hash, policySchema),
  lastTarget: z.record(z.string(), hash),
  encodings: z.record(hash, z.enum(['utf-8', 'windows-1251'])),
});
const stateSchema = z.strictObject({
  version: z.literal(1), bucket: hash, emergency: z.boolean(), connections: z.array(connection),
});
export type SavedConnection = z.infer<typeof connection>;
export type FolderState = z.infer<typeof stateSchema>;

export function newConnection(label: string, localKey?: string, profile?: string | null): SavedConnection {
  return {
    id: randomUUID(), label, fileMode: localKey ? 'local' : 'remote',
    profile: profile || null, localKey, encoding: 'utf-8', saveBehavior: 'local',
    blocked: false, targets: {}, lastTarget: {}, encodings: {},
  };
}
export function defaultPolicy(remote: boolean, pauseAutomation = false): Policy {
  return {
    environment: 'unknown', connectionMode: remote ? 'manual' : 'automatic', revoked: false,
    automationConfirmed: !pauseAutomation, files: [], askChanges: true, sshCommands: 'disabled', autoServices: false,
    directoryConfirmed: false, privateBackupConfirmed: false, directOverwrite: false, actions: {},
    databases: [], tunnels: [], timeoutSeconds: 120, approvedHooks: {}, targetConfirmed: true,
  };
}

function route(option: any) {
  if (!option) return null;
  const { host, port, username, agent, privateKeyPath, networkInterface, secure, secureOptions,
    protocol, remotePath, workingDirectory, sshConfigPath } = option;
  return { host: host?.toLowerCase(), port, username, agent, privateKeyPath, networkInterface,
    secure, secureOptions, protocol, remotePath, workingDirectory, sshConfigPath,
    hop: (Array.isArray(option.hop) ? option.hop : option.hop ? [option.hop] : []).map(route) };
}
/** A connection has a stable ID. A changed route must not inherit that ID's permissions. */
export function targetKey(saved: SavedConnection, profile: string | null, resolved: ServiceConfig, ssh?: unknown) {
  return digest(JSON.stringify([saved.id, saved.fileMode, profile, route(resolved), route(ssh)]));
}

export function localIdentity(config: {context?: string; name?: string}) {
  return digest(JSON.stringify([path.normalize(config.context || '.'), config.name || '']));
}

export function folderBucket(workspace: string) {
  const resolved = fs.realpathSync.native(workspace);
  return digest(localPathKey(resolved));
}

export class FolderStore {
  readonly bucket: string;
  private readonly file: string;
  private readonly marker: string;
  private readonly queue = new SerialWrites();
  state: FolderState;
  failed = false;
  constructor(readonly root: string, readonly workspace: string, private markerStore: Memento) {
    this.bucket = folderBucket(workspace);
    this.file = path.join(root, 'bindings', this.bucket + '.state');
    this.marker = 'access-bound.' + this.bucket;
    this.state = { version: 1, bucket: this.bucket, emergency: false, connections: [] };
  }
  async load() {
    try {
      const loaded = await readPrivate(this.file);
      if (loaded === undefined) {
        if (this.markerStore.get(this.marker)) throw new Error('Missing binding.');
        return;
      }
      const state = stateSchema.parse(loaded);
      if (state.bucket !== this.bucket || new Set(state.connections.map(c => c.id)).size !== state.connections.length) {
        throw new Error('Invalid binding.');
      }
      this.state = state;
    } catch {
      this.failed = true;
      throw codeError('state_invalid', 'Project access settings cannot be verified. Restore the private binding or open Set Up Project Access.');
    }
  }
  async savedElsewhere() {
    const directory = path.dirname(this.file);
    const names = await fs.promises.readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const choices: SavedConnection[] = [];
    for (const file of names) {
      if (!/^[a-f0-9]{64}\.state$/.test(file) || path.basename(this.file) === file) continue;
      try {
        const saved = stateSchema.parse(await readPrivate(path.join(directory,file)));
        if (saved.bucket + '.state' === file) choices.push(...saved.connections);
      } catch { /* Do not offer incomplete or damaged bindings for a new folder. */ }
    }
    return choices;
  }
  async save() {
    if (this.failed) throw codeError('state_invalid', 'Restore the private project binding first.');
    try {
      const snapshot = stateSchema.parse(this.state);
      await this.queue.run(async () => {
        await writePrivate(this.file, snapshot);
        if (!this.markerStore.get(this.marker)) await this.markerStore.update(this.marker, true);
      });
    } catch {
      this.failed = true;
      throw codeError('state_unavailable', 'Access settings could not be saved. Check storage permissions and free space.');
    }
  }
  async resetDamaged() {
    if (!this.failed) return;
    await fs.promises.rename(this.file, this.file + '.' + randomUUID() + '.preserved').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    this.state = { version: 1, bucket: this.bucket, emergency: true, connections: [] };
    this.failed = false;
    await this.save();
  }
  flush() { return this.queue.flush(); }
}
