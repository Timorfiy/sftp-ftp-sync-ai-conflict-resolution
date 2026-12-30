import * as path from 'path';
import { COMMAND_LIST_ACTIVEFOLDER } from '../constants';
import { FileType } from '../core';
import { LocalRoot } from '../access/choices';
import { downloadSelected, listSource } from './listDownload';
import { checkCommand } from './abstract/createCommand';
import { getActiveFolder } from './shared';
import { handleCtxFromUri } from '../fileHandlers';
import { listFiles } from '../helper';

export default checkCommand({
  id: COMMAND_LIST_ACTIVEFOLDER,

  async handleCommand() {
    const folderUri = getActiveFolder();
    if (!folderUri) {
      return;
    }

    const ctx = handleCtxFromUri(folderUri);
    const config = ctx.config;
    const root = new LocalRoot(ctx.fileService);
    const getFs = listSource(root, config);
    const remotefs = await getFs(ctx.target.remoteFsPath);
    const fileEntry = await remotefs.list(ctx.target.remoteFsPath);
    const filter = config.ignore ? file => !config.ignore!(file.fsPath) : undefined;

    const listItems = fileEntry.filter(file => !config.ignore?.(file.fspath)).map(file => ({
      name: path.basename(file.fspath) + (file.type === FileType.Directory ? '/' : ''),
      fsPath: file.fspath,
      type: file.type,
      description: '',
      getFs,
      filter,
    }));
    const selected = await listFiles(listItems);
    if (!selected) {
      return;
    }

    await downloadSelected(root, config, selected);
  },
});
