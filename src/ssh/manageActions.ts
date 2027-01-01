import * as vscode from 'vscode';
import type { Project } from '../access/project';
import type { Policy } from '../access/state';
import { ask, checkChoice, choose, confirm, endpoint } from '../access/choices';
import { protectedPath } from '../access/guards';
import { codeError } from '../access/storage';
import { containsSecret } from '../security/redaction';
import { Action, actionsFor, isApproved, signature } from './actions';
import { inspectAction } from './actionVerification';
import { absolutePath, actionId, argumentName, argumentValue, CustomAction, customActions, OUTPUT_LIMIT } from './actionSettings';

const modeLabel = {
  disabled:'Disabled', askEveryTime:'Ask Every Time', approvedActions:'Approved Actions', fullAccess:'Full Access',
};

async function integer(title: string, label: string, initial: number, min: number, max: number) {
  return Number(await ask(title,label + ' (' + min + '–' + max + ')',String(initial),
    value => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max));
}

async function editAction(project: Project, policy: Policy) {
  const title = 'Named SSH action · ' + project.label;
  const id = await ask(title,'Action ID starting with custom. Enter an existing ID to edit it.',
    'custom.',value => actionId.safeParse(value).success);
  const old = policy.customActions?.find(action => action.id === id);
  const program = await ask(title,'Absolute executable or script path on the server',old?.program,
    value => absolutePath.safeParse(value).success && !protectedPath(value,true));
  const args = [...(old?.arguments || [])];
  while (args.length < 16) {
    const kind = await choose('Arguments · ' + id + ' · ' + args.length,[
      ['done','Finish Arguments','Keep the current order'],
      ['literal','Add Fixed Text','Do not enter passwords or tokens'],
      ['integer','Add Integer Parameter'],
      ['choice','Add Choice Parameter'],
      ...(args.length ? [['remove','Remove Last Argument'] as const] : []),
    ]);
    if (kind === 'done') break;
    if (kind === 'remove') { args.pop(); continue; }
    if (kind === 'literal') {
      args.push(await ask(title,'One fixed argument without secrets','',
        value => !!value && value.length <= 512 && !containsSecret(value)));
      continue;
    }
    const name = await ask(title,'Unique parameter name starting with a lowercase letter','',value =>
      argumentName.safeParse(value).success && !args.some(arg => typeof arg !== 'string' && arg.name === value));
    if (kind === 'integer') {
      const minimum = await integer(title,'Minimum',0,0,Number.MAX_SAFE_INTEGER);
      const maximum = await integer(title,'Maximum',Math.max(100,minimum),minimum,Number.MAX_SAFE_INTEGER);
      args.push({name,type:'integer',minimum,maximum});
    } else {
      const list = (value:string) => value.split(',').map(choice => choice.trim());
      const values = list(await ask(title,'Comma-separated choices without secrets or leading hyphens','',
        value => list(value).length <= 32 && list(value).every(item =>
          argumentValue.safeParse(item).success && !containsSecret(item))));
      args.push({name,type:'choice',values});
    }
  }
  const cwd = await ask(title,'Fixed absolute directory or leave empty for the profile directory',
    old?.workingDirectory, value => !value || absolutePath.safeParse(value).success);
  const maxOutputBytes = await integer(title,'Maximum combined output in bytes',old?.maxOutputBytes ?? OUTPUT_LIMIT,1,OUTPUT_LIMIT);
  const timeoutSeconds = await integer(title,'Execution limit in seconds',
    Math.min(old?.timeoutSeconds ?? policy.timeoutSeconds,policy.timeoutSeconds),1,policy.timeoutSeconds);
  const record: CustomAction = {id,program,arguments:args,workingDirectory:cwd || undefined,maxOutputBytes,timeoutSeconds};
  const items = customActions.safeParse([...(policy.customActions || []).filter(item => item.id !== id),record]);
  if (!items.success) throw codeError('invalid_action','Review the action arguments and the limit of 32 custom actions.');
  policy.customActions = items.data;
  return id;
}

function summary(action: Action) {
  return [action.id + ' · ' + action.program, JSON.stringify(action.arguments),
    action.directory || 'SSH login directory',
    action.maxOutputBytes + ' bytes · ' + action.timeoutSeconds + ' seconds'].join('\n');
}

async function selectApproved(project: Project, policy: Policy, check: () => void) {
  const choices = actionsFor(project).filter(action=>action.reusable && !action.unavailable);
  const picked = await vscode.window.showQuickPick(choices.map(action => ({
    label:action.id, detail:action.program, picked:isApproved(project,action), action,
  })), {
    title:'Choose programs to verify on ' + project.label, canPickMany:true, ignoreFocusOut:true,
    placeHolder:'Only stable standalone actions qualify. Clear all to withdraw approvals.',
  });
  if (!picked) return;
  check();
  const client = project.sshClient;
  if (!client && picked.length) throw codeError('session_required','Connect SSH in the editor before verifying actions.');
  const actions: Record<string,string> = {};
  const pins: Record<string,string> = {};
  for (const {action} of picked) {
    const pin = await inspectAction(client!,action,{check,signal:project.signal});
    if (!pin) throw codeError('action_unverified',action.id + ' cannot be verified. Leave it unselected and use Run Once.');
    actions[action.id] = signature(project,action);
    pins[action.id] = pin;
  }
  policy.actions = actions;
  policy.actionPins = pins;
  return picked.length ? 'Approve only standalone programs that treat parameters as data and do not load mutable code. ' +
    'The login shell and application dependencies remain under the control of the server owner.\n\n' +
    picked.map(({action}) => summary(action) + '\nSHA-256 · ' + pins[action.id]).join('\n\n') :
    'Withdraw every automatic command approval for this profile.';
}

export async function manageSshActions(project: Project): Promise<void> {
  const check = checkChoice(project);
  if (!project.sshOptions) throw codeError('ssh_unavailable','Configure SSH for this connection first.');
  const policy: Policy = {...project.policy,actions:{...project.policy.actions},actionPins:{...project.policy.actionPins}};
  const title = 'SSH actions · ' + project.label;
  const option = await choose(title,[
    ['mode','SSH Commands',modeLabel[policy.sshCommands]],
    ['automatic','Automatic Server Access',policy.autoServices ? 'Enabled' : 'Off'],
    ['approve','Approve Named Actions',Object.keys(policy.actions).length + ' selected'],
    ['log','Set Error Log',policy.errorLog || 'Not set'],
    ['edit','Add or Edit Action','Fixed executable with typed parameters'],
    ...((policy.customActions || []).length ? [['remove','Remove Action'] as const] : []),
    ['mapping','PHP Lint Directory',policy.directoryConfirmed ? policy.workingDirectory : 'Mapping required'],
  ]);
  let detail: string | undefined;
  let changed: string | undefined;
  check();
  if (option === 'mapping') {
    await vscode.window.showInformationMessage('File and shell directories may identify different sites. ' +
      'Use Project Settings → Map Shell Directory to confirm the same site before running php.lint.');
    return;
  }
  if (option === 'mode') {
    policy.sshCommands = await choose('SSH Commands · ' + project.label,[
      ['askEveryTime','Ask Every Time','Review each command before execution'],
      ['disabled','Disabled','Block AI commands without closing your terminals'],
      ['approvedActions','Approved Actions','Review unverified actions and every raw command'],
      ['fullAccess','Full Access','Run arbitrary commands without individual prompts'],
    ]);
    if (policy.sshCommands === project.policy.sshCommands) return;
    detail = modeLabel[policy.sshCommands] + (policy.sshCommands === 'fullAccess'
      ? '\nAll authorized agents can run arbitrary commands as this SSH user, including on PROD. ' +
        'They can bypass file controls and backups, modify other sites, access databases and start processes ' +
        'that survive disconnect. The working directory is not a sandbox. Use a restricted server account.'
      : '\nPersonal terminals and tunnels are independent.');
  } else if (option === 'automatic') {
    policy.autoServices = await choose('Automatic Server Access · ' + project.label,[
      ['off','Require a Manual SSH Connection'],['on','Allow Automatic Server Access'],
    ]) === 'on';
    detail = policy.autoServices ? 'Allow Local Automatic with On Connect to start previously authorized SSH and ' +
      'MySQL work on a known route without a new prompt. This does not bypass revocation or MFA.' :
      'Require an existing SSH connection for new command and MySQL requests.';
  } else if (option === 'approve') {
    detail = await selectApproved(project,policy,check);
    if (!detail) return;
  } else if (option === 'log') {
    const path = await ask(title,'Absolute server log path or leave empty to clear',policy.errorLog,
      value => !value || (absolutePath.safeParse(value).success && !protectedPath(value,true)));
    policy.errorLog = path || undefined;
    changed = 'project.errors';
    detail = path ? 'Allow project.errors to return the last requested lines of ' + path +
      '. Logs can contain private information not recognized by the filter.' : 'Disable project.errors.';
  } else if (option === 'edit') {
    changed = await editAction(project,policy);
    detail = 'Save this action without automatic approval.\n' + JSON.stringify(policy.customActions!.find(a=>a.id===changed));
  } else {
    const id = await choose(title,policy.customActions!.map(action => [action.id,action.id,action.program] as const));
    policy.customActions = policy.customActions!.filter(action=>action.id!==id);
    changed = id;
    detail = 'Remove ' + id + ' and its automatic approval.';
  }
  if (changed) {
    delete policy.actions[changed];
    delete policy.actionPins![changed];
  }
  check();
  await confirm(title,'Apply SSH Settings', endpoint(project,true) + '\n' + project.environment + '\n' +
    detail + '\nThis affects SSH work. File access can remain active. Use Revoke AI Access to stop all agents on this connection.');
  check();
  await project.changePolicy(policy);
}
