import { posix } from 'path';
import type { Project } from '../access/project';
import { fileRight, protectedPath, validRelative } from '../access/guards';
import { digest } from '../access/storage';
import { OperationError, ToolData } from '../mcp/operationContext';
import { absolutePath, CustomAction, OUTPUT_LIMIT } from './actionSettings';
import { changeDirectory, quoteArgument } from './shell';

type Argument = CustomAction['arguments'][number];
export interface Action {
  id: string;
  program: string;
  arguments: Argument[];
  result: string;
  directory?: string;
  maxOutputBytes: number;
  timeoutSeconds: number;
  reusable: boolean;
  unavailable?: string;
  reference?: 'expectedRevision' | 'uploadOperationId';
}

export interface CommandPlan {
  action?: Action;
  command: string;
  directory?: string;
  timeoutSeconds: number;
  maxOutputBytes: number;
  file?: {path:string; absolute:string; ref:{expectedRevision?:string; uploadOperationId?:string}};
}

const environment = '/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C';
const requestFields = new Set(['workspace','connectionId','sessionId','requestId','timeoutSeconds',
  'reason','action','parameters','command']);

function invalid(): never {
  throw new OperationError('invalid_parameters',
    'Use one command or a named action with exactly the parameters reported by ssh_actions.', 'blocked');
}

export function actionsFor(project: Project): Action[] {
  const policy = project.policy;
  const directory = policy.workingDirectory || project.sshOptions?.workingDirectory;
  const item = (id: string, program: string, args: Argument[], result: string, reusable = true): Action =>
    ({id, program:'/usr/bin/' + program, arguments:args, result, reusable, directory,
      timeoutSeconds:policy.timeoutSeconds, maxOutputBytes:OUTPUT_LIMIT});
  const entries: Action[] = [
    item('php.version','php',['-n','-v'],'phpVersion'),
    item('php.extensions','php',['-m'],'extensions',false),
    {...item('php.lint','php',['-n','-l'],'phpLint'),
      reference:project.isRemote ? 'expectedRevision' : 'uploadOperationId',
      unavailable:!policy.directoryConfirmed || !directory ? 'working_directory_unverified' : undefined},
    item('node.version','node',['--version'],'version',false),
    item('npm.version','npm',['--version'],'version',false),
    item('composer.version','composer',['--no-plugins','--no-scripts','--version'],'version',false),
    item('disk.usage','df',['-Pk','--','.'],'diskUsage'),
    item('project.directory','pwd',['-P'],'directory'),
    {...item('project.errors','tail',['-n',{name:'lines', type:'integer',minimum:1,maximum:100},
      '--',policy.errorLog || ''],'logTail'), unavailable:policy.errorLog ? undefined : 'log_not_configured'},
  ];
  for (const custom of policy.customActions || []) {
    entries.push({
      ...custom, result:'output', reusable:true, directory:custom.workingDirectory || directory,
      timeoutSeconds:Math.min(custom.timeoutSeconds ?? policy.timeoutSeconds, policy.timeoutSeconds),
      maxOutputBytes:custom.maxOutputBytes ?? OUTPUT_LIMIT,
    });
  }
  return entries;
}

/** Never expose the owner's fixed program, arguments, script or log path in discovery. */
export function actionInfo(project: Project, action: Action) {
  const args = action.arguments.flatMap(arg => typeof arg === 'string' ? [] : [arg]);
  const parameters = action.reference
    ? [{name:'path',type:'relativePath'}, {name:action.reference,type:'string'}]
    : args;
  const mode = project.policy.sshCommands;
  const available = mode !== 'disabled' && !action.unavailable;
  const automatic = mode === 'fullAccess' || (mode === 'approvedActions' && isApproved(project,action));
  return {
    id:action.id, category:action.id.split('.')[0], parameters, resultType:action.result,
    available, reason:action.unavailable, requiresApproval:available && !automatic,
    verifyProgramOnRun:available && mode === 'approvedActions' && automatic,
    timeoutSeconds:action.timeoutSeconds, maxOutputBytes:action.maxOutputBytes,
  };
}

export function signature(project: Project, action: Action) {
  return digest(JSON.stringify([1, project.targetId, project.environment, environment, action]));
}

export function isApproved(project: Project, action: Action) {
  return action.reusable && !action.unavailable &&
    project.policy.actions[action.id] === signature(project, action) &&
    !!project.policy.actionPins?.[action.id];
}

function commandAt(directory: string | undefined, command: string) {
  if (directory === undefined) return command;
  if (!absolutePath.safeParse(directory).success) {
    throw new OperationError('working_directory_unverified', 'Map an absolute shell directory in Project Settings.', 'blocked');
  }
  // An unconditional exit on cd failure also protects the second line of a
  // multi-line, user-approved command.
  return changeDirectory(directory) + ' || exit 126\n' + command;
}

export function planCommand(project: Project, input: ToolData): CommandPlan {
  if (Object.keys(input).some(key => !requestFields.has(key)) ||
      (input.reason !== undefined && typeof input.reason !== 'string')) invalid();
  const directory = project.policy.workingDirectory || project.sshOptions?.workingDirectory;
  const supplied = (key:string) => Object.prototype.hasOwnProperty.call(input,key);
  if (supplied('command')) {
    if (supplied('action') || supplied('parameters') ||
        typeof input.command !== 'string' || !input.command.trim() || input.command.includes('\0')) invalid();
    return {command:commandAt(directory,input.command), directory,
      timeoutSeconds:project.policy.timeoutSeconds, maxOutputBytes:OUTPUT_LIMIT};
  }
  const action = actionsFor(project).find(item => item.id === input.action);
  if (!action) throw new OperationError('command_unavailable', 'Choose an action from ssh_actions.', 'blocked');
  if (action.unavailable) throw new OperationError(action.unavailable,
    action.reference ? 'Confirm Map Shell Directory in Project Settings first.' : 'Select an error log in Manage SSH Actions first.', 'blocked');
  const params = input.parameters === undefined ? {} : input.parameters;
  if (!params || typeof params !== 'object' || Array.isArray(params)) invalid();
  const remaining = new Set(Object.keys(params));
  const take = (key: string) => {
    if (!remaining.delete(key)) invalid();
    return params[key];
  };
  const args = action.arguments.map(arg => {
    if (typeof arg === 'string') return arg;
    const value = take(arg.name);
    if (arg.type === 'choice') {
      if (typeof value !== 'string' || !arg.values.includes(value)) invalid();
    } else if (!Number.isSafeInteger(value) || value < arg.minimum || value > arg.maximum) invalid();
    return String(value);
  });
  let file: CommandPlan['file'];
  if (action.reference) {
    const path = take('path');
    const value = take(action.reference);
    if (typeof path !== 'string' || !validRelative(path) || protectedPath(path,true) ||
        typeof value !== 'string' || !value || value.length > 512 || /\p{Cc}/u.test(value)) invalid();
    if (!fileRight(project.policy,path,'read')) {
      throw new OperationError('read_required','PHP lint requires read access to that file.', 'denied');
    }
    const absolute = posix.join(action.directory!, path);
    file = {path, absolute, ref:{[action.reference]:value}};
    args.push(absolute);
  }
  if (remaining.size) invalid();
  const command = 'exec ' + environment + ' ' + [action.program,...args].map(quoteArgument).join(' ');
  return {action, file, command:commandAt(action.directory,command), directory:action.directory,
    maxOutputBytes:action.maxOutputBytes, timeoutSeconds:action.timeoutSeconds};
}

export function structuredResult(action: Action | undefined, stdout: string): ToolData {
  if (!action) return {};
  const line = stdout.split('\n')[0].trim();
  switch (action.result) {
    case 'directory': return line.startsWith('/') ? {directory:line.slice(0,4096)} : {};
    case 'phpVersion': return {version:/^PHP ([0-9.]+)/.exec(line)?.[1]};
    case 'version': return {version:line.slice(0,256)};
    case 'phpLint': return {syntaxValid:true};
    case 'extensions': return {extensions:stdout.split('\n').filter(value =>
      /^[a-zA-Z0-9_ .-]{1,128}$/.test(value)).slice(0,256)};
    case 'diskUsage': {
      const match = /\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+/.exec(stdout);
      return match ? {blocksKiB:match[1], usedKiB:match[2], availableKiB:match[3], usedPercent:Number(match[4])} : {};
    }
    default: return {};
  }
}
