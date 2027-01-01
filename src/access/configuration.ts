import * as fs from 'fs';
import * as sshConfig from 'ssh-config';
import { LRUCache } from 'lru-cache';
import { Uri } from 'vscode';
import { z } from 'zod';
import definitions from '../../schema/definitions.json';
import type { FileServiceConfig } from '../core/fileService';
import upath from '../core/upath';
import { SETTING_KEY_REMOTE } from '../constants';
import { TypedFailure } from '../errors/actionable';
import { resolvePath } from '../helper/paths';
import { getUserSetting } from '../host';
import { BASE_IGNORE_PATTERNS } from '../modules/ignorePresets';
import { ftpsOptions } from './transportOptions';
import { localIdentity } from './state';

type Options = Record<string, any>;
type Destination = Options & { protocol: string; host: string; username: string; port: number };
export interface ConfigurationIssue { path: string; message: string; fix: string }
export interface ConfigurationResult {
  valid: boolean;
  errors: ConfigurationIssue[];
  warnings: ConfigurationIssue[];
  unchecked: string[];
}

const { rootOption, option, host, ftp, sftp, $defs } = definitions;
const common = {
  ...rootOption.properties, ...option.properties, ...host.properties,
  protocol: { enum: ['sftp', 'ftp'], default: 'sftp', description: 'File transport. FTPS uses ftp with secure.' },
};
const properties: Options = {
  ...common, ...sftp.properties, ...ftp.properties,
  profiles: { type: 'object', description: definitions.connection.properties.profiles.description },
};
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const record = (value: unknown): value is Options =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const pick = (obj: Options, fields: string[]) => Object.fromEntries(
  fields.filter(key => own(obj, key) && obj[key] !== undefined).map(key => [key, obj[key]])
);

// Validate against the same field descriptions shipped to the editor. Do not
// consume Zod's parsed output: defaults must wait for profiles and references.
function fieldValidator(fields: Options) {
  return z.fromJSONSchema({ type: 'object', properties: fields, additionalProperties: false, $defs } as any);
}
const connectionFields = fieldValidator(properties);
const profileFields = fieldValidator(pick(properties, definitions.profile.propertyNames.enum));
const initial = Object.fromEntries(Object.entries(properties)
  .filter(([key, value]) => key !== 'watcher' && key !== 'ftpKeepAliveInterval' && value.default !== undefined)
  .map(([key, value]) => [key, value.default]));

export function createNewConfigTemplate(ignore: string[] = BASE_IGNORE_PATTERNS) {
  return {
    name: 'My Server', host: 'localhost', protocol: 'sftp', port: 22, username: 'username',
    remotePath: '/', uploadOnSave: false, conflictCheck: true, useTempFile: false, openSsh: false,
    concurrency: 4, watcher: { ...rootOption.properties.watcher.default },
    syncOption: { delete: false, skipCreate: false, ignoreExisting: false, update: false },
    ignore: [...ignore],
    backup: { ...option.properties.backup.default, enabled: true, location: 'local' },
  };
}

function defaults(config: Options): Options {
  return {
    ...initial, ...config,
    ignore: [...(config.ignore ?? [])],
    backup: { ...initial.backup, ...config.backup },
    remoteExplorer: { ...(config.remoteExplorer ?? initial.remoteExplorer) },
  };
}

/** Keep the 0.10 parser's defaults for callers that inspect the document.
 * External references and SSH timing still need to see field absence. */
export function documentSettings(config: Options): Options {
  if (config.remote || Object.values(config.profiles ?? {}).some((p: Options) => p.remote)) return { ...config };
  const display = defaults(config);
  if (config.connectTimeout === undefined) delete display.connectTimeout;
  return display;
}

// A field request only needs the definitions it references, including those
// reached through another definition. The source is the bundled JSON schema.
function referencedDefinitions(schema: Options) {
  const result: Options = {};
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (record(value) && typeof value.$ref === 'string' && value.$ref.startsWith('#/$defs/')) {
      const key = value.$ref.slice('#/$defs/'.length);
      if (!own(result,key) && own($defs,key)) {
        result[key] = $defs[key];
        visit(result[key]);
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(schema);
  return result;
}

export function getConfigurationSchema(section?: string, protocol?: string) {
  if (protocol && protocol !== 'ftp' && protocol !== 'sftp') invalid('protocol: Choose ftp or sftp.');
  const fields: Options = protocol
    ? { ...common, ...(protocol === 'ftp' ? ftp : sftp).properties, profiles: properties.profiles }
    : properties;
  if (section && !own(fields, section)) invalid('section: Choose a field of the selected protocol.');
  const selected = section ? fields[section] : undefined;
  const details = selected?.$ref === '#/$defs/ssh' ? $defs.ssh : selected;
  const described = details?.properties ?? (section ? { [section]:details } : fields);
  return {
    protocol: protocol ?? 'any', section: section ?? 'connection',
    scope: 'Local connection and its profiles. Choose private access policies in the editor.',
    properties: described,
    $defs: section ? referencedDefinitions(described) : $defs,
    generated: createNewConfigTemplate(),
    omission: {
      ...initial, port: protocol === 'ftp' ? 21 : protocol ? 22 : { ftp: 21, sftp: 22 },
      keepalive: protocol === 'ftp' ? 0 : protocol ? 30000 : { ftp: 0, sftp: 30000 },
      ...(protocol === 'ftp' ? { concurrency: 1, ftpKeepAliveInterval: 0 } : {}),
    },
    ownerSettings: 'docs/project-access.md',
    reference: 'docs/connection-settings.md',
  };
}

function invalid(message: string): never {
  throw new TypedFailure('configuration.invalid', message, { openConfig: true });
}

const authFields = ['password', 'passphrase', 'privateKeyPath', 'agent', 'interactiveAuth'];
const nodes = (hop: unknown): Options[] => Array.isArray(hop) ? hop : record(hop) ? [hop] : [];
function route(hop: unknown) {
  return JSON.stringify(nodes(hop).map(n => [n.host, n.username, n.port ?? 22, n.networkInterface ?? null]));
}
function changedEndpoint(base: Options, overlay: Options) {
  return ['host', 'username', 'protocol', 'remote', 'sshConfigPath'].some(
    key => overlay[key] !== undefined && overlay[key] !== base[key]
  ) || (overlay.port !== undefined && overlay.port !== (base.port ?? (base.protocol === 'ftp' ? 21 : 22))) ||
    (overlay.networkInterface !== undefined && overlay.networkInterface !== (base.networkInterface ?? null)) ||
    (overlay.hop !== undefined && route(overlay.hop) !== route(base.hop));
}
function discardInheritedAuth(result: Options, supplied: Options) {
  for (const key of authFields) if (!own(supplied, key)) delete result[key];
  if (!own(supplied, 'hop') && result.hop) {
    const clean = nodes(result.hop).map(node => {
      const copy = { ...node };
      for (const field of authFields) delete copy[field];
      return copy;
    });
    result.hop = Array.isArray(result.hop) ? clean : clean[0];
  }
}

function overlayNode(base: Options, override: Options, changed = changedEndpoint(base, override)) {
  const result = { ...base, ...override };
  if (changed) discardInheritedAuth(result, override);
  if (own(override, 'privateKeyPath') && override.privateKeyPath !== base.privateKeyPath) {
    if (!own(override, 'passphrase')) delete result.passphrase;
    if (override.privateKeyPath && !own(override, 'agent')) delete result.agent;
  }
  if (override.agent && !own(override, 'privateKeyPath')) {
    delete result.privateKeyPath;
    delete result.passphrase;
  }
  return result;
}

export function mergeProfile(target: Options, source: Options): FileServiceConfig {
  // An omitted port can come from an external SSH config or named reference.
  const changed = changedEndpoint(target, source) || (source.port !== undefined && target.port === undefined);
  const merged = overlayNode(target, source, changed);
  delete merged.profiles;
  delete merged.defaultProfile;
  if (source.ignore) merged.ignore = [...(target.ignore ?? []), ...source.ignore];
  if (target.ssh || source.ssh) {
    const base = target.ssh ?? {};
    const override = source.ssh ?? {};
    merged.ssh = overlayNode(base, override, changed || changedEndpoint(base, override));
  }
  return merged as FileServiceConfig;
}

const ownerFields = new Set([
  'fileMode', 'profile', 'encoding', 'saveBehavior', 'blocked', 'environment', 'connectionMode',
  'aiAccess', 'sshCommands', 'autoServices', 'files', 'askChanges', 'privateDirectory',
  'directOverwrite', 'actions', 'tunnels', 'databases', 'mySQL', 'mysql', 'externalMcp',
  'revoked', 'directoryConfirmed', 'automationConfirmed', 'targetConfirmed', 'privateBackupConfirmed',
  'privateBackupFolder', 'actionPins', 'errorLog', 'customActions', 'legacyFileGrant', 'approvedHooks',
]);
const safeName = (value: string) => /^[\p{L}\p{M}\p{N}_ .\-$]{1,80}$/u.test(value) ? value : '[field]';
const suggest = 'Check its type and allowed values in the connection settings reference.';

function ambiguousObject(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > 16 || own(value, '__proto__') || own(value, 'constructor') || own(value, 'prototype')) return true;
  return Object.values(value).some(item => ambiguousObject(item, depth + 1));
}

function shapeErrors(value: unknown, profile: boolean): ConfigurationIssue[] {
  // Some schema readers deliberately skip __proto__. Reject it before any merge.
  if (ambiguousObject(value)) {
    return [{ path: '$', message: 'Reserved property name or excessive nesting.', fix: 'Use plain JSON and supported field names.' }];
  }
  const checked = (profile ? profileFields : connectionFields).safeParse(value);
  if (checked.success) return [];
  const problems: ConfigurationIssue[] = [];
  for (const issue of checked.error.issues) {
    const location = issue.path.map(String);
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        const owner = ownerFields.has(key);
        problems.push({
          path: [...location, safeName(key)].join('.'),
          message: owner ? 'Project settings cannot grant access or change private preferences.' : 'Unknown configuration field.',
          fix: owner ? 'Remove this field and use SFTP: Set Up Project Access or Manage AI Permissions.'
            : 'Remove this field or check its spelling. Use only supported options.',
        });
      }
    } else {
      const field = location.join('.') || '$';
      problems.push({
        path: field,
        message: field.endsWith('secureOptions') ? 'Only verified TLS options for this host are supported.'
          : issue.code === 'invalid_type' ? 'Expected ' + issue.expected + '.' : 'Unsupported or invalid value.',
        fix: suggest,
      });
    }
  }
  return problems;
}

function sharedSsh(config: Options) {
  return (config.protocol ?? 'sftp') === 'sftp' && !changedEndpoint(config, config.ssh ?? {});
}

function checkEffective(config: Options, resolved: boolean) {
  const errors: ConfigurationIssue[] = [];
  const warnings: ConfigurationIssue[] = [];
  const unchecked: string[] = [];
  const error = (path: string, message: string, fix: string) => errors.push({ path, message, fix });
  const warn = (path: string, message: string, fix: string) => warnings.push({ path, message, fix });
  const external = !resolved && !!config.remote;
  const sftp = (config.protocol ?? 'sftp') === 'sftp';
  if (!external && !config.host) error('host', 'Missing server.', 'Supply a host or a named remote reference.');
  if (!external && !config.username && (resolved || !sftp || !config.sshConfigPath)) {
    error('username', 'Missing login name.', 'Supply a username for this destination.');
  }
  if (config.watcher && !config.watcher.files) {
    for (const key of ['autoUpload', 'autoDelete']) if (config.watcher[key]) {
      warn('watcher.' + key, 'No matching file events are enabled.', 'Set watcher.files to a glob or disable this action.');
    }
  }
  if (config.backup?.onDelete && (!config.backup.enabled || config.backup.versions === 0)) {
    warn('backup.onDelete', 'Deletion will have no promised backup.', 'Enable backups and set versions above zero.');
  }
  if (config.openSsh && (!sftp || !config.useTempFile)) {
    warn('openSsh', 'Staged replacement requires OpenSSH atomic rename on SFTP. The openSsh field alone does not enable staging.', 'Enable staged SFTP writes or turn this option off.');
  }
  if (config.agent && config.privateKeyPath) {
    warn('agent', 'Two authentication methods are configured.', 'Choose the intended SSH agent or private key.');
  }
  if (config.ssh && !external && !sharedSsh(config)) {
    for (const field of ['host', 'username']) if (!config.ssh[field]) {
      error('ssh.' + field, 'A separate SSH endpoint needs its own host and username.',
        'Specify both fields in ssh. The default SSH port is 22.');
    }
  }
  if (config.secureOptions && !external) {
    try { ftpsOptions(config.host ?? '', config.secureOptions); }
    catch { error('secureOptions', 'Invalid TLS trust or host options.', 'Use a trusted CA and the configured hostname. Keep verification on.'); }
  }
  if (!resolved) {
    unchecked.push('Server identity, credentials, permissions and remote paths');
    if (config.remote) unchecked.push('remotefs.remote editor setting');
    if (sftp || config.ssh) unchecked.push('OpenSSH configuration, local keys, SSH agent and shell mapping');
    if (config.ignoreFile) unchecked.push('Local ignore file');
    if (config.networkInterface || config.ssh?.networkInterface) unchecked.push('Network interface availability');
    if (config.hooks || config.sshCustomParams) unchecked.push('Approval of local executable settings');
  }
  return { errors, warnings, unchecked };
}

/** Pure preflight for the editor and MCP. No filesystem, settings or network access. */
export function validateConfiguration(configuration: unknown, profile?: string): ConfigurationResult {
  const errors: ConfigurationIssue[] = [];
  const warnings: ConfigurationIssue[] = [];
  const unchecked = new Set<string>();
  const entries = Array.isArray(configuration) ? configuration : [configuration];
  const identities = new Set<string>();
  if (!entries.length) errors.push({ path: '$', message: 'No connections.', fix: 'Supply at least one connection.' });
  entries.forEach((value, index) => {
    const prefix = Array.isArray(configuration) ? '[' + index + '].' : '';
    const append = (dest: ConfigurationIssue[], items: ConfigurationIssue[], extra = '') => {
      for (const issue of items) dest.push({ ...issue, path: prefix + extra + issue.path });
    };
    const bad = shapeErrors(value, false);
    append(errors, bad);
    if (bad.length || !record(value)) return;
    const key = localIdentity(value);
    if (identities.has(key)) {
      errors.push({path:prefix+'name',message:'Duplicate service name and context.',
        fix:'Choose distinct connection names for services in the same context.'});
    }
    identities.add(key);
    const profiles = value.profiles ?? {};
    const names = Object.keys(profiles);
    for (const [field, selected] of [['defaultProfile', value.defaultProfile], ['profile', profile]]) {
      if (selected !== undefined && !own(profiles, selected)) {
        const label = value.name ? safeName(value.name) : 'Connection ' + (index + 1);
        errors.push({ path: prefix + field, message: label + ' has no matching profile.',
          fix: names.length ? 'Choose one of: ' + names.map(safeName).join(', ') + '.' : 'Remove the profile selection or define profiles.' });
      }
    }
    const check = (config: Options, extra = '') => {
      const result = checkEffective(config, false);
      append(errors, result.errors, extra);
      append(warnings, result.warnings, extra);
      result.unchecked.forEach(item => unchecked.add(item));
    };
    check(value);
    for (const name of names) {
      const extra = 'profiles.' + safeName(name) + '.';
      if (!name.trim() || /\p{Cc}/u.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) {
        errors.push({ path: prefix + 'profiles', message: 'Invalid profile name.', fix: 'Use a distinct nonempty profile name.' });
        continue;
      }
      const invalid = shapeErrors(profiles[name], true);
      append(errors, invalid, extra);
      if (!invalid.length) check(mergeProfile(value, profiles[name]), extra);
    }
  });
  return { valid: !errors.length, errors, warnings, unchecked: [...unchecked] };
}

function failFirst(issues: ConfigurationIssue[]) {
  if (issues.length) {
    const issue = issues[0];
    invalid(issue.path + ': ' + issue.message + ' ' + issue.fix);
  }
}

function mergeConfigWithExternalRefer(config: Options, workspace: string): Options {
  if (!config.remote) return { ...config };
  const reference = getUserSetting(SETTING_KEY_REMOTE, Uri.file(workspace)).get<Options>(config.remote);
  if (!record(reference)) invalid('remote: Choose an existing remotefs.remote setting.');
  const supplied = { ...reference };
  delete supplied.rootPath;
  if (supplied.scheme !== undefined && supplied.protocol === undefined) supplied.protocol = supplied.scheme;
  delete supplied.scheme;
  if (typeof supplied.port === 'string' && /^\d+$/.test(supplied.port)) supplied.port = Number(supplied.port);
  failFirst(shapeErrors(supplied, true));
  // A local override wins even when it is false, zero or null.
  const overrides = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
  const different = ['host', 'username', 'port', 'protocol', 'networkInterface', 'sshConfigPath'].some(
    key => overrides[key] !== undefined && supplied[key] !== overrides[key]
  ) || (config.hop !== undefined && route(config.hop) !== route(supplied.hop));
  const result = overlayNode(supplied, overrides, different);
  if (supplied.ssh || overrides.ssh) result.ssh = overlayNode(supplied.ssh ?? {}, overrides.ssh ?? {}, different ||
    changedEndpoint(supplied.ssh ?? {}, overrides.ssh ?? {}));
  return result;
}

const sshAliases = new LRUCache<string, { stamp: string; settings: Options }>({ max: 64 });
const sshMapping = { hostname: 'host', port: 'port', user: 'username', identityfile: 'privateKeyPath',
  serveraliveinterval: 'keepalive', connecttimeout: 'connectTimeout' };

// Keep only the selected host's supported directives, never the full SSH
// configuration. A watcher reload always refreshes even on coarse filesystems.
function sshAlias(file: string, alias: string, refresh: boolean): Options | undefined {
  const key = JSON.stringify([file, alias]);
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) { sshAliases.delete(key); return; }
  if (!stat.isFile()) invalid('sshConfigPath: Choose a regular SSH configuration file.');
  const stamp = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':');
  const cached = sshAliases.get(key);
  if (!refresh && cached?.stamp === stamp) return cached.settings;
  const contents = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
  const section = sshConfig.parse(contents).find({ Host: alias }) as any;
  const settings: Options = {};
  for (const line of section?.config ?? []) {
    const directive = line.param?.toLowerCase();
    const value = typeof line.value === 'string' ? line.value : line.value?.[0]?.val;
    if (!directive || value == null) continue;
    if (['proxycommand', 'proxyjump'].includes(directive) && value.toLowerCase() !== 'none') {
      invalid('sshConfigPath: Configure the required route explicitly with hop instead of a proxy directive.');
    }
    if (!own(sshMapping, directive)) continue;
    const field = sshMapping[directive];
    if (!own(settings, field)) settings[field] = value;
  }
  sshAliases.set(key, { stamp, settings });
  return settings;
}

function applySshConfig(config: Options, workspace: string, dependencies?: Set<string>) {
  if ((config.protocol ?? 'sftp') !== 'sftp' || !config.host) return false;
  const file = resolvePath(workspace, config.sshConfigPath ?? '~/.ssh/config');
  dependencies?.add(file);
  let settings: Options | undefined;
  try {
    settings = sshAlias(file, config.host, !!dependencies);
  } catch (error) {
    if (error instanceof TypedFailure) throw error;
    invalid('sshConfigPath: Cannot read or parse the SSH configuration. Check the file and permissions.');
  }
  if (!settings && config.sshConfigPath) invalid('sshConfigPath: Choose an existing SSH configuration file.');
  if (!settings) return false;
  for (const [key, value] of Object.entries(settings)) {
    if (key !== 'host' && config[key] !== undefined) continue;
    if (key === 'port' || key === 'keepalive' || key === 'connectTimeout') {
      if (!/^\d+$/.test(value)) invalid('sshConfigPath: Use a numeric port and timeouts in seconds.');
      config[key] = Number(value) * (key === 'port' ? 1 : 1000);
    } else config[key] = value;
  }
  return true;
}

function localAuth(node: Options, workspace: string): Options {
  const copy = { ...node };
  if (copy.privateKeyPath) copy.privateKeyPath = resolvePath(workspace, copy.privateKeyPath);
  if (copy.agent?.startsWith('$')) {
    const name = copy.agent.slice(1);
    if (!/^[a-zA-Z_][\w]*$/.test(name) || !process.env[name]) {
      invalid('agent: The selected environment variable is unavailable. Select a local SSH agent.');
    }
    copy.agent = process.env[name];
  }
  if (copy.hop) {
    const chain = nodes(copy.hop).map(item => ({ port: 22, ...localAuth(item, workspace) }));
    copy.hop = Array.isArray(copy.hop) ? chain : chain[0];
  }
  return copy;
}

export function getCompleteConfig(raw: Options, workspace: string, dependencies?: Set<string>): FileServiceConfig & Options {
  failFirst(shapeErrors(raw, false));
  const merged = mergeConfigWithExternalRefer(raw, workspace);
  delete merged.profiles;
  delete merged.defaultProfile;
  const aliased = applySshConfig(merged, workspace, dependencies);
  if (aliased || raw.remote) failFirst(shapeErrors(merged, false));
  failFirst(checkEffective(merged, true).errors);
  const config = localAuth(defaults(merged), workspace);
  config.port ??= config.protocol === 'ftp' ? 21 : 22;
  if (config.protocol === 'ftp') config.concurrency = 1;
  config.remotePath = upath.normalize(config.remotePath);
  if (config.ignoreFile) {
    config.ignoreFile = resolvePath(workspace, config.ignoreFile);
    dependencies?.add(config.ignoreFile);
  }
  if (config.ssh) config.ssh = localAuth(config.ssh, workspace);
  return config as FileServiceConfig & Options;
}

const networkFields = ['host', 'username', 'port', 'password', 'connectTimeout', 'keepalive', 'networkInterface'];
const sshFields = [...networkFields, 'interactiveAuth', 'agent', 'privateKeyPath', 'passphrase',
  'limitOpenFilesOnRemote', 'algorithms'];

function sshOptions(config: Options) {
  const node = pick(config, sshFields);
  node.port ??= 22;
  if (config.hop) {
    const chain = nodes(config.hop).map(item => ({ port: 22, ...pick(item, sshFields) }));
    node.hop = Array.isArray(config.hop) ? chain : chain[0];
  }
  return node;
}

/** Never forward a project object, hook or editor callback to a transport. */
export function getHostInfo(config: Options): Destination {
  const info = {
    protocol: config.protocol ?? 'sftp', host: config.host, username: config.username, port: config.port ?? 22,
    remoteTimeOffsetInHours: config.remoteTimeOffsetInHours ?? 0,
  };
  if (info.protocol === 'sftp') return { ...info, ...sshOptions(config) };
  if (info.protocol !== 'ftp') invalid('protocol: Choose ftp or sftp.');
  return {
    ...info, ...pick(config, [...networkFields, 'secure', 'passive', 'ftpKeepAliveInterval', 'ftpReconnectAttempts']),
    port: config.port ?? 21, secureOptions: ftpsOptions(config.host, config.secureOptions),
  };
}

export function resolveSsh(config: Options): Destination | undefined {
  if (config.protocol === 'ftp' && !config.ssh) return undefined;
  const shared = sharedSsh(config);
  const ssh = config.ssh ?? {};
  if (!shared && (!ssh.host || !ssh.username)) invalid('ssh: Specify host and username for a separate SSH destination.');
  const options = sshOptions(shared ? overlayNode(config, ssh, false) : ssh);
  options.protocol = 'sftp';
  options.connectTimeout ??= shared ? 10000 : 15000;
  options.keepalive ??= 30000;
  options.workingDirectory = ssh.workingDirectory ?? (shared && config.remotePath?.startsWith('/') ? config.remotePath : undefined);
  return options as Destination;
}
