import { exec } from 'child_process';
import { activeScope, localProgramSignature } from '../access/guards';
import { showErrorMessage } from '../host';
import { redactedErrorMessage } from '../security/redaction';
import { captureActivityError } from './activity';

export type HookType = 'preUpload' | 'postUpload' | 'preDownload' | 'postDownload' | 'preSync' | 'postSync';

interface HookContext {
  localPath: string;
  remotePath: string;
  host: string;
  protocol: string;
}

// Strip null bytes from values set in the child process environment.
// Null bytes terminate strings in POSIX and can corrupt env entries.
function sanitizeEnvValue(value: string): string {
  return value.replace(/\0/g, '');
}

function runShellCommand(
  command: string,
  ctx: HookContext,
  workspacePath?: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      SFTP_LOCAL_PATH: sanitizeEnvValue(ctx.localPath),
      SFTP_REMOTE_PATH: sanitizeEnvValue(ctx.remotePath),
      SFTP_HOST: sanitizeEnvValue(ctx.host),
      SFTP_PROTOCOL: sanitizeEnvValue(ctx.protocol),
    };

    const scope = activeScope();
    scope?.check();
    exec(command, { cwd: workspacePath, env, timeout: 30000, windowsHide: true,
      ...(scope ? {signal: scope.signal} : {}) }, error => {
      if (error) {
        reject(new Error('The local hook failed. Check the trusted command and its working directory.'));
        return;
      }
      resolve();
    });
  });
}

export async function runHook(
  hookType: HookType,
  hooks: Partial<Record<HookType, string>> | undefined,
  ctx: HookContext,
  workspacePath?: string
): Promise<void> {
  if (!hooks) {
    return;
  }
  const command = hooks[hookType];
  if (!command) {
    return;
  }
  try {
    const scope = activeScope();
    if (scope) {
      scope.check();
      const cwd = workspacePath || scope.service.workspace;
      const { signature, stable } = localProgramSignature(command, cwd);
      if (!await scope.approveLocal(hookType, command, signature, stable)) {
        throw new Error('The local hook was not approved.');
      }
      scope.check();
      if (localProgramSignature(command, cwd).signature !== signature) {
        throw new Error('The local hook changed during review. Inspect it again.');
      }
    }
    await runShellCommand(command, ctx, workspacePath);
    scope?.check();
  } catch (error) {
    if (!captureActivityError(error, { operation: hookType })) showErrorMessage(
      `Hook "${hookType}" failed: ${redactedErrorMessage(error)}`
    );
    throw error;
  }
}
