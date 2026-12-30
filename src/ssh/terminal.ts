import * as vscode from 'vscode';
import type SSHClient from '../core/remote-client/sshClient';
import { Dismissed } from '../access/choices';
import { redactText } from '../security/redaction';
import { closeShell, prepareShell } from './shell';
import { TerminalOutput } from './terminalOutput';

export async function openTerminal(
  client: SSHClient,
  label: string,
  directory: string | undefined,
  onClosed: () => void
): Promise<vscode.Terminal> {
  const name = label.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || 'SSH';
  let channel = await client.shell(80, 24);
  let initial: Buffer | undefined;
  if (directory !== undefined) {
    const checked = await prepareShell(channel, directory).catch(() => undefined);
    if (!checked?.ok) {
      closeShell(channel);
      const fallback = 'Open Home Directory';
      if (await vscode.window.showWarningMessage(
        name + ' could not open the requested shell directory. Open a new login shell in the default home directory?',
        {modal:true,detail:redactText(JSON.stringify(directory))}, fallback
      ) !== fallback) throw new Dismissed('Terminal opening cancelled.');
      channel = await client.shell(80, 24);
    } else {
      initial = checked.rest;
    }
  }

  const write = new vscode.EventEmitter<string>();
  const closed = new vscode.EventEmitter<number | void>();
  const screen = new TerminalOutput();
  const resize = ({rows, columns}: vscode.TerminalDimensions) => {
    if (rows > 0 && columns > 0) channel.setWindow(rows, columns, 0, 0);
  };
  let ended = false;
  function finish() {
    if (ended) return;
    ended = true;
    channel.removeListener('data', output);
    closed.fire();
    closed.dispose();
    write.dispose();
    onClosed();
  }
  function output(data: Buffer) {
    const display = screen.write(data);
    if (display && !ended) write.fire(display);
  }
  function stop() {
    if (ended) return;
    finish();
    closeShell(channel);
  }
  channel.once('close', finish).once('error', stop);
  const pty: vscode.Pseudoterminal = {
    onDidWrite: write.event,
    onDidClose: closed.event,
    open(dimensions) {
      if (ended) return;
      if (dimensions) resize(dimensions);
      if (initial) output(initial);
      initial = undefined;
      channel.on('data', output);
      channel.stderr?.resume();
      channel.resume();
    },
    close: stop,
    handleInput(data) {
      if (!ended) channel.write(data);
    },
    setDimensions(dimensions) {
      if (!ended) resize(dimensions);
    },
  };
  try {
    const terminal = vscode.window.createTerminal({name, pty, isTransient:true});
    terminal.show();
    return terminal;
  } catch (error) {
    stop();
    throw error;
  }
}
