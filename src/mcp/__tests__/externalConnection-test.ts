import { execFile } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { listExternalConnections, publishExternalConnection, readExternalKey } from '../externalConnection';
import { Address, VERSION } from '../ipc';

const run = promisify(execFile);
const session = () => ({ version: VERSION, instance: randomUUID() } as Address);

describe('external editor discovery', () => {
  let directory: string;
  let registry: string;
  let address: Address;
  let key: string;
  const revoke = jest.fn();
  const publications: Array<{ dispose(): void }> = [];
  const file = (addr = address) => path.join(registry, addr.instance + '.json');
  const keyFile = (addr = address) => path.join(directory, 'access-v1', 'ipc', addr.instance, 'exchange.key');

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-discovery-'));
    registry = path.join(directory, 'external-mcp');
    address = session();
    key = randomBytes(32).toString('hex');
    revoke.mockReset();
  });
  afterEach(() => {
    publications.splice(0).forEach(p => p.dispose());
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function publish(addr = address, secret = key) {
    const result = await publishExternalConnection(directory, addr, secret, revoke);
    publications.push(result);
    return result;
  }

  test('T15: discovery describes the live instance without credentials, project roots or executable paths', async () => {
    const published = await publish();
    const raw = fs.readFileSync(file(), 'utf8');
    expect(raw.includes(key)).toBe(false);
    expect(JSON.parse(raw)).toEqual({ ...address, processId: process.pid, updatedAt: expect.any(Number) });
    expect(fs.readdirSync(registry)).toEqual([path.basename(file())]);
    expect(listExternalConnections(registry)).toEqual([address]);
    expect(readExternalKey(registry, address).key === key).toBe(true);
    published.dispose();
    published.dispose();
    expect(listExternalConnections(registry)).toEqual([]);
    expect(fs.existsSync(keyFile())).toBe(false);
    expect(fs.existsSync(path.dirname(keyFile()))).toBe(false);
    expect(() => readExternalKey(registry, address)).toThrow();
  });

  test('T15: the private exchange key is accessible only through a user-owned directory', async () => {
    await publish();
    if (process.platform !== 'win32') {
      for (const dir of [registry, path.dirname(keyFile()), path.dirname(path.dirname(keyFile()))]) {
        expect(fs.lstatSync(dir).mode & 0o777).toBe(0o700);
        expect(fs.lstatSync(dir).uid).toBe(process.getuid!());
      }
      for (const name of [file(), keyFile()]) expect(fs.statSync(name).mode & 0o777).toBe(0o600);
      fs.chmodSync(keyFile(), 0o644);
      expect(() => readExternalKey(registry, address)).toThrow(expect.objectContaining({ code: 'ipc_permissions' }));
      fs.chmodSync(file(), 0o644);
      expect(listExternalConnections(registry)).toEqual([]);
      fs.chmodSync(registry, 0o755);
      expect(() => listExternalConnections(registry)).toThrow(expect.objectContaining({ code: 'ipc_permissions' }));
      return;
    }
    const script = [
      "$ErrorActionPreference='Stop'",
      '$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      '$file=[IO.File]::GetAccessControl($env:SFTP_TEST_KEY_FILE)',
      '$parent=[IO.Directory]::GetAccessControl([IO.Path]::GetDirectoryName($env:SFTP_TEST_KEY_FILE))',
      // Report only well-known principal classes. Never print a username, SID, path or key.
      'function Get-AllowClasses($acl) { foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {',
      'if ($rule.AccessControlType -ne "Allow") { continue }',
      '$sid=$rule.IdentityReference.Value',
      '$kind=if ($sid -eq $me) {"user"} elseif ($sid -eq "S-1-5-18") {"system"} elseif ($sid -eq "S-1-5-32-544") {"administrators"} else {"other"}',
      'if ($rule.IsInherited) {"inherited-"+$kind} else {$kind} } }',
      '[pscustomobject]@{ protected=$parent.AreAccessRulesProtected; directory=@(Get-AllowClasses $parent); file=@(Get-AllowClasses $file) } | ConvertTo-Json -Compress',
    ].join('; ');
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, SFTP_TEST_KEY_FILE: keyFile() }, windowsHide: true, timeout: 8000, encoding: 'utf8',
    });
    expect(JSON.parse(result.stdout)).toEqual({ protected: true, directory: ['user'], file: ['inherited-user'] });
  }, 15000);

  test('old, malformed, dead, future and stale records cannot identify a live destination', async () => {
    await publish();
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    for (const bad of [
      '{unfinished', ' '.repeat(1025), null, { ...raw, instance: randomUUID() },
      { ...raw, processId: -1 }, { ...raw, processId: 2147483647 },
      { ...raw, updatedAt: Date.now() - 60000 }, { ...raw, updatedAt: Date.now() + 60000 },
      { ...raw, configuration: {} }, { ...raw, key: 'disallowed' },
    ]) {
      fs.writeFileSync(file(), typeof bad === 'string' ? bad : JSON.stringify(bad));
      if (bad === null) {
        expect(() => listExternalConnections(registry)).toThrow(expect.objectContaining({ code: 'protocol_mismatch' }));
      } else expect(listExternalConnections(registry)).toEqual([]);
    }
    fs.writeFileSync(file(), JSON.stringify({ ...raw, version: 1 }));
    expect(() => listExternalConnections(registry)).toThrow(expect.objectContaining({ code: 'protocol_mismatch' }));
    fs.renameSync(file(), path.join(registry, process.pid + '-' + address.instance + '.json'));
    expect(() => listExternalConnections(registry)).toThrow(expect.objectContaining({ code: 'protocol_mismatch' }));
    const current = session();
    await publish(current);
    expect(listExternalConnections(registry)).toEqual([current]);
  });

  test('two windows publish separate records and disposing one preserves the other', async () => {
    const first = await publish();
    const next = session();
    const fresh = randomBytes(32).toString('hex');
    await publish(next, fresh);
    expect(listExternalConnections(registry)).toHaveLength(2);
    first.dispose();
    expect(listExternalConnections(registry)).toEqual([next]);
    expect(readExternalKey(registry, next).key === fresh).toBe(true);
    expect(() => readExternalKey(registry, address)).toThrow();
  });

  test('a copied descriptor cannot locate an exchange key in a different registry', async () => {
    await publish();
    const second = path.join(directory, 'other-editor', 'external-mcp');
    fs.mkdirSync(second, { recursive: true, mode: 0o700 });
    fs.copyFileSync(file(), path.join(second, path.basename(file())));
    expect(listExternalConnections(second)).toEqual([address]);
    expect(() => readExternalKey(second, address)).toThrow();
  });

  test('redirected registries, hard-linked records and non-local paths are refused', async () => {
    const outside = path.join(directory, 'outside');
    fs.mkdirSync(outside, { mode: 0o700 });
    fs.symlinkSync(outside, registry, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => listExternalConnections(registry)).toThrow(expect.objectContaining({ code: 'ipc_permissions' }));
    await expect(publish()).rejects.toMatchObject({ code: 'ipc_permissions' });
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(registry);
    await publish();
    fs.linkSync(file(), path.join(outside, 'copy.json'));
    fs.linkSync(keyFile(), path.join(outside, 'copy.key'));
    expect(listExternalConnections(registry)).toEqual([]);
    expect(() => readExternalKey(registry, address)).toThrow(expect.objectContaining({ code: 'ipc_permissions' }));
    expect(() => listExternalConnections('relative')).toThrow(expect.objectContaining({ code: 'ipc_permissions' }));
    expect(() => listExternalConnections('//invalid.invalid/test')).toThrow(expect.objectContaining({ code: 'ipc_permissions' }));
  });

  test('a missing or malformed private key is not replaced from a descriptor', async () => {
    await publish();
    fs.writeFileSync(keyFile(), 'a'.repeat(1025));
    expect(() => readExternalKey(registry, address)).toThrow();
    fs.writeFileSync(keyFile(), 'malformed');
    expect(() => readExternalKey(registry, address)).toThrow();
    fs.unlinkSync(keyFile());
    expect(() => readExternalKey(registry, address)).toThrow();
    expect(listExternalConnections(registry)).toEqual([address]);
  });
});
