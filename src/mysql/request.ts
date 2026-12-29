import type { Project } from '../access/project';
import type { Database } from '../access/state';
import { endpoint } from '../access/choices';
import { OperationError, ToolData } from '../mcp/operationContext';
import { containsSecret, redactOutput } from '../security/redaction';
import { Control, MysqlSession } from './driver';

const fields = new Set(['workspace','connectionId','sessionId','requestId','timeoutSeconds',
  'databaseId','reason','sql','values','transactionId','action']);
const commands = {
  begin:'START TRANSACTION',commit:'COMMIT AND NO CHAIN NO RELEASE',rollback:'ROLLBACK AND NO CHAIN NO RELEASE',
};

function invalid(): never {
  throw new OperationError('invalid_request','Provide one SQL statement with positional values or one transaction action.','blocked');
}

// Inspect only the first few tokens. Do not copy or split a potentially large
// SQL statement, and do not treat a MySQL executable comment as ordinary text.
function prefix(sql:string) {
  const words: string[] = [];
  let at = 0;
  while (at < sql.length && words.length < 6) {
    if (/\s/.test(sql[at])) { at++; continue; }
    if (sql[at] === '#' || (sql.startsWith('--',at) && /\s/.test(sql[at+2]))) {
      const end = sql.indexOf('\n',at);
      if (end < 0) break;
      at = end + 1;
    } else if (sql.startsWith('/*',at)) {
      if (sql.startsWith('/*!',at)) return '/*!';
      const end = sql.indexOf('*/',at+2);
      if (end < 0) break;
      at = end + 2;
    } else {
      const start = at;
      while (at < sql.length && /[a-z_]/i.test(sql[at])) at++;
      if (at === start || at-start > 64) break;
      words.push(sql.slice(start,at).toUpperCase());
    }
  }
  return words.join(' ');
}

export interface Request {
  sql: string;
  values: unknown[];
  transactionId?: string;
  reason?: string;
  intent: 'begin' | 'commit' | 'rollback' | 'ddl' | 'session' | 'opaque' | 'other';
}

export function request(db: Database, input: ToolData): Request {
  if (Object.keys(input).some(key=>!fields.has(key)) || input.databaseId !== db.databaseId ||
    (input.transactionId !== undefined && (typeof input.transactionId !== 'string' || !input.transactionId)) ||
    (input.reason !== undefined && typeof input.reason !== 'string')) invalid();
  const {transactionId, reason} = input;
  if (input.action !== undefined) {
    const action = input.action;
    if ((action !== 'begin' && action !== 'commit' && action !== 'rollback') ||
        input.sql !== undefined || input.values !== undefined || (action === 'begin') === !!transactionId) return invalid();
    const sql = action === 'begin' && db.policy === 'readOnly' ? 'START TRANSACTION READ ONLY' : commands[action];
    return {sql,values:[],transactionId,reason,intent:action};
  }
  const sql = input.sql;
  const values = input.values === undefined ? [] : input.values;
  if (typeof sql !== 'string' || !sql.trim() || sql.includes('\0') || /\p{Cs}/u.test(sql) ||
      !Array.isArray(values) || values.length > 65535) invalid();
  for (const value of values) {
    if (value === null || typeof value === 'boolean' || (typeof value === 'string' && !/\p{Cs}/u.test(value))) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) invalid();
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new OperationError('unsafe_integer','Send large integers as exact strings.','blocked');
    }
  }

  // This only labels observed transaction changes. The server parses the
  // unmodified SQL and enforces a single statement and account permissions.
  const head = prefix(sql);
  const intent: Request['intent'] = /^COMMIT\b/.test(head) ? 'commit'
    : /^ROLLBACK\b(?!\s+(?:WORK\s+)?TO\b)/.test(head) ? 'rollback'
    : /^(?:START\s+TRANSACTION|BEGIN)\b/.test(head) ? 'begin'
    : /^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|LOCK|UNLOCK|ANALYZE|OPTIMIZE|REPAIR)\b/.test(head) ? 'ddl'
    : /^SET\b/.test(head) ? 'session'
    : /^(?:CALL|EXECUTE|XA)\b/.test(head) || head.startsWith('/*!') ? 'opaque' : 'other';
  // Defense in depth for session/account statements an otherwise restricted
  // user might still be allowed to run. This does not replace SHOW GRANTS.
  if (db.policy === 'readOnly' && (!/^(?:SELECT|WITH|SHOW|DESC|DESCRIBE|EXPLAIN|TABLE|VALUES|BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/.test(head)
    || /\/\*!/.test(sql) || (intent === 'begin' && /\bREAD\s+WRITE\b/.test(head)))) {
    throw new OperationError('read_only','Use a read statement or ask the owner to select a different policy.','denied');
  }
  return {sql,values:values.slice(),transactionId,reason,intent};
}

function visible(value:unknown) {
  return JSON.stringify(value).replace(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu,
    character=>'\\u{'+character.codePointAt(0)!.toString(16)+'}');
}

export function approvalDetails(project:Project, db:Database, req:Request) {
  if (containsSecret(req.sql) || req.values.some(v=>typeof v==='string' && containsSecret(v))) {
    throw new OperationError('secret_input','Do not include connection credentials in SQL or its parameters.','blocked');
  }
  return [
    visible(project.label) + ' · ' + project.environment, 'SSH · ' + visible(endpoint(project,true)),
    'MySQL · ' + visible(db.username + '@' + db.host + ':' + db.port) + ' · ' + visible(db.alias),
    'Initial schema · ' + visible(db.schema) + (db.tls ? ' · TLS' : ' · SSH server loopback'),
    req.transactionId ? 'Active transaction · ' + visible(req.transactionId) : 'Fresh database session',
    'SQL · ' + visible(req.sql), 'Bound values · ' + visible(req.values),
    req.reason ? 'Agent comment (untrusted) · ' + visible(redactOutput(req.reason,false)) : '',
    'Up to 50 rows per page and 2 MiB of results. An open transaction can hold locks between decisions.',
    'This can affect multiple rows, trigger other changes or commit prior work. A rollback is not guaranteed.',
  ].filter(Boolean).join('\n');
}

/** Refuse accounts whose complete read-only authority cannot be established.
 * Direct SELECT is supported. Grants of roles or routine EXECUTE are not. */
export async function verifyReader(session:MysqlSession, control:Control) {
  try {
    const grants = await session.inspect('SHOW GRANTS',control);
    const [rights] = await session.inspect(
      'SELECT CURRENT_ROLE(), EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.APPLICABLE_ROLES)',control
    );
    const onlyReads = grants.length > 0 && grants.every(([row]) =>
      typeof row === 'string' && /^GRANT (USAGE|SELECT|SHOW VIEW)(?:, (?:SELECT|SHOW VIEW))* ON .+ TO .+$/i.test(row)
      && !/ WITH GRANT OPTION/i.test(row));
    if (onlyReads && rights?.[0] === 'NONE' && Number(rights[1]) === 0) {
      if (!(session.status & 1)) await session.inspect('SET SESSION TRANSACTION READ ONLY',control);
      const [flags] = await session.inspect('SELECT @@session.transaction_read_only',control);
      if (Number(flags?.[0]) === 1 && (!(session.status & 1) || (session.status & 8192))) return;
    }
  } catch { control.check(); }
  throw new OperationError('read_only_unverified',
    'Choose a dedicated SELECT-only account without role grants or EXECUTE privileges. Read Only could not be verified.', 'denied');
}
