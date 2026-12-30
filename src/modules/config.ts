import * as vscode from 'vscode';
import * as fse from 'fs-extra';
import * as path from 'path';
import { findNodeAtLocation, parseTree, type Node, type ParseError } from 'jsonc-parser';
import { CONFIG_PATH } from '../constants';
import { reportError } from '../helper';
import { showTextDocument } from '../host';
import { IGNORE_PRESETS } from './ignorePresets';
import {
  createNewConfigTemplate, documentSettings, getCompleteConfig, mergeProfile, validateConfiguration,
  type ConfigurationIssue,
} from '../access/configuration';

export { createNewConfigTemplate, validateConfiguration };

export interface ConfigDocument {
  path: string;
  configs: any[];
}

export class ConfigDocumentError extends Error {
  constructor(readonly configPath: string, message: string, readonly field?: string) {
    super(message);
    this.name = 'ConfigDocumentError';
  }
}

export function getConfigPath(basePath: string) {
  return path.join(basePath, CONFIG_PATH);
}

function messageOf(issue: ConfigurationIssue) {
  return issue.path + ': ' + issue.message + ' ' + issue.fix;
}

export function validateConfig(config: unknown) {
  const { errors } = validateConfiguration(config);
  return errors.length ? new Error(errors.map(messageOf).join(' ')) : null;
}

type EntryIssue = {
  index: number; message: string; context?: string; field?: string;
  line?: number; column?: number; endColumn?: number;
};
interface ConfigEntries {
  configs: any[];
  errors: EntryIssue[];
  warnings: EntryIssue[];
  dependencies: string[];
}

// Detect ambiguous keys before JSON.parse's last-key-wins behavior can hide a
// changed host or override. Reject only the offending entry of a valid array.
function repeatedKey(node: Node | undefined): boolean {
  if (!node?.children) return false;
  const seen = new Set<string>();
  for (const child of node.children) {
    if (child.type === 'property') {
      const key = child.children![0].value;
      if (seen.has(key)) return true;
      seen.add(key);
    }
    if (repeatedKey(child)) return true;
  }
  return false;
}

function position(text: string, offset: number, length = 1) {
  const before = text.slice(0, offset);
  const column = offset - before.lastIndexOf('\n') - 1;
  return { line: before.split('\n').length - 1, column, endColumn: column + length };
}

function locate(text: string, entry: Node | undefined, field?: string) {
  const parts: (string | number)[] = (field || '').split('.');
  let node: Node | undefined;
  while (entry && parts.length && !(node = findNodeAtLocation(entry, parts))) parts.pop();
  // Highlight the field name rather than a potentially private value.
  const key = node?.parent?.type === 'property' ? node.parent.children?.[0] : undefined;
  return position(text, key?.offset ?? entry?.offset ?? 0, key?.length);
}

function readEntries(text: string, workspace?: string): ConfigEntries {
  const result: ConfigEntries = { configs: [], errors: [], warnings: [], dependencies: [] };
  const dependencies = new Set<string>();
  let parsed: any;
  let tree: Node | undefined;
  const errors: ParseError[] = [];
  try {
    tree = parseTree(text, errors, { disallowComments: true });
    parsed = JSON.parse(text);
  } catch {
    // SyntaxError messages can contain a literal excerpt of a credential.
    result.errors.push({ index: -1, ...position(text, errors[0]?.offset ?? 0),
      message: 'Invalid JSON. Check the syntax in sftp.json and save the file again.' });
    return result;
  }
  const array = Array.isArray(parsed);
  const items = array ? parsed : [parsed];
  if (!items.length) result.errors.push({ index: -1, message: 'The configuration must contain at least one connection.' });
  items.forEach((value, index) => {
    const context = typeof value?.context === 'string' ? value.context : undefined;
    const issue = (item: ConfigurationIssue) => ({ index, context, message: messageOf(item), field: item.path });
    if (repeatedKey(array ? tree?.children?.[index] : tree)) {
      result.errors.push({ index, context, message: 'Duplicate JSON property. Keep one unambiguous definition of each field.' });
      return;
    }
    const checked = validateConfiguration(value);
    result.warnings.push(...checked.warnings.map(issue));
    if (Array.isArray(value) || !checked.valid) {
      if (Array.isArray(value)) result.errors.push({ index, message: 'Each connection must be an object.' });
      else result.errors.push(...checked.errors.map(issue));
      return;
    }
    if (workspace !== undefined) {
      // Check real references independently. A failing service still owns its
      // context, so the caller can block fallback to a broader service.
      let failed = false;
      for (const profile of [null, ...Object.keys(value.profiles ?? {})]) {
        try {
          const raw = profile === null ? value : mergeProfile(value, value.profiles[profile]);
          const config = getCompleteConfig(raw, workspace, dependencies);
          if (config.ignoreFile && !fse.statSync(config.ignoreFile, { throwIfNoEntry: false })?.isFile()) {
            throw new ConfigDocumentError(getConfigPath(workspace), 'ignoreFile: Choose a readable file with ignore rules.', 'ignoreFile');
          }
        } catch (error) {
          failed = true;
          const safe = error?.failureId === 'configuration.invalid' || error instanceof ConfigDocumentError;
          const prefix = profile === null ? '' : 'profiles.' + profile + '.';
          const message = safe ? error.message : 'Check local settings, permissions and referenced files.';
          result.errors.push({ index, context, message: prefix + message, field: prefix + (safe ? message.split(':')[0] : '') });
        }
      }
      if (failed) return;
    }
    result.configs.push(documentSettings(value));
  });
  for (const diagnostic of [...result.errors, ...result.warnings]) {
    const node = array ? tree?.children?.[diagnostic.index] : tree;
    Object.assign(diagnostic, locate(text, node, diagnostic.field));
  }
  result.dependencies = [...dependencies];
  return result;
}

export function parseConfigDocument(configPath: string, text: string): ConfigDocument {
  const { configs, errors } = readEntries(text);
  if (errors.length) {
    const first = errors[0];
    const prefix = first.index > 0 ? 'Connection ' + (first.index + 1) + ': ' : '';
    throw new ConfigDocumentError(configPath, prefix + first.message, first.field);
  }
  return { path: configPath, configs };
}

function decodeConfig(data: Buffer) {
  return new TextDecoder('utf-8', { fatal: true }).decode(data);
}

async function readText(configPath: string) {
  return decodeConfig(await fse.readFile(configPath));
}

/** Classify a change before a running operation next checks its binding.
 * Only a small, stable local file qualifies. Never wait for external
 * references here or use this preview to activate a new configuration. */
export function previewConfigEntries(workspace: string): ConfigEntries | undefined {
  const file = getConfigPath(workspace);
  try {
    const before = fse.lstatSync(file);
    if (!before.isFile() || !before.size || before.size > 256 * 1024) return;
    const bytes = Buffer.allocUnsafe(before.size + 1);
    const fd = fse.openSync(file, fse.constants.O_RDONLY | fse.constants.O_NONBLOCK);
    try {
      if (fse.readSync(fd, bytes, 0, bytes.length, 0) !== before.size) return;
    } finally { fse.closeSync(fd); }
    const after = fse.lstatSync(file);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return;
    return readEntries(decodeConfig(bytes.subarray(0, before.size)));
  } catch { return; }
}

const readError = 'Unable to read configuration. Check the file permissions and UTF-8 encoding.';

export async function loadConfigDocument(configPath: string): Promise<ConfigDocument> {
  let text: string;
  try { text = await readText(configPath); }
  catch { throw new ConfigDocumentError(configPath, readError); }
  return parseConfigDocument(configPath, text);
}

export async function loadConfigEntries(workspace: string): Promise<ConfigEntries> {
  let text: string;
  try { text = await readText(getConfigPath(workspace)); }
  catch (error) {
    return { configs: [], warnings: [], dependencies: [],
      errors: error.code === 'ENOENT' ? [] : [{ index: -1, message: readError }] };
  }
  return readEntries(text, workspace);
}

export async function readConfigsFromFile(configPath: string): Promise<any[]> {
  return (await loadConfigDocument(configPath)).configs;
}

export async function tryLoadConfigs(workspace: string): Promise<any[]> {
  return (await loadConfigEntries(workspace)).configs;
}

export function newConfig(basePath) {
  const configPath = getConfigPath(basePath);

  return fse
    .pathExists(configPath)
    .then(async exist => {
      if (exist) {
        return showTextDocument(vscode.Uri.file(configPath));
      }

      const preset = await vscode.window.showQuickPick(IGNORE_PRESETS.map(item => ({
        ...item, detail: item.patterns.join(', '),
      })), { placeHolder: 'Choose an ignore template for the new configuration', matchOnDescription: true });
      if (!preset) return;

      // A config created while the picker was open must not be overwritten.
      if (await fse.pathExists(configPath)) {
        return showTextDocument(vscode.Uri.file(configPath));
      }
      return fse
        .outputJson(
          configPath,
          createNewConfigTemplate(preset.patterns),
          { spaces: 4, flag: 'wx' }
        )
        .then(() => showTextDocument(vscode.Uri.file(configPath)));
    })
    .catch(reportError);
}
