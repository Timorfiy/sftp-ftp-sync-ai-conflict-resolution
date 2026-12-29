import * as vscode from 'vscode';
import type { Project } from '../access/project';
import { localProgramSignature } from '../access/guards';
import { confirm } from '../access/choices';
import { interpolate } from '../utils';
import { replaceHomePath } from '../helper/paths';

const isWindows = process.platform === 'win32';

function shouldUseAgent(config) {
  return typeof config.agent === 'string' && config.agent.length > 0;
}

function shouldUseKey(config) {
  return typeof config.privateKeyPath === 'string' && config.privateKeyPath.length > 0;
}

export function quotePosixArgument(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function buildSshCommand(config, windows = isWindows): string {
  let command = windows
    ? getSshCommand(config)
    : `ssh -t ${quotePosixArgument(`${config.username}@${config.host}`)} -p ${quotePosixArgument(String(config.port))}`;
  if (!shouldUseAgent(config) && shouldUseKey(config)) {
    const key = windows ? config.privateKeyPath.replace(/\\\\/g, '\\') : replaceHomePath(config.privateKeyPath);
    command += ` -i ${windows ? `"${key}"` : quotePosixArgument(key)}`;
  }
  if (config.sshCustomParams) command += ' ' + interpolate(config.sshCustomParams, { remotePath: config.remotePath });
  return command;
}

function getSshCommand(
  config: { host: string; port: number; username: string },
  extraOption?: string
) {
  let sshStr = `ssh -t ${config.username}@${config.host} -p ${config.port}`;
  if (extraOption) {
    sshStr += ` ${extraOption}`;
  }
  // sshStr += ` "cd \\"${config.workingDir}\\"; exec \\$SHELL -l"`;
  return sshStr;
}

export async function systemSsh(project: Project) {
  const config = project.config;
  if (project.isRemote || project.manual || config.protocol !== 'sftp') throw new Error('System SSH requires an Automatic Local SFTP connection.');
  config.assertCurrent!();
  if (!/^[\w.:-]+$/.test(config.host) || !/^[\w.-]+$/.test(config.username) ||
    /[\r\n"&#|<>%$]/.test(config.privateKeyPath || '')) throw new Error('Choose a safe System SSH host, login and key path.');
  const command = buildSshCommand(config);
  if (/[\r\n\0]/.test(command)) throw new Error('System SSH accepts a single command line.');
  await confirm(project.label + ' · Start an unmanaged system shell?', 'Start System SSH',
    'This process stays open after Disconnect Project. Review the exact command.\n' + JSON.stringify(command));
  config.assertCurrent!();
  if (config.sshCustomParams) {
    const {signature, stable} = localProgramSignature(command, project.service.workspace);
    if (!await project.approveLocal('sshCustomParams', command, signature, stable)) return;
    if (signature !== localProgramSignature(command, project.service.workspace).signature) throw new Error('Local SSH settings changed.');
  }
  config.assertCurrent!();
  const terminal = vscode.window.createTerminal({ name: project.label + ' · System SSH', cwd: project.service.workspace });
  terminal.sendText(command);
  terminal.show();
}
