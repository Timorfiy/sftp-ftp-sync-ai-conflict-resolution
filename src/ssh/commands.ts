import { endpoint } from '../access/choices';
import type { Project } from '../access/project';
import { OperationContext, OperationError, ToolData } from '../mcp/operationContext';
import { containsSecret, redactOutput } from '../security/redaction';
import { Action, actionInfo, actionsFor, CommandPlan, isApproved, planCommand, structuredResult } from './actions';
import { fileCheck, inspectAction, matchesFile, requireProgram, requireRegularFile } from './actionVerification';
import { CommandResult, runChannel } from './execution';

export { manageSshActions } from './manageActions';

export function sshActions(project: Project, category?: string): ToolData {
  const policy = project.policy.sshCommands;
  const actions = policy === 'disabled' || !project.sshOptions ? [] :
    actionsFor(project).filter(item => !category || item.id.split('.')[0] === category);
  return {policy, actions:actions.map(action => actionInfo(project,action)),
    arbitraryCommands:policy === 'disabled' ? 'disabled' : policy === 'fullAccess' ? 'allowed' : 'askEveryTime'};
}

function visible(value: unknown) {
  return JSON.stringify(value).replace(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu,
    character => '\\u{' + character.codePointAt(0)!.toString(16) + '}');
}

async function approve(project: Project, input: ToolData, plan: CommandPlan, ctx: OperationContext, changed = false) {
  if (containsSecret(input.command ?? '') ||
    Object.values(input.parameters || {}).some(value => typeof value === 'string' && containsSecret(value))) {
    ctx.fail('secret_input','Do not pass connection credentials as command arguments.','blocked');
  }
  await ctx.approve('Run one SSH command?',[
    visible(project.label) + ' · ' + project.environment, visible(endpoint(project,true)),
    changed ? 'The approved program could not be verified. Automatic approval was removed.' : '',
    'Directory · ' + (plan.directory ? visible(plan.directory) : 'SSH login directory'),
    'Command · ' + visible(plan.command),
    plan.file ? 'Version check before and after · ' + visible(fileCheck(plan.file.absolute)) : '',
    input.action ? 'Action · ' + visible(input.action) + ' · ' + visible(input.parameters ?? {}) : '',
    input.reason ? 'Agent comment (untrusted) · ' + visible(redactOutput(input.reason,false)) : '',
    'Combined output up to ' + plan.maxOutputBytes + ' bytes · ' + plan.timeoutSeconds + ' seconds',
    'Runs with the server account’s permissions. It can change files and databases or outlive the SSH channel.',
  ].filter(Boolean).join('\n'));
  ctx.check();
}

async function forgetApproval(project: Project, action: Action) {
  delete project.policy.actions[action.id];
  if (project.policy.actionPins) delete project.policy.actionPins[action.id];
  await project.folder.save();
}

export async function executeSsh(project: Project, input: ToolData, ctx: OperationContext): Promise<ToolData> {
  ctx.check();
  const policy = project.policy;
  if (policy.sshCommands === 'disabled') ctx.fail('ssh_disabled','SSH Commands is disabled for this profile.','denied');
  if (!project.sshOptions) ctx.fail('ssh_unavailable','Configure SSH for this connection first.','blocked');
  const plan = planCommand(project,input);
  const action = plan.action;
  if (plan.file) plan.command = requireRegularFile(plan.file.absolute) + plan.command;
  if (action?.id === 'project.errors') plan.command = requireRegularFile(policy.errorLog!) + plan.command;
  const pinned = policy.sshCommands === 'approvedActions' && action && isApproved(project,action);
  if (!pinned && policy.sshCommands !== 'fullAccess') await approve(project,input,plan,ctx);

  const ssh = await project.openSsh(false);
  ctx.check();
  let command = plan.command;
  let protectedProgram = false;
  if (action && pinned) {
    const expected = policy.actionPins![action.id];
    const actual = await inspectAction(ssh,action,ctx);
    ctx.check();
    if (expected && expected === actual && isApproved(project,action)) {
      protectedProgram = true;
      command = requireProgram(action,expected,command);
    } else {
      await forgetApproval(project,action);
      ctx.check();
      await approve(project,input,plan,ctx,true);
    }
  }

  let version: string | undefined;
  if (plan.file) {
    const {path, ref, absolute} = plan.file;
    version = await ctx.verifyFile(path,ref);
    ctx.check();
    if (!await matchesFile(ssh,ctx,absolute,version)) {
      ctx.fail('stale_revision','The shell file does not match the confirmed version. Recheck the file and directory mapping.','blocked');
    }
  }

  ctx.check();
  await ctx.beforeSend();
  let result: CommandResult;
  try {
    ctx.check();
    result = await runChannel(ssh,command,{
      check:() => ctx.check(), signal:ctx.signal,
      timeoutSeconds:plan.timeoutSeconds, maxOutputBytes:plan.maxOutputBytes,
    });
  } catch (error) {
    if (error instanceof OperationError || error?.code === 'ssh_channel_unavailable') {
      await ctx.refused();
      if (error instanceof OperationError) throw error;
      ctx.fail('ssh_channel_unavailable','Check server permissions and MaxSessions. Close an unused SSH channel.','blocked');
    }
    ctx.fail('command_unknown','The server did not confirm the command. Verify its effects before retrying.','unknown');
  }

  const {exitCode, signal, stdout, stderr, truncated, stopped} = result;
  const status = {exitCode, signal, truncated, stdoutBytes:Buffer.byteLength(stdout), stderrBytes:Buffer.byteLength(stderr)};
  if (exitCode === undefined && !signal) {
    if (!plan.file && !ctx.signal.aborted) ctx.output(stdout,stderr,true);
    ctx.fail(stopped === 'timeout' ? 'command_timeout' : 'command_unknown',
      'The command may still be running. Verify its effects before retrying.','unknown',{...status,truncated:true});
  }
  await ctx.confirmed();
  if (protectedProgram && exitCode === 125 && action && !ctx.signal.aborted &&
      await inspectAction(ssh,action,ctx) !== policy.actionPins?.[action.id]) {
    ctx.check();
    await forgetApproval(project,action);
    ctx.fail('action_changed','The executable could not be verified. Review the action before trying again.','failed',status);
  }
  if (plan.file && !await matchesFile(ssh,ctx,plan.file.absolute,version!)) {
    ctx.fail('stale_revision','The file changed or its version could not be rechecked after PHP lint.','failed',status);
  }
  if (!ctx.signal.aborted) {
    ctx.check();
    ctx.output(stdout,stderr,truncated);
  }
  if (signal) ctx.fail('command_signal','The server reported signal ' + signal + '.','failed',status);
  if (exitCode === 127) ctx.fail('command_unavailable','The server could not find the requested program.','failed',status);
  if (exitCode !== 0) ctx.fail('command_failed','SSH command exited with code ' + exitCode + '.','failed',status);
  return {status:'completed', ...status, ...structuredResult(action,stdout)};
}
