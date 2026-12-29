import { promises as fs } from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { version } from '../../package.json';
import { OperationError, ToolData } from './operationContext';

export const topics: Record<string,[string,string]> = {
  start:['Start here','README.md'],
  setup:['Set up connections and profiles','docs/connection-settings.md'],
  permissions:['Project access and private settings','docs/project-access.md'],
  local:['Local file workflows','docs/configuration.md'],
  recovery:['Troubleshooting and recovery','docs/troubleshooting.md'],
  commands:['Editor commands','docs/commands.md'],
  options:['Configuration options','docs/options.md'],
  platforms:['Supported platforms','docs/platform-compatibility.md'],
};

const pageSize = 12000;
function cursor(topic:string, text:string, offset:number) {
  return createHash('sha256').update(version).update(topic).update(String(offset)).update(text).digest('hex');
}
async function source(file: string) {
  const root = path.join(__dirname,'..');
  for (const name of [file, file.toLowerCase()]) {
    try { return await fs.readFile(path.join(root,name),'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new OperationError('documentation_missing','Reinstall the complete SFTP Sync AI package.','blocked');
}
export async function documentation(input: ToolData) {
  const topic = input.topic;
  if (!topic && !input.cursor) return {ok:true,version,topics:Object.entries(topics).map(([id,[title]])=>({topic:id,title}))};
  if (!Object.hasOwnProperty.call(topics,topic)) throw new OperationError('topic_not_found','Call get_documentation without arguments first.', 'blocked');
  const [title,file] = topics[topic];
  const value = await source(file);
  let offset = 0;
  if (input.cursor) {
    while (offset < value.length && cursor(topic,value,offset) !== input.cursor) offset += pageSize;
    if (offset >= value.length) throw new OperationError('cursor_expired','Start this topic again.', 'blocked');
  }
  const next = offset + pageSize;
  return {ok:true,version,topic,title,content:value.slice(offset,next),
    related:Object.keys(topics).filter(item=>item !== topic),
    ...(next < value.length ? {cursor:cursor(topic,value,next)} : {})};
}
