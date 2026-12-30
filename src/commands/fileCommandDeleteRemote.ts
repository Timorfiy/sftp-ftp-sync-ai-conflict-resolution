import app from '../app';
import { Uri, window } from 'vscode';
import { COMMAND_DELETE_REMOTE } from '../constants';
import { upath } from '../core';
import { removeRemote } from '../fileHandlers';
import { getFileService } from '../modules/serviceManager';
import { checkFileCommand } from './abstract/createCommand';
import { getActiveDocumentUri, uriFromExplorerContextOrEditorContext } from './shared';

const approved = new WeakMap<Uri, { targetId?: string; serviceId: number; check?: () => void }>();

export default checkFileCommand({
  id: COMMAND_DELETE_REMOTE,
  async getFileTarget(item, items) {
    if (await app.remoteExplorer?.remote?.fileAction('delete',item,items)) return;
    // Fall back to the active editor so the command is usable from the
    // Command Palette, where there is no context item.
    const targets =
      (await uriFromExplorerContextOrEditorContext(item, items)) || getActiveDocumentUri();

    if (!targets) {
      return;
    }

    const filename = Array.isArray(targets)
      ? targets.map(t => upath.basename(t.fsPath)).join(', ')
      : upath.basename(targets.fsPath);

    const destinations = new Map<string, number>();
    const planned = (Array.isArray(targets) ? targets : [targets]).map(uri => {
      const service = getFileService(uri);
      if (!service) throw new Error('Select a configured project.');
      const config = service.getConfig();
      const backup = config.backup;
      const coverage = backup?.enabled && backup.onDelete && backup.versions > 0
        ? 'Verified ' + (backup.location || 'remote') + ' backup required' : 'No backup. Cannot undo';
      const label = service.getConnectionLabel() + ' — ' + coverage;
      destinations.set(label, (destinations.get(label) || 0) + 1);
      return { uri, binding: { targetId: config.targetId, serviceId: service.id, check: config.assertCurrent } };
    });
    const detail = [...destinations].map(([label, count]) => label + ' (' + count + ')').join('\n');

    // Modal: this deletes on the server, and the command is now reachable from
    // the local explorer and the Command Palette, where it is easy to mistake
    // for a local delete.
    const result = await window.showWarningMessage(
      `Delete '${filename}' on the remote server?`,
      { modal: true, detail },
      'Delete'
    );

    if (result !== 'Delete') return;
    for (const { uri, binding } of planned) approved.set(uri, binding);
    return targets;
  },

  async handleFile(ctx) {
    const key = approved.has(ctx.target.localUri) ? ctx.target.localUri : ctx.target.remoteUri;
    const binding = approved.get(key);
    approved.delete(key);
    if (!binding || binding.targetId !== ctx.config.targetId || binding.serviceId !== ctx.fileService.id) {
      throw new Error('The selected project changed. Review the destination again.');
    }
    binding.check?.();
    return removeRemote(ctx);
  },
});
