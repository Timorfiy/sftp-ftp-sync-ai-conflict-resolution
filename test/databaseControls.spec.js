const { randomUUID } = require('node:crypto');
const path = require('node:path');
jest.mock('vscode', () => ({
  window: {
    showQuickPick: jest.fn(), showInputBox: jest.fn(),
    showWarningMessage: jest.fn(), showInformationMessage: jest.fn(),
  },
  workspace: { isTrusted: true, getConfiguration: () => ({ get: () => true }) },
  env: { clipboard: { writeText: jest.fn() } },
}));
const { window, workspace, env } = require('vscode');
const { DatabaseControls } = require('../src/mysql/controls');
const { databaseSecret } = require('../src/mysql/settings');
const { defaultPolicy, policySchema } = require('../src/access/state');
const { inScope } = require('../src/access/scope');
const { Dismissed } = require('../src/access/choices');

const ca = path.resolve('synthetic CA', 'private.pem');
const error = code => expect.objectContaining({ code });
const fresh = () => ({
  databaseId: randomUUID(), alias: 'Catalog', host: 'mysql.invalid', port: 3306,
  username: 'operator', schema: 'inventory', tls: true, caPath: ca, policy: 'disabled',
});
const forward = () => ({
  id: randomUUID(), name: 'Local catalog', host: 'db.invalid', port: 3306, localPort: 0, bind: '127.0.0.1',
});
let controls, p, database, tunnels, active, passwords, fields, picks, approvals, messages;

beforeEach(() => {
  jest.resetAllMocks();
  workspace.isTrusted = true;
  passwords = new Map();
  fields = []; picks = []; approvals = []; messages = [];
  active = [];
  const secretStorage = {
    get: jest.fn(async key => passwords.get(key)),
    store: jest.fn(async (key, value) => { passwords.set(key, value); }),
    delete: jest.fn(async key => { passwords.delete(key); }),
  };
  p = {
    label: 'Synthetic · PROD', generation: 1, targetId: randomUUID(), sessionId: randomUUID(),
    profile: 'PROD', active: true, switching: false, sshConnected: true, saved: { blocked: false },
    sshOptions: { host: 'ssh.invalid', username: 'developer', port: 2222 },
    folder: { bucket: randomUUID(), state: { emergency: false } },
    policy: { ...defaultPolicy(true), environment: 'PROD' },
    secretStorage, track: promise => promise,
    changePolicy: jest.fn(async value => {
      expect(policySchema.safeParse(value).success).toBe(true);
      p.policy = value;
    }),
    explicit: jest.fn(async () => {
      if (p.policy.revoked || p.saved.blocked) p.sessionId = randomUUID();
      p.policy.revoked = false;
      p.saved.blocked = false;
      p.sshConnected = true;
    }),
  };
  database = { test: jest.fn(async () => {}) };
  tunnels = {
    list: () => active.map(item => ({ ...item })),
    start: jest.fn(async (_p, item) => {
      const port = item.localPort || 49371;
      const bind = item.bind;
      const live = { id: item.id, name: item.name, bind, localPort: port, clients: 1,
        address: (bind === '::1' ? '[::1]' : bind) + ':' + port };
      active.push(live);
      return { ...live };
    }),
    stop: jest.fn(async (_p, id) => { active = active.filter(item => item.id !== id); }),
  };
  controls = new DatabaseControls(tunnels, database);
  window.showQuickPick.mockImplementation(async rows => {
    const next = picks.shift();
    if (typeof next === 'function') return next(rows);
    if (next === undefined) return;
    const selected = rows.find(row => row.label === next);
    if (!selected) throw Error('A documented picker choice was not available');
    return selected;
  });
  window.showInputBox.mockImplementation(async options => {
    const next = fields.shift();
    if (typeof next === 'function') return next(options);
    if (next === null) return options.value;
    if (next !== undefined && options.validateInput?.(next)) throw Error('Unexpected invalid fixture');
    return next;
  });
  window.showWarningMessage.mockImplementation(async (title, options, ...actions) => {
    messages.push({ title, options, actions });
    const answer = approvals.shift();
    if (typeof answer === 'function') return answer();
    if (answer !== undefined && !actions.includes(answer)) throw Error('A confirmation action changed');
    return answer;
  });
  window.showInformationMessage.mockResolvedValue(undefined);
  env.clipboard.writeText.mockResolvedValue(undefined);
});

function addDatabase(policy = 'Disabled', password = randomUUID()) {
  picks.push('New Database Connection', policy);
  fields.push('Catalog', 'mysql.invalid', '3306', 'inventory', 'operator', ca, password);
  approvals.push('Save Database');
  return password;
}

function savedDatabase() {
  const db = fresh();
  p.policy.databases.push(db);
  passwords.set(databaseSecret(p, db), randomUUID());
  return db;
}

function addTunnel(action, bind = '127.0.0.1') {
  picks.push('New Tunnel', bind);
  fields.push('Local catalog', 'db.invalid', '3306', '0');
  approvals.push(action);
}

describe('T16, T31, T33: private MySQL decisions', () => {
  test.each([
    ['Disabled', 'disabled'], ['Read Only', 'readOnly'], ['Ask Every Time', 'askEveryTime'], ['Full Access', 'fullAccess'],
  ])('adding a %s database requires explicit saving, never a network probe', async (choice, policy) => {
    const original = p.policy;
    p.policy.sshCommands = 'fullAccess';
    const password = addDatabase(choice);
    await controls.manage(p);
    expect(p.policy).not.toBe(original);
    expect(original.databases).toHaveLength(0);
    const [db] = p.policy.databases;
    expect(db).toMatchObject({ alias: 'Catalog', host: 'mysql.invalid', port: 3306, schema: 'inventory', username: 'operator', tls: true, caPath: ca, policy });
    expect(passwords.get(databaseSecret(p, db)) === password).toBe(true);
    expect(passwords.get(databaseSecret({ ...p, targetId: randomUUID() }, db))).toBeUndefined();
    const prompt = window.showInputBox.mock.calls.at(-1)[0];
    expect(prompt).toMatchObject({ password: true, prompt: 'Database password', ignoreFocusOut: true });
    expect(prompt).not.toHaveProperty('value');
    expect(JSON.stringify([p.policy, messages, window.showInputBox.mock.calls]).includes(password)).toBe(false);
    const detail = messages[0].options.detail;
    expect(detail).toContain('operator@mysql.invalid:3306');
    expect(detail).toContain('developer@ssh.invalid:2222');
    expect(detail).toContain('SSH Commands has separate Full Access');
    if (policy === 'fullAccess') {
      expect(detail).toMatch(/irreversible/);
      expect(detail).toMatch(/default schema does not limit/);
    }
    if (policy === 'askEveryTime') expect(detail).toContain('hold locks');
    if (policy === 'readOnly') expect(detail).toContain('restricted account');
    expect(p.explicit).not.toHaveBeenCalled();
    expect(database.test).not.toHaveBeenCalled();
    expect(tunnels.start).not.toHaveBeenCalled();
  });

  test('loopback can explicitly trust the final local hop, and the default policy remains Disabled', async () => {
    picks.push('New Database Connection', 'SSH to Loopback', rows => rows[0]);
    fields.push('Local', '::1', '3306', 'test', 'reader', randomUUID());
    approvals.push('Save Database');
    await controls.manage(p);
    expect(p.policy.databases[0]).toMatchObject({ host: '::1', tls: false, policy: 'disabled' });
    expect(messages[0].options.detail).toContain('does not use TLS');
  });

  test('rejects numeric remote TLS and relative CA paths without reading files', async () => {
    picks.push('New Database Connection');
    fields.push('Main', options => {
      for (const host of ['192.0.2.1', '2001:db8::1', '/mysql.sock', 'mysql://host', 'user@example.invalid']) {
        expect(options.validateInput(host)).toBeTruthy();
      }
      return 'db.invalid';
    }, '3306', 'test', 'reader', options => {
      for (const value of ['relative.pem', '~/.cert', '$' + '{workspaceFolder}/test', path.resolve('x', '$' + '{workspaceFolder}', 'ca.pem')]) {
        expect(options.validateInput(value)).toBeTruthy();
      }
      expect(options.validateInput(ca)).toBeUndefined();
      expect(options.validateInput('')).toBeUndefined();
      return undefined;
    });
    await expect(controls.manage(p)).rejects.toBeInstanceOf(Dismissed);
    expect(p.changePolicy).not.toHaveBeenCalled();
    picks.push('New Database Connection', 'Verify TLS');
    fields.push('Main', '127.0.0.1', '3306', 'test', 'user');
    await expect(controls.manage(p)).rejects.toMatchObject(error('db_tls_name_required'));
    expect(p.secretStorage.store).not.toHaveBeenCalled();
  });

  test('cancellation and a stale choice do not store credentials', async () => {
    addDatabase();
    approvals.length = 0;
    await expect(controls.manage(p)).rejects.toBeInstanceOf(Dismissed);
    addDatabase();
    approvals[0] = () => { p.generation++; return 'Save Database'; };
    await expect(controls.manage(p)).rejects.toMatchObject(error('session_revoked'));
    expect(p.secretStorage.store).not.toHaveBeenCalled();
    expect(p.changePolicy).not.toHaveBeenCalled();
    expect(p.explicit).not.toHaveBeenCalled();
  });

  test('a policy-only change preserves the existing ID and secret, and deletion removes only this account', async () => {
    const first = savedDatabase();
    const second = { ...fresh(), alias: 'Analytics' };
    p.policy.databases.push(second);
    passwords.set(databaseSecret(p, second), randomUUID());
    const key = databaseSecret(p, first);
    picks.push(first.alias, 'AI Access Policy', 'Read Only');
    approvals.push('Apply Policy');
    await controls.manage(p);
    expect(p.policy.databases[0]).toEqual({ ...first, policy: 'readOnly' });
    expect(p.secretStorage.store).not.toHaveBeenCalled();
    expect(passwords.has(key)).toBe(true);
    picks.push(first.alias, 'Delete Connection');
    approvals.push('Delete Connection');
    await controls.manage(p);
    expect(p.policy.databases).toEqual([second]);
    expect(passwords.has(key)).toBe(false);
    expect(passwords.has(databaseSecret(p, second))).toBe(true);
  });

  test.each(['Change Password', 'Edit Connection'])('%s stores a new credential and rotates the database ID after confirmation', async action => {
    const first = savedDatabase();
    const password = randomUUID();
    picks.push(first.alias, action, 'Disabled');
    if (action === 'Edit Connection') fields.push(null, 'other.invalid', null, null, null, '');
    fields.push(password);
    approvals.push('Save Database');
    await controls.manage(p);
    const [updated] = p.policy.databases;
    expect(updated.databaseId).not.toBe(first.databaseId);
    expect(passwords.has(databaseSecret(p, first))).toBe(false);
    expect(passwords.get(databaseSecret(p, updated)) === password).toBe(true);
    expect(p.secretStorage.store.mock.invocationCallOrder[0]).toBeLessThan(p.changePolicy.mock.invocationCallOrder[0]);
    expect(p.secretStorage.delete.mock.invocationCallOrder[0]).toBeGreaterThan(p.changePolicy.mock.invocationCallOrder[0]);
  });

  test.each(['store', 'policy', 'switched'])('preserves the previous password if updating fails at %s', async fault => {
    const db = savedDatabase();
    const previous = [...passwords.entries()];
    const marker = randomUUID();
    picks.push(db.alias, 'Change Password', 'Disabled');
    fields.push(marker);
    approvals.push('Save Database');
    if (fault === 'store') p.secretStorage.store.mockRejectedValueOnce(Error(marker));
    if (fault === 'policy') p.changePolicy.mockRejectedValueOnce(Error('saved state unavailable'));
    if (fault === 'switched') p.secretStorage.store.mockImplementationOnce(async (key, value) => {
      passwords.set(key, value);
      p.sessionId = randomUUID();
    });
    const caught = await controls.manage(p).then(() => null, e => e);
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message.includes(marker)).toBe(false);
    expect([...passwords.entries()]).toEqual(previous);
    expect(p.policy.databases).toEqual([db]);
  });

  test('a profile switch after committing a new password cannot delete the committed credential', async () => {
    const db = savedDatabase();
    const original = { folder: p.folder, targetId: p.targetId };
    const password = randomUUID();
    let committed;
    picks.push(db.alias, 'Change Password', 'Disabled');
    fields.push(password);
    approvals.push('Save Database');
    p.changePolicy.mockImplementationOnce(async next => {
      committed = next.databases[0];
      p.targetId = randomUUID();
      p.policy = defaultPolicy(true);
      p.generation++;
    });
    await expect(controls.manage(p)).rejects.toMatchObject(error('session_revoked'));
    expect(passwords.get(databaseSecret(original, committed)) === password).toBe(true);
    expect(passwords.has(databaseSecret(original, db))).toBe(true);
    expect(passwords.has(databaseSecret(p, committed))).toBe(false);
  });

  test('a human test with AI disabled needs a confirmed login and never opens a listening port', async () => {
    const db = savedDatabase();
    p.sshConnected = false;
    picks.push(db.alias, 'Test Connection');
    approvals.push('Test Database', 'Connect SSH');
    await controls.manage(p);
    expect(p.explicit).toHaveBeenCalledWith('ssh');
    expect(database.test).toHaveBeenCalledWith(p, db);
    expect(tunnels.start).not.toHaveBeenCalled();
    expect(p.policy.databases[0].policy).toBe('disabled');
    expect(window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('test passed'));
  });

  test('a revoked On Connect grant is not silently reinstated by a database test', async () => {
    const db = savedDatabase();
    p.sshConnected = false;
    p.policy.aiAccess = 'onConnect'; p.policy.revoked = true;
    picks.push(db.alias, 'Test Connection');
    approvals.push('Test Database');
    await expect(controls.manage(p)).rejects.toBeInstanceOf(Dismissed);
    expect(messages.at(-1).options.detail).toContain('restores previously stopped On Connect');
    expect(p.explicit).not.toHaveBeenCalled();
    expect(database.test).not.toHaveBeenCalled();
    expect(p.policy.revoked).toBe(true);
    p.sshConnected = true;
    picks.push(db.alias, 'Test Connection'); approvals.push('Test Database');
    await controls.manage(p);
    expect(database.test).toHaveBeenCalledTimes(1);
    expect(p.policy.revoked).toBe(true);
  });

  test('a test error only returns a stable owner instruction, never driver output or a fallback path', async () => {
    const db = savedDatabase();
    const marker = randomUUID();
    database.test.mockRejectedValueOnce(Object.assign(Error(marker), { code: 'read_only_unverified' }));
    approvals.push('Test Database'); picks.push(db.alias, 'Test Connection');
    const result = await controls.manage(p).catch(e => e);
    expect(result.code).toBe('read_only_unverified');
    expect(result.message).toContain('restricted');
    expect(result.message.includes(marker)).toBe(false);
    expect(tunnels.start).not.toHaveBeenCalled();
    expect(p.changePolicy).not.toHaveBeenCalled();
  });
});

describe('T30/T47: personal tunnel controls', () => {
  test('starting once reports the actual port without saving a description or copying anything automatically', async () => {
    addTunnel('Start Once');
    await controls.start(p);
    expect(p.changePolicy).not.toHaveBeenCalled();
    expect(tunnels.start.mock.calls[0][1]).toMatchObject({ localPort: 0, bind: '127.0.0.1', host: 'db.invalid', port: 3306 });
    expect(window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('Listening on 127.0.0.1:49371'), 'Copy Address');
    expect(messages[0].options.detail).toContain('Other processes');
    expect(messages[0].options.detail).toContain('verify the server certificate');
    expect(env.clipboard.writeText).not.toHaveBeenCalled();
    approvals.push('Stop Tunnel');
    await controls.stop(p);
    expect(active).toHaveLength(0);
    expect(database.test).not.toHaveBeenCalled();
  });

  test('explicit IPv6 copy includes only the address and ignores stale copy requests', async () => {
    window.showInformationMessage.mockResolvedValueOnce('Copy Address');
    addTunnel('Save and Start', '::1');
    await controls.start(p);
    expect(env.clipboard.writeText).toHaveBeenCalledWith('[::1]:49371');
    expect(p.policy.tunnels).toHaveLength(1);
    expect(p.policy.tunnels[0]).toMatchObject({ bind: '::1', localPort: 0 });
    let deferred;
    window.showInformationMessage.mockImplementationOnce(() => new Promise(resolve => { deferred = resolve; }));
    const saved = p.policy.tunnels[0];
    approvals.push('Stop Tunnel');
    await controls.stop(p);
    picks.push(saved.name, 'Start Tunnel');
    approvals.push('Start Tunnel');
    await controls.start(p);
    active.length = 0;
    deferred('Copy Address');
    await new Promise(done => setImmediate(done));
    expect(env.clipboard.writeText).toHaveBeenCalledTimes(1);
  });

  test('save, edit and delete descriptions offline without authenticating or binding a port', async () => {
    p.sshConnected = false;
    addTunnel('Save Description');
    await controls.start(p);
    const first = p.policy.tunnels[0];
    picks.push(first.name, 'Edit Description', '::1');
    fields.push(null, null, '4406', '4410');
    approvals.push('Save Description');
    await controls.start(p);
    expect(p.policy.tunnels[0]).toEqual({ ...first, bind: '::1', localPort: 4410, port: 4406 });
    picks.push(first.name, 'Delete Description');
    approvals.push('Delete Description');
    await controls.start(p);
    expect(p.policy.tunnels).toEqual([]);
    expect(p.explicit).not.toHaveBeenCalled();
    expect(tunnels.start).not.toHaveBeenCalled();
  });

  test('cancelling SSH sign-in leaves the old description and listener untouched', async () => {
    p.sshConnected = false;
    addTunnel('Save and Start');
    await expect(controls.start(p)).rejects.toBeInstanceOf(Dismissed);
    expect(p.explicit).not.toHaveBeenCalled();
    expect(tunnels.start).not.toHaveBeenCalled();
    expect(p.policy.tunnels).toHaveLength(0);
  });

  test('explicitly resuming On Connect is permitted only after the warning', async () => {
    p.sshConnected = false; p.policy.aiAccess = 'onConnect'; p.policy.revoked = true;
    addTunnel('Start Once');
    approvals.push('Connect SSH');
    await controls.start(p);
    expect(messages.at(-1).options.detail).toContain('On Connect');
    expect(p.explicit).toHaveBeenCalledWith('ssh');
    expect(active).toHaveLength(1);
  });

  test('a saved description cannot be edited or deleted while starting or running', async () => {
    const saved = forward();
    p.policy.tunnels.push(saved);
    picks.push(saved.name, 'Edit Description', '127.0.0.1');
    fields.push(null, null, null, null);
    approvals.push(() => {
      active.push({ ...saved, address: '127.0.0.1:5050' });
      return 'Save Description';
    });
    await expect(controls.start(p)).rejects.toMatchObject(error('tunnel_running'));
    expect(p.changePolicy).not.toHaveBeenCalled();
    picks.push(saved.name, rows => {
      expect(rows.map(row => row.label)).toEqual(['Copy Address', 'Stop Tunnel']);
      return undefined;
    });
    await expect(controls.start(p)).rejects.toBeInstanceOf(Dismissed);
    expect(tunnels.stop).not.toHaveBeenCalled();
  });

  test('a changed destination invalidates a delayed stop decision', async () => {
    const target = { ...forward(), address: '127.0.0.1:5080', clients: 2 };
    active.push(target);
    approvals.push(() => { p.targetId = randomUUID(); return 'Stop Tunnel'; });
    await expect(controls.stop(p)).rejects.toMatchObject(error('session_revoked'));
    expect(tunnels.stop).not.toHaveBeenCalled();
  });

  test('a failed start never substitutes a different local port', async () => {
    const saved = { ...forward(), localPort: 3307 };
    p.policy.tunnels.push(saved);
    tunnels.start.mockRejectedValueOnce(Object.assign(Error('Occupied'), { code: 'port_in_use' }));
    picks.push(saved.name, 'Start Tunnel');
    approvals.push('Start Tunnel');
    await expect(controls.start(p)).rejects.toMatchObject(error('port_in_use'));
    expect(tunnels.start).toHaveBeenCalledTimes(1);
    expect(tunnels.start.mock.calls[0][1].localPort).toBe(3307);
  });

  test.each(['manage', 'start', 'stop'])('%s refuses AI scope, lost trust and stale profiles before any UI', async method => {
    await expect(inScope({ ai: true }, () => controls[method](p))).rejects.toMatchObject(error('user_required'));
    workspace.isTrusted = false;
    await expect(controls[method](p)).rejects.toMatchObject(error('workspace_untrusted'));
    workspace.isTrusted = true; p.active = false;
    await expect(controls[method](p)).rejects.toMatchObject(error('session_revoked'));
    expect(window.showQuickPick).not.toHaveBeenCalled();
    expect(p.explicit).not.toHaveBeenCalled();
    expect(env.clipboard.writeText).not.toHaveBeenCalled();
  });
});
