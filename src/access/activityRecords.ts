import * as fs from 'fs';
import * as path from 'path';
import { codeError, privateWriteInProgress, readPrivate, writePrivate } from './storage';
import type { Entry } from './trace';

// Keep small operations in the original single-file format. Large pending
// batches update just the affected page. All files use the same checked,
// atomically replaced private envelope. No append log or replay of commands.
const pageSize = 32;
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const temporary = new RegExp(`^(${uuid})\\.record(?:\\.(0|[1-9]\\d{0,8})\\.items)?\\.${uuid}\\.tmp$`);
const pageFile = (file:string, offset:number) => file + '.' + offset + '.items';
interface Page {
  operationId: string;
  offset: number;
  items: Entry['items'];
}
export class ActivityRecords {
  private lengths = new Map<string,number>();

  async read(file:string): Promise<Entry | undefined> {
    const entry = await readPrivate(file) as (Entry & { itemCount?: number }) | undefined;
    if (entry?.itemCount === undefined) return entry;
    const count = entry.itemCount;
    const invalid = () => codeError('state_invalid','The saved Activity items are incomplete. Check private storage.');
    if (!Number.isSafeInteger(count) || count <= 2*pageSize || !Array.isArray(entry.items) || entry.items.length) {
      throw invalid();
    }
    for (let offset=0;offset<count;offset+=pageSize) {
      const row = await readPrivate(pageFile(file,offset)) as Page | undefined;
      const expected = Math.min(pageSize,count-offset);
      if (!row || row.operationId !== entry.operationId || row.offset !== offset || !Array.isArray(row.items) ||
          row.items.length < expected || row.items.length > pageSize) throw invalid();
      // The final page can grow before the new count reaches disk. No new
      // item is dispatched until both writes have completed.
      entry.items.push(...row.items.slice(0,expected));
    }
    delete entry.itemCount;
    this.lengths.set(file,count);
    return entry;
  }

  async write(file:string,entry:Entry,index?:number) {
    const count = entry.items.length;
    const previous = this.lengths.get(file) || 0;
    if (count <= 2*pageSize || entry.status !== 'pending') {
      try {
        await writePrivate(file,entry);
        if (previous) await this.removePages(file);
        return;
      } catch (error) {
        // Keep an unusually large completed group paged, too.
        if (error.code !== 'state_limit' || count <= 2*pageSize) throw error;
      }
    }
    const single = previous > 0 && index !== undefined && (count === previous || (count === previous+1 && index===previous));
    const first = single ? index! - index! % pageSize : 0;
    for (let offset=first;offset<count;offset+=pageSize) {
      await writePrivate(pageFile(file,offset),{
        operationId:entry.operationId,offset,items:entry.items.slice(offset,offset+pageSize),
      });
      if (single) break;
    }
    if (!single || previous !== count) await writePrivate(file,{...entry,items:[],itemCount:count});
    this.lengths.set(file,count);
  }

  async removePages(file:string) {
    const count = this.lengths.get(file) || 0;
    for (let offset=0;offset<count;offset+=pageSize) {
      await fs.promises.unlink(pageFile(file,offset)).catch(error=>{
        if (error.code !== 'ENOENT') throw error;
      });
    }
    this.lengths.delete(file);
  }

  // Only release a verified staging file. Never promote it to a receipt,
  // remove a live writer's file or infer ownership from a .tmp suffix alone.
  async cleanTemporary(file:string, connectionId:string, entries:ReadonlyMap<string,Entry>) {
    const match = temporary.exec(path.basename(file));
    if (!match || privateWriteInProgress(file)) return;
    try {
      const copy = await readPrivate(file) as Partial<Entry & Page> | undefined;
      if (!copy || copy.operationId !== match[1] || !Array.isArray(copy.items)) return;
      if (match[2] === undefined) {
        if (copy.connectionId !== connectionId) return;
      } else if (copy.offset !== Number(match[2]) || copy.offset % pageSize ||
          entries.get(copy.operationId)?.connectionId !== connectionId) return;
      await fs.promises.unlink(file);
    } catch { /* Leave unrecognized or busy copies alone. They never authorize an operation. */ }
  }

  // A crash before publishing a first page count or after compaction can
  // leave unused pages. The calling Journal owns this connection exclusively.
  async cleanUnused(file:string,offset:number) {
    if (offset >= (this.lengths.get(file) || 0)) {
      await fs.promises.unlink(pageFile(file,offset)).catch(error=>{
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
}
