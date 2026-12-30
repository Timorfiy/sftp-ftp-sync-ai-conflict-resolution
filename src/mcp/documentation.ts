import { promises as fs } from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { version } from '../../package.json';
import guides from '../../resources/mcp/guides.json';
import { OperationError, ToolData } from './operationContext';

export const topics: Record<string,string[]> = guides;
const pageSize = 12 * 1024;

function missing(): never {
  throw new OperationError('topic_not_found','Read the index without arguments or request tool:NAME using a listed tool name.', 'blocked');
}

async function source(file: string) {
  const root = path.join(__dirname,'..');
  for (const name of [file, file.toLowerCase()]) {
    try { return await fs.readFile(path.join(root,name),'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new OperationError('documentation_missing','Reinstall the complete SFTP Sync AI package.','blocked');
}

/** Resolve only the embedded index, never caller-provided file paths. */
export async function documentation(input: ToolData) {
  const topic = input.topic;
  if (!topic && !input.cursor) return {ok:true,version,topics:Object.entries(topics).map(([id,[title]])=>({topic:id,title}))};
  const tool = typeof topic === 'string' && /^tool:[a-z_]+$/.test(topic) ? topic.slice(5) : undefined;
  const id = tool ? 'tools' : topic;
  if (!Object.hasOwnProperty.call(topics,id)) missing();
  const [title,file,...related] = topics[id];
  let value = await source(file);
  if (tool) {
    const section = value.split(/^## /m).find(s=>s.split(/\r?\n/,1)[0]===tool);
    if (!section) return missing();
    value = '## ' + section;
  }
  const bytes = Buffer.from(value);
  const digest = createHash('sha256').update(version).update(topic).update(bytes).digest('hex');
  const cursor = (offset:number)=>createHash('sha256').update(digest).update(String(offset)).digest('hex');
  const advance = (start:number)=>{
    let end = Math.min(start+pageSize,bytes.length);
    while (end < bytes.length && (bytes[end]&192)===128) --end;
    return end;
  };
  let offset = 0;
  if (input.cursor) {
    while (offset < bytes.length && cursor(offset) !== input.cursor) offset=advance(offset);
    if (offset >= bytes.length) throw new OperationError('cursor_expired','Start this topic again.', 'blocked');
  }
  const next = advance(offset);
  return {ok:true,version,topic,title:tool || title,content:bytes.subarray(offset,next).toString('utf8'),related,
    ...(next < bytes.length ? {cursor:cursor(next)} : {})};
}
