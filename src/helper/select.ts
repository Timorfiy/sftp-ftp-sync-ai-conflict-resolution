import * as vscode from 'vscode';
import { FileSystem, FileType } from '../core';
import * as path from 'path';

const ROOT = '@root';

interface IFileLookUp<T> {
  [x: string]: T[];
}

interface IFilePickerOption {
  type?: FileType;
  openSingleRoot?: boolean;
}

interface FileListChildItem extends FileListItem {
  parentFsPath: string;
}

interface FileListItem {
  name: string;
  fsPath: string;
  type: FileType;
  index?: number;

  description: string;
  detail?: string;

  getFs: (folder: string) => Promise<FileSystem>;
  filter?: (item: {fsPath: string}) => boolean;
}

async function showFiles<T extends FileListChildItem>(
  fileLookUp: IFileLookUp<T>,
  parent: T | null,
  files: T[],
  option: IFilePickerOption = {}
): Promise<T | undefined> {
  let avalibleFiles = files;
  let filter;
  if (option.type === FileType.Directory) {
    filter = file => file.type === FileType.Directory;
  } else {
    // don't show SymbolicLink
    filter = file => file.type !== FileType.SymbolicLink;
  }
  if (parent && parent.filter) {
    const parentFilter = parent.filter;
    const oldFilter = filter;
    filter = file => {
      return oldFilter(file) && parentFilter(file);
    };
  }
  avalibleFiles = avalibleFiles.filter(file => {
    if (file.parentFsPath === ROOT) {
      return true;
    }

    if (file.name === '.' || file.name === '..') {
      return true;
    }

    return filter(file);
  });

  const items = avalibleFiles
    .map(file => ({
      value: file,
      label: file.name,
      description: file.description,
      detail: file.parentFsPath === ROOT ? file.detail : undefined,
    }))
    .sort((l, r) => {
      if (l.value.type === r.value.type) {
        return l.label.localeCompare(r.label);
      } else if (l.value.type === FileType.Directory) {
        // dir goes to first
        return -1;
      } else {
        return 1;
      }
    });

  const result = !parent && option.openSingleRoot && items.length===1 ? items[0] : await vscode.window.showQuickPick(items, {
    placeHolder: 'Select a target...',matchOnDescription:true,matchOnDetail:true,
  });

  if (result === undefined) {
    return;
  }

  // no limit or limit to dir, so we can choose current folder
  const allowChooseFolder = option.type === undefined || option.type === FileType.Directory;

  if (allowChooseFolder) {
    if (result.label === '.') {
      return result.value;
    }
  }

  // select a file
  if (result.value.type === FileType.File) {
    return result.value;
  }

  const selectedValue = result.value;
  const selectedPath = selectedValue.fsPath;
  // One picker can browse several services with the same remote root.
  const key = selectedPath === ROOT ? ROOT : JSON.stringify([selectedValue.index,selectedPath]);
  const nextItems = fileLookUp[key];
  if (nextItems !== undefined) {
    return showFiles(fileLookUp, selectedValue, nextItems, option);
  }
  const fileSystem = await selectedValue.getFs(selectedPath);

  return fileSystem.list(selectedPath).then(subFiles => {
    const subItems = subFiles.map(file =>
      Object.assign({}, selectedValue, {
        name: path.basename(file.fspath) + (file.type === FileType.Directory ? '/' : ''),
        fsPath: file.fspath,
        parentFsPath: selectedPath,
        type: file.type,
        description: '',
      })
    );

    subItems.unshift(
      Object.assign({}, selectedValue, {
        name: '..',
        fsPath: selectedValue.parentFsPath,
        parentFsPath: '#will never reach here, cause the dir has alreay be cached#',
        type: FileType.Directory,
        description: 'go back',
      })
    );

    if (allowChooseFolder) {
      subItems.unshift(
        Object.assign({}, selectedValue, {
          name: '.',
          fsPath: selectedPath,
          parentFsPath: selectedValue.parentFsPath,
          type: FileType.Directory,
          description: 'choose current folder',
        })
      );
    }

    fileLookUp[key] = subItems;
    return showFiles(fileLookUp, selectedValue, subItems, option);
  });
}

export function listFiles<T extends FileListItem>(
  items: T[],
  option?: IFilePickerOption
): Promise<T & FileListChildItem | undefined> {
  const baseItems = items.map(item => Object.assign({}, item, { parentFsPath: ROOT }));
  const fileLookUp = {
    [ROOT]: baseItems,
  };
  return showFiles(fileLookUp, null, baseItems, option);
}
