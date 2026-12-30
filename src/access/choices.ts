import * as vscode from 'vscode';
import type { Project } from './project';
import type { FileService } from '../core';
import { codeError } from './storage';
import { requireTrust } from './guards';

export class Dismissed extends Error {}

export async function choose<T extends string>(title: string, choices: readonly (readonly [T, string, string?])[]): Promise<T> {
  const item = await vscode.window.showQuickPick(choices.map(([value, label, description]) => ({value, label, description})), {
    title, ignoreFocusOut: true, matchOnDescription: true,
  });
  if (!item) throw new Dismissed();
  return item.value;
}

export async function ask(title: string, prompt: string, value = '', valid: (text: string) => boolean = Boolean): Promise<string> {
  const result = await vscode.window.showInputBox({
    title, prompt, value, ignoreFocusOut: true,
    validateInput: text => /[\p{Cc}]/u.test(text) || !valid(text.trim()) ? prompt : undefined,
  });
  if (result === undefined) throw new Dismissed();
  return result.trim();
}
export async function confirm(title: string, action: string, detail?: string) {
  const selected = await vscode.window.showWarningMessage(title, { modal: true, detail }, action);
  if (selected !== action) throw new Dismissed();
}
export function checkChoice(project: Project) {
  const generation = project.generation;
  const policy = project.policy;
  return () => {
    requireTrust();
    if (!project.active || project.generation !== generation || project.policy !== policy) {
      throw codeError('session_revoked', 'The destination or access changed during the decision. Select it again.');
    }
  };
}

/** A Local project selected in a picker may share its folder with another
 * service. Keep the actual service and the lifetime of its file connection. */
export class LocalRoot {
  readonly check: () => void;
  constructor(readonly service: FileService) {
    const revision = service.id;
    const project = service.access as Project | undefined;
    const environment = project?.environment;
    // A personal file choice survives changes to the agent's permissions.
    // An FTP loss can retire only the file connection, leaving SSH alive.
    const check = project?.guard();
    this.check = () => {
      if (service.id !== revision || service.access !== project || project?.isRemote ||
          project?.environment !== environment) {
        throw codeError('session_revoked','The file connection changed. Select the destination again.');
      }
      check?.();
    };
  }
  describe(config = this.service.getConfig()) {
    const service = this.service;
    const project = service.access as Project | undefined;
    const profile = service.profile || 'Base';
    const environment = project?.environment;
    return {
      label: service.name || config.name || config.remotePath,
      description: [profile,environment===profile ? undefined : environment,routeLabel(config)].filter(Boolean).join(' · '),
      detail: [service.workspace, service.workspace===service.baseDir ? undefined : service.baseDir,
        config.remotePath].filter(Boolean).join(' · '),
    };
  }
}

function routeLabel(config: Project['config'] | NonNullable<Project['sshOptions']>) {
  const route = [config, ...(Array.isArray(config.hop) ? config.hop : config.hop ? [config.hop] : [])];
  return route.map(h => h.username + '@' + h.host + ':' + (h.port ?? 22)).join(' → ');
}

export function endpoint(project: Project, ssh = false) {
  const config = ssh ? project.sshOptions : project.config;
  return config ? routeLabel(config) : 'SSH not configured';
}
export function absoluteServerPath(value: string) {
  return value.startsWith('/') && !value.includes('\\') && !value.split('/').some(s => s === '..' || s === '.');
}
export async function pickPort(title: string, defaultPort = 22, minimum = 1) {
  return Number(await ask(title, 'TCP port (' + minimum + '–65535)', String(defaultPort),
    value => /^\d+$/.test(value) && Number(value) >= minimum && Number(value) <= 65535));
}
