import { window, Uri } from 'vscode';
import * as path from 'path';
import { LocalRoot } from '../access/choices';
import { codeError } from '../access/storage';
import { createRemoteFile, createRemoteFolder } from '../fileHandlers/create';
import { boundFileContext } from '../fileHandlers/createFileHandler';
import { checkFileCommand } from './abstract/createCommand';
import { uriFromExplorerContextOrEditorContext } from './shared';

export function createEntryCommand(id: string, folder: boolean) {
  return checkFileCommand({
    id,
    getFileTarget(item, items) {
      const selected = uriFromExplorerContextOrEditorContext(item, items);
      if (!Array.isArray(selected)) return selected;
      if (selected.length > 1) throw codeError('ambiguous_target','Select a single folder.');
      return selected[0];
    },
    async handleFile(ctx) {
      const root = new LocalRoot(ctx.fileService);
      const name = await window.showInputBox({
        value: '',
        prompt: folder ? 'Please input folder name' : 'Please input file name',
      });
      if (name === undefined) return;
      root.check();
      if (/[\\\p{Cc}]/u.test(name) || name.split('/').some(part => !part || part==='.' || part==='..')) {
        throw codeError('unsafe_path','Choose a name below the selected folder.');
      }
      const uri = Uri.file(path.join(ctx.target.localFsPath, name));
      const child = boundFileContext(uri, ctx.fileService, ctx.config, ctx.profile);
      return folder ? createRemoteFolder(child) : createRemoteFile(child);
    },
  });
}
