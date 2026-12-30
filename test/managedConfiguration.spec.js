const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');
jest.mock('vscode', () => ({ Uri: { file: fsPath => ({ fsPath }) } }));
jest.mock('../src/host', () => ({ getUserSetting: jest.fn() }));
jest.mock('../src/helper', () => ({ reportError: jest.fn() }));
const { getUserSetting } = require('../src/host');
const {
  getCompleteConfig, getConfigurationSchema, getHostInfo, mergeProfile, resolveSsh, validateConfiguration,
} = require('../src/access/configuration');
const { ftpsOptions } = require('../src/access/transportOptions');
const {
  createNewConfigTemplate, getConfigPath, loadConfigEntries, parseConfigDocument,
} = require('../src/modules/config');
const definitions = require('../schema/definitions.json');

const root = path.join(__dirname, '..');
const site = { name: 'Example', host: 'dev.invalid', username: 'developer', remotePath: '/files' };
const ftp = { ...site, protocol: 'ftp', secure: true };
const editor = new Ajv({ strict: false, allowUnionTypes: true });
const uri = 'https://settings.invalid/';
for (const name of ['definitions', 'ftp.schema', 'sftp.schema', 'simple-config.schema', 'config.schema']) {
  editor.addSchema({ $id: uri + name + '.json', ...require('../schema/' + name + '.json') });
}
const checkSchema = editor.getSchema(uri + 'config.schema.json');

describe('T58: static schema, editor and MCP preflight agree', () => {
  test('duplicate Local names in the same resolved context are rejected before activation',()=>{
    const same={...site,context:'.',host:'other.invalid'};
    expect(validateConfiguration([site,same])).toMatchObject({valid:false,errors:[{path:'[1].name'}]});
    expect(validateConfiguration([site,{...same,name:'Other'}]).valid).toBe(true);
    expect(validateConfiguration([site,{...same,context:'child'}]).valid).toBe(true);
  });
  const valid = [
    createNewConfigTemplate(),
    [createNewConfigTemplate(), ftp],
    { remote: 'staging' },
    { host: 'alias', sshConfigPath: './ssh.config' },
    { ...site, ssh: { workingDirectory: '/home/example/files' } },
    { ...site, ssh: { connectTimeout: 0, keepalive: 0, privateKeyPath: null, agent: null } },
    { ...ftp, ssh: { host: 'console.invalid', username: 'shell', workingDirectory: '/home/site' } },
    { ...site, watcher: { files: null, autoUpload: true, autoRename: true } },
    { ...site, profiles: { DEV: {}, PROD: { host: 'prod.invalid' } }, defaultProfile: 'DEV' },
    { ...site, hop: [{ host: 'second.invalid', username: 'two' }, { host: 'last.invalid', username: 'three' }] },
    { ...site, algorithms: { kex: { remove: ['example'] }, cipher: ['example'] } },
    { ...ftp, secureOptions: { ca: ['test CA'], rejectUnauthorized: true, minVersion: 'TLSv1.2' } },
  ];
  test.each(valid.map((item, index) => [index, item]))('accepts fixture %d', (_index, input) => {
    expect(checkSchema(input)).toBe(true);
    expect(validateConfiguration(input)).toMatchObject({ valid: true, errors: [] });
    expect(parseConfigDocument('fixture', JSON.stringify(input)).configs.length).toBe(Array.isArray(input) ? input.length : 1);
  });

  const invalid = [
    null, [], [null, site], [[site]], true, { ...site, host: ' ' }, { ...site, port: 0 },
    { ...site, username: '' }, { ...site, concurrency: 0 }, { ...site, connectTimeout: -1 },
    { ...site, keepalive: null }, { ...site, connectTimeout: false }, { ...site, watcher: { files: true } },
    { ...site, ssh: { workingDirectory: './relative' } }, { ...site, ssh: { port: 70000 } },
    { ...site, ssh: { hop: null } }, { ...site, ssh: { agent: false } },
    { ...site, ssh: { networkInterface: '' } }, { ...site, ssh: { username: 'user', password: 'no' } },
    { ...ftp, ssh: { workingDirectory: '/srv' } }, { ...ftp, ssh: { host: 'shell.invalid' } },
    { ...site, ssh: { hostVerifier: 'none' } }, { ...site, hostHash: 'untrusted' }, { ...site, sock: {} },
    { ...site, hop: [{ host: 'other.invalid', username: 'test', authHandler: [] }] },
    { ...site, algorithms: { cipher: ['one'], socket: 'x' } }, { ...site, privateKey: 'secret' },
    { ...ftp, secureOptions: { port: 1234 } }, { ...ftp, secureOptions: { rejectUnauthorized: false } },
    { ...ftp, secureOptions: { checkServerIdentity: true } }, { ...site, profiles: { DEV: 'other' } },
    { ...site, profiles: { DEV: { networkInterfase: 'other' } } },
    { ...site, profiles: { A: { watcher: { autoUplod: true } } } },
    { ...site, sshCommands: 'fullAccess' }, { ...site, fileMode: 'remote', connectionMode: 'automatic' },
    JSON.parse('{"host":"ok","username":"u","__proto__":{"privileged":true}}'),
    JSON.parse('{"host":"ok","username":"u","profiles":{"__proto__":{"port":22}}}'),
  ];
  test.each(invalid.map((item, index) => [index, item]))('rejects fixture %d', (_index, input) => {
    expect(checkSchema(input)).toBe(false);
    const result = validateConfiguration(input);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatchObject({ path: expect.any(String), message: expect.any(String), fix: expect.any(String) });
    expect(() => parseConfigDocument('fixture', JSON.stringify(input))).toThrow();
  });

  test('validates every supplied example in the shipped connection reference', () => {
    const text = fs.readFileSync(path.join(root, 'docs/connection-settings.md'), 'utf8');
    const examples = Array.from(text.matchAll(/\x60{3}json\s+([\s\S]*?)\x60{3}/g));
    expect(examples).toHaveLength(2);
    for (const [, source] of examples) {
      expect(checkSchema(JSON.parse(source))).toBe(true);
      expect(validateConfiguration(JSON.parse(source)).valid).toBe(true);
    }
    for (const key of Object.keys(definitions.$defs.ssh.properties)) expect(text).toContain('ssh.' + key);
  });

  test('preserves actual template values, omission defaults and field names with no hidden authority', () => {
    const schema = getConfigurationSchema();
    const raw = parseConfigDocument('fixture', JSON.stringify(site)).configs[0];
    expect(new Set(Object.keys(schema.properties))).toEqual(new Set(definitions.connection.propertyNames.enum));
    expect(schema.generated).toEqual(createNewConfigTemplate());
    for (const key of ['protocol', 'backup', 'uploadOnSave', 'conflictCheck', 'remoteExplorer', 'ignore', 'concurrency']) {
      expect(raw[key]).toEqual(schema.omission[key]);
    }
    expect(getConfigurationSchema('watcher', 'sftp').properties.files).toEqual(definitions.rootOption.properties.watcher.properties.files);
    expect(getConfigurationSchema('ssh', 'ftp').properties).toEqual(definitions.$defs.ssh.properties);
    expect(getConfigurationSchema(undefined, 'ftp').omission).toMatchObject({ port: 21, keepalive: 0, concurrency: 1 });
    expect(getConfigurationSchema(undefined, 'sftp').omission).toMatchObject({ port: 22, keepalive: 30000 });
    expect(() => getConfigurationSchema('constructor')).toThrow();
    expect(() => getConfigurationSchema(undefined, 'other')).toThrow();
  });

  test('T58 T60 each section returns only the shared definitions needed by that section', () => {
    const full = getConfigurationSchema();
    expect(full.$defs).toEqual(definitions.$defs);
    for (const protocol of ['ftp','sftp']) {
      const schema = getConfigurationSchema(undefined,protocol);
      for (const key of Object.keys(schema.properties)) {
        const part = getConfigurationSchema(key,protocol);
        const used = new Set();
        const visit = value => {
          for (const ref of JSON.stringify(value).matchAll(/"#\/\$defs\/([^"]+)"/g)) {
            const name = ref[1];
            expect(part.$defs).toHaveProperty(name);
            expect(part.$defs[name]).toEqual(definitions.$defs[name]);
            if (!used.has(name)) {
              used.add(name);
              visit(part.$defs[name]);
            }
          }
        };
        visit(part.properties);
        expect(Object.keys(part.$defs).sort()).toEqual([...used].sort());
        expect(part.omission).toEqual(schema.omission);
        expect(part.generated).toEqual(schema.generated);
      }
    }
    const watcher = getConfigurationSchema('watcher','sftp');
    expect(watcher.$defs).toEqual({});
    expect(watcher.properties.files.description).toMatch(/autoUpload.*autoDelete/);
    expect(getConfigurationSchema('ssh','sftp').$defs).toHaveProperty('sshHop');
    expect(getConfigurationSchema('hop','sftp').$defs).toHaveProperty('algorithmList');
  });

  test('reports ineffective combinations separately from invalid values', () => {
    const input = {
      ...site, openSsh: true, watcher: { files: false, autoUpload: true, autoDelete: true, autoRename: true },
      backup: { enabled: true, versions: 0, onDelete: true },
    };
    const result = validateConfiguration(input);
    expect(result.valid).toBe(true);
    expect(result.warnings.map(x => x.path).sort()).toEqual(['backup.onDelete', 'openSsh', 'watcher.autoDelete', 'watcher.autoUpload']);
    expect(validateConfiguration({ ...ftp, openSsh: true, useTempFile: true }).warnings[0].path).toBe('openSsh');
    expect(validateConfiguration({ ...site, openSsh: true, useTempFile: true }).warnings).toEqual([]);
  });

  test('examines every effective profile and reports the owning service without echoing private fields', () => {
    const data = [
      { ...site, profiles: { DEV: {}, PROD: {} } },
      { ...ftp, name: 'Second', password: 'synthetic-private-value', profiles: { DEV: { ssh: { username: 'login' } } }, defaultProfile: 'PROD' },
    ];
    const result = validateConfiguration(data, 'PROD');
    expect(result.errors.map(x => x.path)).toEqual(expect.arrayContaining(['[1].defaultProfile', '[1].profile', '[1].profiles.DEV.ssh.host']));
    expect(JSON.stringify(result)).toContain('Second');
    expect(JSON.stringify(result)).toContain('DEV');
    expect(JSON.stringify(result)).not.toContain('synthetic-private-value');
    expect(validateConfiguration({ ...site, sshCommands: 'fullAccess' }).errors[0].fix).toContain('Project Access');
  });

  test('validation is pure even when the input contains references, hooks and arbitrary local paths', () => {
    const read = jest.spyOn(fs, 'readFileSync');
    const write = jest.spyOn(fs, 'writeFileSync');
    const setting = getUserSetting.mockClear();
    const data = Object.freeze({ ...site, remote: 'one', sshConfigPath: 'no-access', ignoreFile: 'forbidden', agent: '$NOT_SET', hooks: { preUpload: 'not executed' } });
    try {
      const result = validateConfiguration(data);
      expect(result.valid).toBe(true);
      expect(result.unchecked).toEqual(expect.arrayContaining([expect.stringContaining('remotefs.remote'), 'Local ignore file']));
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(setting).not.toHaveBeenCalled();
    } finally { read.mockRestore(); write.mockRestore(); }
  });
});

test('T13 common FTP keepalive survives parsing and only an explicit zero suppresses it',()=>{
  for (const [extra, expected] of [[{},120],[{ftpKeepAliveInterval:0},0],[{ftpKeepAliveInterval:75},75]]) {
    const input={...site,protocol:'ftp',keepalive:120,...extra};
    const parsed=parseConfigDocument('fixture',JSON.stringify(input)).configs[0];
    const actual=getHostInfo(getCompleteConfig(parsed,process.cwd()));
    expect(actual.ftpKeepAliveInterval??actual.keepalive).toBe(expected);
  }
});

describe('T03/T05/T43: effective settings and endpoint-bound credentials', () => {
  let home, workspace, configPath;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-config-'));
    jest.spyOn(os, 'homedir').mockReturnValue(home);
    workspace = path.join(home, 'site');
    configPath = getConfigPath(workspace);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    getUserSetting.mockReset().mockReturnValue({ get: () => undefined });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('appends ignores, replaces old objects and merges only individual SSH fields', () => {
    const base = {
      ...site, ignore: ['one'], watcher: { files: '**/*', autoUpload: true }, backup: { enabled: true, versions: 3, location: 'local' },
      ssh: { host: 'shell.invalid', username: 'operator', workingDirectory: '/old', privateKeyPath: 'local-key', hop: [{ host: 'end.invalid', username: 'user' }] },
    };
    const snapshot = JSON.stringify(base);
    const merged = mergeProfile(base, { ignore: ['two'], watcher: { autoDelete: false }, backup: { versions: 2 }, ssh: { workingDirectory: '/next' } });
    expect(merged.ignore).toEqual(['one', 'two']);
    expect(merged.watcher).toEqual({ autoDelete: false });
    expect(merged.backup).toEqual({ versions: 2 });
    expect(merged.ssh).toEqual({ ...base.ssh, workingDirectory: '/next' });
    expect(resolveSsh(getCompleteConfig(merged, workspace))).toMatchObject({
      host: 'shell.invalid', username: 'operator', port: 22, workingDirectory: '/next',
      privateKeyPath: path.join(workspace, 'local-key'),
    });
    expect(JSON.stringify(base)).toEqual(snapshot);
  });

  test('resolves a remote reference before defaults and never mutates the selected editor setting', async () => {
    const reference = { scheme: 'ftp', host: 'remote.invalid', username: 'web', port: '2121',
      remotePath: '/right', rootPath: '/wrong', uploadOnSave: true, keepalive: 991,
      connectTimeout: 500, secure: true, networkInterface: 'network', backup: { enabled: true, versions: 3 } };
    getUserSetting.mockReturnValue({ get: key => key === 'target' ? Object.freeze(reference) : undefined });
    const data = { remote: 'target', uploadOnSave: false, networkInterface: null, connectTimeout: 0, keepalive: 0 };
    fs.writeFileSync(configPath, JSON.stringify(data));
    const loaded = await loadConfigEntries(workspace);
    expect(loaded.errors).toEqual([]);
    const c = getCompleteConfig(loaded.configs[0], workspace);
    expect(c).toMatchObject({ protocol: 'ftp', port: 2121, host: 'remote.invalid', username: 'web', remotePath: '/right',
      uploadOnSave: false, networkInterface: null, connectTimeout: 0, keepalive: 0, secure: true,
      backup: { enabled: true, versions: 3 }, concurrency: 1 });
    expect(c).not.toHaveProperty('rootPath');
    expect(getUserSetting).toHaveBeenCalledWith('remotefs.remote', { fsPath: workspace });
    expect(resolveSsh(c)).toBeUndefined();
    expect(reference.port).toBe('2121');
    expect(() => getCompleteConfig({ remote: 'missing' }, workspace)).toThrow('remote');
  });

  test('validates and resolves alias settings, changed routes, seconds and explicit zero once per load', async () => {
    const alias = path.join(workspace, 'selected.conf');
    fs.writeFileSync(alias, 'Host alias\n  HostName actual.invalid\n  User user\n  Port 2222\n  IdentityFile ~/.ssh/test-key\n  ConnectTimeout 3\n  ServerAliveInterval 11\n');
    const json = { host: 'alias', sshConfigPath: 'selected.conf', ssh: { workingDirectory: '/srv' }, profiles: { DEV: { keepalive: 0, connectTimeout: 0, privateKeyPath: null } } };
    fs.writeFileSync(configPath, JSON.stringify(json));
    const result = await loadConfigEntries(workspace);
    expect(result.dependencies).toContain(alias);
    expect(result.errors).toEqual([]);
    const c = getCompleteConfig(result.configs[0], workspace);
    expect(c).toMatchObject({ host: 'actual.invalid', username: 'user', port: 2222, connectTimeout: 3000, keepalive: 11000, privateKeyPath: path.join(home, '.ssh/test-key') });
    expect(resolveSsh(c)).toMatchObject({ host: 'actual.invalid', username: 'user', port: 2222, connectTimeout: 3000, keepalive: 11000, workingDirectory: '/srv' });
    expect(c).not.toHaveProperty('connTimeout');
    const dev = getCompleteConfig(mergeProfile(result.configs[0], json.profiles.DEV), workspace);
    expect(dev).toMatchObject({ connectTimeout: 0, keepalive: 0, privateKeyPath: null });
    fs.writeFileSync(alias, 'Host alias\n  HostName changed.invalid\n  User user\n  ConnectTimeout 5\n  ServerAliveInterval 0\n');
    expect(getCompleteConfig(json, workspace)).toMatchObject({ host: 'changed.invalid', connectTimeout: 5000, keepalive: 0 });
    fs.writeFileSync(alias, 'Host alias\n  User user\n  ProxyCommand never-run\n');
    expect(() => getCompleteConfig(json, workspace)).toThrow('hop');
  });

  test.each([{ host: 'new.invalid' }, { username: 'another' }, { port: 2022 }, { networkInterface: 'new' },
    { protocol: 'ftp' }, { hop: [{ host: 'new-hop.invalid', username: 'hop' }] },
  ])('a profile changing the route strips inherited secrets %j', change => {
    const base = { ...site, password: 'secret', privateKeyPath: 'key', passphrase: 'phrase', agent: 'agent.sock', interactiveAuth: ['answer'],
      hop: [{ host: 'old.invalid', username: 'old', password: 'hop-secret' }] };
    const projected = mergeProfile(base, change);
    for (const key of ['password', 'passphrase', 'privateKeyPath', 'agent', 'interactiveAuth']) expect(projected).not.toHaveProperty(key);
    expect(projected.hop[0]).not.toHaveProperty('password');
  });

  test('a different SSH destination never inherits file passwords, key, interface or FTP port', () => {
    for (const file of [site, ftp]) {
      const raw = {
        ...file, port: 2222, password: 'secret', privateKeyPath: 'private', agent: 'socket', networkInterface: 'file-adapter',
        ssh: { host: 'separate.invalid', username: 'login', workingDirectory: '/bin' },
      };
      const ssh = resolveSsh(getCompleteConfig(raw, workspace));
      expect(ssh).toMatchObject({ host: 'separate.invalid', port: 22, username: 'login', connectTimeout: 15000, keepalive: 30000 });
      for (const key of ['password', 'agent', 'privateKeyPath', 'networkInterface', 'secure', 'secureOptions', 'remotePath']) expect(ssh).not.toHaveProperty(key);
    }
  });

  test('same SFTP route reuses credentials, overrides may clear them or keep zero', () => {
    const c = getCompleteConfig({ ...site, port: 2202, privateKeyPath: 'key', passphrase: 'protected', agent: 'agent', ssh: { workingDirectory: '/srv' } }, workspace);
    expect(resolveSsh(c)).toMatchObject({ port: 2202, privateKeyPath: path.join(workspace, 'key'), agent: 'agent', workingDirectory: '/srv' });
    const cleared = resolveSsh({ ...c, ssh: { privateKeyPath: null, agent: null, connectTimeout: 0, keepalive: 0 } });
    expect(cleared).toMatchObject({ privateKeyPath: null, agent: null, connectTimeout: 0, keepalive: 0 });
    expect(cleared).not.toHaveProperty('passphrase');
  });

  test('only supported fields reach SSH, hop and FTPS transports', () => {
    const bogus = { privateKey: 'forbidden', authHandler: 'forbidden', sock: 'forbidden', agentForward: true, x11: true, debug: true, hostVerifier: 'forbidden' };
    const output = getHostInfo({ ...site, ...bogus, hop: [{ ...site, ...bogus }], hooks: { preUpload: 'forbidden' }, secureOptions: { ca: 'forbidden' } });
    expect(JSON.stringify(output)).not.toContain('forbidden');
    for (const field of Object.keys(bogus)) {
      expect(output).not.toHaveProperty(field);
      expect(output.hop[0]).not.toHaveProperty(field);
    }
    expect(getHostInfo({ ...ftp, ...bogus, privateKeyPath: 'not-for-ftp' })).not.toHaveProperty('privateKeyPath');
    for (const raw of [{ rejectUnauthorized: false }, { servername: 'other.invalid' }, { host: 'other.invalid' },
      { socket: {} }, { localAddress: '127.0.0.2' }, { checkServerIdentity: () => undefined }, { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.2' },
    ]) expect(() => ftpsOptions(site.host, raw)).toThrow();
    expect(ftpsOptions(site.host, null)).toEqual({ rejectUnauthorized: true, servername: site.host });
    expect(ftpsOptions('127.0.0.1')).toEqual({ rejectUnauthorized: true });
  });

  test('T57: partial errors retain routing context, dependencies and independent entries', async () => {
    const list = [
      { ...site, context: 'valid', watcher: { autoUpload: true, files: false } },
      { ...site, context: 'valid/nested', profiles: { DEV: { port: 'wrong' } } },
      { ...ftp, context: 'sibling' },
      { ...site, context: 'unreadable', ignoreFile: 'missing.ignore' },
      { ...site, context: 'badalias', sshConfigPath: 'missing-ssh' },
    ];
    const text = JSON.stringify(list);
    fs.writeFileSync(configPath, text);
    const result = await loadConfigEntries(workspace);
    expect(result.configs.map(x => x.context)).toEqual(['valid', 'sibling']);
    expect(result.errors.map(x => [x.index, x.context])).toEqual([[1, 'valid/nested'], [3, 'unreadable'], [4, 'badalias']]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ index: 0, field: 'watcher.autoUpload' }));
    expect(result.dependencies).toEqual(expect.arrayContaining([
      path.join(home, '.ssh/config'), path.join(workspace, 'missing.ignore'), path.join(workspace, 'missing-ssh'),
    ]));
    expect(fs.readFileSync(configPath, 'utf8')).toBe(text);
  });

  test('diagnostics mark the owning field and refresh dependencies after an outside edit', async () => {
    const text = JSON.stringify([
      { ...site, watcher: { files: null, autoUpload: true } },
      { ...site, profiles: { production: { port: 0 } } },
    ], null, 2).replace(/\n/g, '\r\n');
    fs.writeFileSync(configPath, text);
    const { errors, warnings } = await loadConfigEntries(workspace);
    const field = issue => text.split('\r\n')[issue.line].slice(issue.column, issue.endColumn);
    expect(field(warnings[0])).toBe('"autoUpload"');
    expect(field(errors[0])).toBe('"port"');
    const ssh = path.join(home, '.ssh/config');
    fs.mkdirSync(path.dirname(ssh), { recursive: true });
    fs.writeFileSync(ssh, 'Host dev.invalid\n  HostName changed.invalid\n');
    const { configs } = await loadConfigEntries(workspace);
    expect(getCompleteConfig(configs[0], workspace).host).toBe('changed.invalid');
    fs.unlinkSync(ssh);
    expect(getCompleteConfig(configs[0], workspace).host).toBe(site.host);
  });

  test('duplicate keys never hide the effective destination, malformed syntax does not echo the input', async () => {
    fs.writeFileSync(configPath, '[{"host":"first","host":"second","username":"test"},' + JSON.stringify(site) + ']');
    const result = await loadConfigEntries(workspace);
    expect(result.configs).toHaveLength(1);
    expect(result.errors[0].message).toContain('Duplicate');
    fs.writeFileSync(configPath, '{"password":"synthetic-private-value" bad}');
    const invalid = await loadConfigEntries(workspace);
    expect(invalid.errors[0].index).toBe(-1);
    expect(JSON.stringify(invalid)).not.toContain('synthetic-private-value');
    fs.unlinkSync(configPath);
    expect(await loadConfigEntries(workspace)).toMatchObject({ configs: [], errors: [] });
  });
});
