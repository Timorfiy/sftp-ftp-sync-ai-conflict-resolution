import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { localPathContains, localPathKey } from '../helper/localPaths';
import type { ServiceConfig } from '../core/fileService';
import type FileService from '../core/fileService';
import { codeError, digest } from './storage';
import type { FileAction, Policy } from './state';

export { AccessScope, activeScope, inScope } from './scope';
export function trusted() {
  try {
    return vscode.workspace.isTrusted === true &&
      vscode.workspace.getConfiguration('security.workspace.trust').get<boolean>('enabled') === true;
  } catch { return false; }
}
export function requireTrust() {
  if (!trusted()) throw codeError('workspace_untrusted',
    'Enable Workspace Trust and trust this folder in the editor before using project access.');
}

export function protectedPath(relative: string, agent = false): boolean {
  const file = relative.replace(/\\/g, '/').toLowerCase();
  if (/(^|\/)(?:\.git|\.svn|\.hg|\.ssh|\.vscode-sftp|\.env(?:\.[^/]*)?|\.netrc|\.npmrc|\.kent-tmp|\.codegraph|\.sftp-sync-ai|\.sftp-backup|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)(?:\/|$)/.test(file)) return true;
  if (/(?:^|\/)\.vscode\/(?:sftp\.json|sftp-backup(?:\/|$))|(?:^|\/)sftp\.json$|\.(?:key|pem|ppk|p12|pfx)$/.test(file)) return true;
  return agent && /(?:^|\/)(?:bitrix\/(?:\.settings\.php|php_interface\/dbconn\.php)|\.vscode(?:\/|$)|\.cursor(?:\/|$))/.test(file);
}

export function checkLocal(service: FileService, config: ServiceConfig, file: string,
  privateRoot: string, ai: boolean, dirty = true) {
  const relative = path.relative(service.baseDir, file);
  const backup = config.backup;
  if (!localPathContains(service.baseDir, file) || config.ownsLocalPath?.(file) === false || localPathContains(privateRoot, file) ||
    protectedPath(relative, ai) || service.isConnectionFile(file, config) ||
    (backup?.folder && backup.location === 'local' && localPathContains(path.resolve(service.baseDir, backup.folder), file))) {
    throw codeError('protected_path', 'This path is protected. Choose a regular project file.');
  }
  if (ai && dirty && vscode.workspace.textDocuments.some(doc =>
    doc.uri.scheme === 'file' && doc.isDirty && localPathKey(doc.uri.fsPath) === localPathKey(file))) {
    throw codeError('dirty_local_buffer', 'Save or revert the unsaved editor buffer before publishing this file.');
  }
}

export function fileRight(policy: Policy, file: string, ...actions: FileAction[]): boolean {
  if (protectedPath(file, true)) return false;
  return actions.every(action => policy.files.some(rule => {
    const prefix = rule.path;
    if (action === 'metadata' && rule.actions.includes(action) && (file === '.' || prefix.startsWith(file + '/'))) return true;
    return (prefix === '.' || file === prefix || file.startsWith(prefix + '/')) && rule.actions.includes(action);
  }));
}

export function validRelative(value: string, root = false): boolean {
  if (root && value === '.') return true;
  return value.length > 0 && value.length <= 4096 && !/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(value) &&
    !/[\\\p{Cc}*?[\]\ufffd]|%[a-f0-9]{2}/iu.test(value) &&
    !value.split('/').some(part => !part || part === '.' || part === '..');
}

/** Match a direct local script by bytes. Complex shell expressions are approved once per execution. */
export function localProgramSignature(command: string, cwd: string) {
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s]+/g) || [];
  const files: string[] = [];
  let stable = !/[;&|<>$\x60%\r\n]/.test(command);
  for (const token of tokens) {
    const text = token.replace(/^(?:"(.*)"|'(.*)')$/, '$1$2');
    if (!text || text.startsWith('-')) continue;
    const filename = path.resolve(cwd, text);
    try {
      const stat = fs.lstatSync(filename);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 2 * 1024 * 1024) stable = false;
      else files.push(digest(fs.readFileSync(filename)));
    } catch {
      if (/[\\/]|\.(?:js|ps1|sh|py|cmd|bat|php)$/i.test(text)) stable = false;
    }
  }
  if (!files.length && !/^(?:echo|printf)\s+[^;&|<>]+$/i.test(command)) stable = false;
  return { signature: digest(JSON.stringify([command, cwd, files])), stable };
}
