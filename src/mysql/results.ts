import { Types, type FieldPacket, type ResultSetHeader } from 'mysql2';
import type { ToolData } from '../mcp/operationContext';
import { containsSecret } from '../security/redaction';

export const packetLimit = 2 * 1024 * 1024;
const pageLimit = 59 * 1024; // reserve room for transaction state and the host cursor
const totalLimit = 2 * 1024 * 1024;
const pageOverhead = 1024;
const maxPages = 256;
const sqlTypes: Record<string,string> = {
  LONGLONG:'BIGINT', NEWDECIMAL:'DECIMAL', LONG:'INT', SHORT:'SMALLINT', TINY:'TINYINT', INT24:'MEDIUMINT',
};

function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

function sensitive(value: string) {
  return containsSecret(value) || /[\p{Cf}]/u.test(value) || /\p{Cc}/u.test(value.replace(/[\n\t\r]/g,''));
}

function column(field: FieldPacket) {
  const name = field.name;
  const native = Types[field.columnType ?? field.type ?? -1] || 'UNKNOWN';
  return {
    ...(sensitive(name) ? {name:null,redacted:true} : {name}),
    type:sqlTypes[native] || native,
    ...(typeof field.flags === 'number' && field.flags & 32 ? {unsigned:true} : {}),
    ...(typeof field.flags === 'number' && field.flags & 1 ? {nullable:false} : {}),
  };
}

function statusFields(result: ResultSetHeader): ToolData {
  const data: ToolData = {};
  if (result.affectedRows !== undefined) data.affectedRows = result.affectedRows;
  // The protocol uses an unsigned length-coded integer. mysql2 3.27 decodes
  // the top half of BIGINT UNSIGNED as a signed decimal string in OK packets.
  const insertId: unknown = result.insertId;
  if (insertId !== undefined) data.insertId = typeof insertId === 'string' && /^-\d+$/.test(insertId)
    ? BigInt.asUintN(64,BigInt(insertId)).toString() : insertId;
  // mysql2 sets changedRows to zero even for packets that do not report it.
  if (/\bChanged:\s*\d+/i.test(result.info || '') && result.changedRows !== undefined) {
    data.changedRows = result.changedRows;
  }
  if (result.warningStatus !== undefined) data.warningCount = result.warningStatus;
  return data;
}

/** Raw driver rows and field packets are never retained across events. */
export class ResultPages {
  private pages: ToolData[] = [];
  private set = -1;
  private columns: ToolData[] = [];
  private page?: ToolData;
  private pageSize = 0;
  private total = 0;
  private full = false;
  private clipped = false;
  private omittedSet = false;

  /** Same count as the first response page, available before any page can be delivered. */
  get affectedRows(): number | undefined {
    const count = this.pages[0]?.affectedRows;
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  }

  private start(extra: ToolData = {}) {
    const page: ToolData = {status:'ready', resultSet:this.set, columns:this.columns, rows:[], rowCount:0, ...extra};
    const amount = bytes(page);
    if (this.pages.length >= maxPages || this.total + amount + pageOverhead > totalLimit) {
      this.full = this.clipped = true;
      return;
    }
    this.page = page;
    this.pages.push(page);
    this.pageSize = amount;
    this.total += amount + pageOverhead;
  }

  fields = (fields?: FieldPacket[]) => {
    this.set++;
    this.page = undefined;
    this.columns = [];
    this.omittedSet = false;
    if (this.full || !fields) return;
    this.columns = fields.map(column);
    if (bytes(this.columns) > pageLimit - 1024) {
      this.columns = [];
      this.omittedSet = this.clipped = true;
      this.start({omittedColumns:fields.length,reason:'column_limit'});
    } else this.start();
  };

  private cell(value: unknown): unknown {
    if (value === null) return null;
    if (Buffer.isBuffer(value)) {
      if (value.length > 4096) {
        this.clipped = true;
        return {binary:true,omitted:true,byteLength:value.length,reason:'binary_limit'};
      }
      if (containsSecret(value.toString('utf8'))) return {redacted:true,binary:true};
      return {binary:true,byteLength:value.length,hex:value.toString('hex')};
    }
    if (typeof value === 'string') {
      if (value.length > pageLimit - 1024 || bytes(value) > pageLimit - 1024) {
        this.clipped = true;
        return {omitted:true,byteLength:Buffer.byteLength(value),reason:'field_limit'};
      }
      if (sensitive(value)) return {redacted:true};
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'boolean') return value;
    this.clipped = true;
    return {omitted:true,reason:'unsupported_type'};
  }

  result = (value: unknown) => {
    if (this.full || this.omittedSet) return;
    if (!Array.isArray(value)) {
      this.start(statusFields(value as ResultSetHeader));
      return;
    }
    const row = value.map(cell=>this.cell(cell));
    const amount = bytes(row) + 1;
    if (!this.page) this.start();
    if (this.page && (this.page.rowCount === 50 ||
        (this.page.rowCount && this.pageSize + amount > pageLimit))) this.start();
    if (this.full || !this.page) return;
    if (this.pageSize + amount > pageLimit) {
      this.page.omittedRows = (this.page.omittedRows || 0) + 1;
      this.page.reason = 'row_limit';
      this.clipped = true;
      return;
    }
    if (this.total + amount > totalLimit) {
      this.full = this.clipped = true;
      return;
    }
    this.total += amount;
    this.pageSize += amount;
    this.page.rows.push(row);
    this.page.rowCount++;
  };

  finish(state: ToolData) {
    if (!this.pages.length) this.pages.push({status:'ready',resultSet:0,columns:[],rows:[],rowCount:0});
    return this.pages.map(page => ({
      ...page, ...state, truncated:this.clipped,
      ...(this.full ? {reason:'result_limit',limitBytes:totalLimit,limitPages:maxPages} : {}),
    }));
  }
}
