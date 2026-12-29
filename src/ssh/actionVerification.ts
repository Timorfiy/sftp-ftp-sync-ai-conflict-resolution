import type SSHClient from '../core/remote-client/sshClient';
import type { OperationContext } from '../mcp/operationContext';
import type { Action } from './actions';
import { runChannel } from './execution';
import { quoteArgument } from './shell';

type Control = Pick<OperationContext, 'signal'|'check'>;
const digestLine = /^([a-f0-9]{64}) {2}-\n?$/;

// Automatic execution is deliberately limited to a verified POSIX login shell
// and executable. This does not claim that arbitrary application dependencies
// are immutable. Runtimes that may load project code always require a decision.
function inspectProgram(action: Action) {
  return [
    'shpath=$(/usr/bin/readlink -f /proc/$$/exe) || exit 125',
    'case "$shpath" in /usr/bin/bash|/bin/bash|/usr/bin/dash|/bin/dash) ;; *) exit 125 ;; esac',
    'prog=' + quoteArgument(action.program),
    'real=$(/usr/bin/readlink -f -- "$prog") || exit 125',
    '[ -f "$real" ] && [ -x "$real" ] || exit 125',
    'for file in "$prog" "$real" "$shpath" /usr/bin/env; do',
    '  while [ -n "$file" ]; do',
    '    [ ! -w "$file" ] || exit 125',
    '    file=${file%/*}',
    '  done',
    'done',
    'proof=$(/usr/bin/sha256sum -- "$shpath" "$real" /usr/bin/env) || exit 125',
    'printf "%s" "$proof" | /usr/bin/sha256sum',
  ].join('\n');
}

async function probe(client: SSHClient, control: Control, command: string) {
  const result = await runChannel(client,command,{
    check:() => control.check(), signal:control.signal, timeoutSeconds:10, maxOutputBytes:4096,
  });
  control.check();
  if (result.exitCode !== 0 || result.truncated || result.signal || result.stderr) return;
  return digestLine.exec(result.stdout)?.[1];
}

export async function inspectAction(client: SSHClient, action: Action, control: Control) {
  if (!action.reusable || action.unavailable) return;
  return probe(client,control,inspectProgram(action));
}

export function requireProgram(action: Action, pin: string, command: string) {
  // Close the normal approval-to-dispatch gap. A change here refuses the
  // command without falling back to an unverified invocation or replaying it.
  return 'actual=$(\n' + inspectProgram(action) + '\n) || exit 125\n' +
    '[ "$actual" = ' + quoteArgument(pin + '  -') + ' ] || exit 125\n' + command;
}

export function requireRegularFile(file: string) {
  const arg = quoteArgument(file);
  return '[ -f ' + arg + ' ] && [ "$(/usr/bin/readlink -f -- ' + arg + ')" = ' + arg + ' ] || exit 126\n';
}

export function fileCheck(path: string) {
  return requireRegularFile(path) + '/usr/bin/sha256sum < ' + quoteArgument(path);
}

export async function matchesFile(client: SSHClient, control: Control, path: string, expected: string) {
  try {
    const actual = await probe(client,control,fileCheck(path));
    return !!actual && actual === expected;
  } catch {
    control.check();
    return false;
  }
}
