import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { z } from 'zod';
import { Address, addressSchema, Launch, launchSchema } from './ipc';
import { OperationError } from './operationContext';

const MAX_AGE_MS = 45000;
const descriptor = addressSchema.extend({ processId:z.number().int().positive(), updatedAt:z.number().int().positive() });
const limit = 1024;
const run = promisify(execFile);

function privateDir(dir: string) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid!() || (stat.mode & 0o077)))) {
    throw new OperationError('ipc_permissions','Use a private editor directory without links.', 'blocked');
  }
}
function regular(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit || stat.nlink !== 1 ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid!() || (stat.mode & 0o077)))) {
    throw new OperationError('ipc_permissions','The private file cannot be verified.', 'blocked');
  }
  return fs.readFileSync(file, 'utf8');
}
function alive(pid: number) {
  // A permissions failure is not proof of process death.
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
const authDir = (directory: string, instance: string) => path.join(path.dirname(directory),'access-v1','ipc',instance);
const authFile = (directory: string, instance: string) => path.join(authDir(directory,instance),'exchange.key');

/** Recover only exact v2 records of dead hosts. Never delete an unknown file or directory tree. */
export function removeClosedExchanges(storage: string) {
  const directory = path.join(storage,'external-mcp');
  let names: string[];
  try {
    privateDir(directory);
    privateDir(path.join(storage,'access-v1'));
    privateDir(path.join(storage,'access-v1','ipc'));
    names = fs.readdirSync(directory);
  } catch { return; }
  for (const name of names) {
    if (!/^[\da-f-]{36}\.json$/i.test(name)) continue;
    try {
      const file = path.join(directory,name);
      const data = descriptor.parse(JSON.parse(regular(file)));
      if (name !== data.instance + '.json' || alive(data.processId)) continue;
      const folder = authDir(directory,data.instance);
      privateDir(folder);
      const key = authFile(directory,data.instance);
      if (!/^[a-f0-9]{64}$/.test(regular(key))) continue;
      fs.unlinkSync(key);
      fs.unlinkSync(file);
      fs.rmdirSync(folder);
    } catch { /* Stale descriptors are independently rejected on every use. */ }
  }
}

/** Called only for a newly generated, empty private directory, before its first write. */
async function restrictWindows(dir: string) {
  if (process.platform !== 'win32') return;
  const system = path.join(process.env.SystemRoot || 'C:\\Windows','System32');
  const options = {windowsHide:true,timeout:5000,encoding:'utf8' as const};
  const identity = await run(path.join(system,'whoami.exe'),['/user','/fo','csv','/nh'],options);
  const sid = identity.stdout.match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (!sid) throw new Error('Current Windows identity is unavailable.');
  await run(path.join(system,'icacls.exe'),[dir,'/inheritance:r','/grant:r','*' + sid + ':(OI)(CI)F'],options);
}

export async function publishExternalConnection(storage: string, info: Address, key: string, revoke: () => void) {
  const address = addressSchema.parse(info);
  const directory = path.join(storage,'external-mcp');
  const folder = authDir(directory,address.instance);
  const keyFile = authFile(directory,address.instance);
  const file = path.join(directory,address.instance + '.json');
  const temp = file + '.tmp';
  fs.mkdirSync(directory,{recursive:true, mode:0o700});
  privateDir(directory);
  fs.mkdirSync(path.dirname(folder),{recursive:true,mode:0o700});
  privateDir(path.dirname(folder));
  fs.mkdirSync(folder,{mode:0o700});
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  function dispose() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const owned of [file,temp,keyFile]) {
      try { fs.unlinkSync(owned); } catch { /* An expired record cannot authorize a socket. */ }
    }
    try { fs.rmdirSync(folder); } catch { /* Never remove unexpected contents. */ }
  }
  function update() {
    const value = {...address,processId:process.pid,updatedAt:Date.now()};
    fs.writeFileSync(temp, JSON.stringify(value), {flag:'wx',mode:0o600});
    fs.renameSync(temp,file);
  }
  try {
    await restrictWindows(folder);
    privateDir(folder);
    fs.writeFileSync(keyFile,key,{flag:'wx',mode:0o600});
    update();
    timer = setInterval(()=>{
      try { update(); }
      catch { revoke(); dispose(); }
    },10000);
    timer.unref();
    return {dispose};
  } catch {
    dispose();
    throw new OperationError('ipc_permissions','External discovery cannot protect its credentials. Check the user data directory.', 'blocked');
  }
}

export function listExternalConnections(directory: string): Address[] {
  if (!path.isAbsolute(directory) || /^(?:\\\\|\/\/)/.test(directory)) {
    throw new OperationError('ipc_permissions','Choose a local absolute discovery directory.', 'blocked');
  }
  if (!fs.existsSync(directory)) return [];
  privateDir(directory);
  const found: Address[] = [];
  let incompatible = false;
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    try {
      const file = path.join(directory,name);
      if (!/^[\da-f-]{36}\.json$/i.test(name)) {
        if (/^\d+-[\da-f-]{36}\.json$/i.test(name)) incompatible = true;
        continue;
      }
      const raw = JSON.parse(regular(file));
      if (raw?.version !== 2) { incompatible = true; continue; }
      const data = descriptor.parse(raw);
      const age = Date.now() - data.updatedAt;
      if (name !== data.instance + '.json' || age > MAX_AGE_MS || age < -5000 || !alive(data.processId)) continue;
      found.push({version:data.version,instance:data.instance});
    } catch { /* An unreadable or incomplete record grants nothing. */ }
  }
  if (!found.length && incompatible) throw new OperationError('protocol_mismatch','Restart the editor and your MCP connection.', 'blocked');
  return found;
}

export function readExternalKey(directory: string, address: Address): Launch {
  const {instance} = addressSchema.parse(address);
  const folder = authDir(directory,instance);
  privateDir(path.dirname(folder));
  privateDir(folder);
  return launchSchema.parse({...address,key:regular(authFile(directory,instance))});
}
