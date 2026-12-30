import { posix } from 'path';
import * as vscode from 'vscode';
import { FileSystem, FileType } from '../core';

interface FilePickerOptions {
  type?: FileType;
  openSingleRoot?: boolean;
}

interface FileListItem {
  name: string;
  fsPath: string;
  type: FileType;
  description: string;
  detail?: string;
  getFs: (folder: string) => Promise<FileSystem>;
  filter?: (item: {fsPath: string}) => boolean;
}

interface Row<T> extends vscode.QuickPickItem {
  value: T;
  action: 'open' | 'select' | 'back';
}

// Labels and paths come from real services. A service called "." must never
// behave as the user's explicit "choose current folder" action.
export async function listFiles<T extends FileListItem>(
  items: T[],
  options: FilePickerOptions = {}
): Promise<T | undefined> {
  const rows = (entries: T[]): Row<T>[] => entries
    .filter(item => item.type === FileType.Directory ||
      (item.type === FileType.File && options.type !== FileType.Directory))
    .map((item): Row<T> => ({
      value: item, label: item.name, description: item.description, detail: item.detail,
      action: item.type === FileType.Directory ? 'open' : 'select',
    }))
    .sort((a,b) => a.value.type === b.value.type ? a.label.localeCompare(b.label)
      : a.value.type === FileType.Directory ? -1 : 1);

  // Cache by the selected object, not the path. Two services can show the
  // same absolute path while returning entirely different children.
  const children = new Map<T, Row<T>[]>();
  const levels = [rows(items)];
  let first = true;
  while (levels.length) {
    const current = levels[levels.length-1];
    const choice = first && options.openSingleRoot && current.length === 1 && current[0].action === 'open'
      ? current[0] : await vscode.window.showQuickPick(current, {
        placeHolder: 'Select a target...', matchOnDescription: true, matchOnDetail: true,
      });
    first = false;
    if (!choice) return;
    if (choice.action === 'back') {
      levels.pop();
      continue;
    }
    const selected = choice.value;
    if (choice.action === 'select') return selected;

    let next = children.get(selected);
    if (!next) {
      const fs = await selected.getFs(selected.fsPath);
      const entries = await fs.list(selected.fsPath);
      next = rows(entries.map(file => ({
        ...selected, name: posix.basename(file.fspath) + (file.type === FileType.Directory ? '/' : ''),
        fsPath: file.fspath, type: file.type, description: '', detail: undefined,
      })).filter(file => !selected.filter || selected.filter(file)));
      next.unshift({action:'back', value:selected, label:'..', description:'go back'});
      if (options.type === undefined || options.type === FileType.Directory) {
        next.unshift({action:'select', value:selected, label:'.', description:'choose current folder'});
      }
      children.set(selected,next);
    }
    levels.push(next);
  }
}
