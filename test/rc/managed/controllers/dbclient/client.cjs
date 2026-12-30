'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');
const base = __dirname;
const install = path.join(base, 'dbeaver');
const java = path.join(install, 'jre', 'bin', 'java.exe');
const driver = path.join(base, 'downloads', 'mysql.jar');
const read = file => fs.readFileSync(file, 'utf8');
const uri = file => pathToFileURL(file).href;
const check = (v, reason) => { if (!v) throw new Error(reason); };
const plugins = 'org.eclipse.equinox.simpleconfigurator';
const component = /^org\.jkiss\.(?:utils|bundle\.gis|dbeaver\.(?:model(?:\.(?:jdbc|lsm|nio|rcp|security|sql|sql\.jdbc))?|data\.gis|ext\.mysql|registry|slf4j|tasks\.native)),/;
const bundle = (name, version, dir) => [name, version, uri(path.join(base,'build',dir)) + '/', 4, false].join(',');

function prepare(online, port) {
    check(createHash('sha256').update(fs.readFileSync(driver)).digest('hex') ===
        'cef70caf532833c9ab8f41f74773ce22c08bf503fad215c9c2ee1e9db87e759e', 'Unexpected driver');
    const root = fs.mkdtempSync(path.join(base, 'home', 'run-'));
    const file = (...parts) => path.join(root, ...parts);
    const config = file('configuration');
    const workspace = file('workspace');
    const settings = file('workspace', '.metadata', '.plugins', 'org.eclipse.core.runtime', '.settings');
    const appdata = file('appdata');
    const local = file('local');
    const temp = file('tmp');
    const data = file('data');
    for (const dir of [appdata, local, temp, data, settings, file('configuration',plugins)]) {
        fs.mkdirSync(dir, {recursive:true});
    }
    const prefs = 'eclipse.preferences.version=1\nui.auto.update.check=false\nlogs.debug.enabled=false\nnotifications.enabled=false\n';
    for (const id of ['core','ui','headless','ui.app.standalone']) {
        fs.writeFileSync(path.join(settings,'org.jkiss.dbeaver.' + id + '.prefs'), prefs);
    }
    const cfg = read(path.join(install,'configuration','config.ini'))
        .replace(/^eclipse\.application=.*$/m,'eclipse.application=local.dbclient.probe')
        .replace(/^eclipse\.product=.*$/m,'eclipse.product=org.jkiss.dbeaver.headless.product')
        .replace(/^osgi\.splashPath=.*$/m,'');
    fs.writeFileSync(file('configuration','config.ini'),cfg);
    const bundles = read(path.join(install,'configuration',plugins,'bundles.info')).trimEnd()
        .split(/\r?\n/).filter(line=>!line.startsWith('org.jkiss.') || component.test(line)).join('\n') + '\n' +
        bundle('org.jkiss.dbeaver.headless','1.0.126.qualifier','headless') + '\n' +
        bundle('local.dbclient','1.0.0','probe') + '\n';
    fs.writeFileSync(file('configuration',plugins,'bundles.info'), bundles);
    fs.writeFileSync(file('hosts'),'127.0.0.1 localhost mysql.test\n');
    const launcher = fs.readdirSync(path.join(install,'plugins')).find(n=>/^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(n));
    const options = read(path.join(install,'dbeaver.ini')).split(/\r?\n/).slice(5)
        .filter(o => o && !o.startsWith('-Xm'));
    const env = {
        SystemRoot:process.env.SystemRoot, WINDIR:process.env.WINDIR,
        PATH:path.join(install, 'jre','bin') + ';' + path.join(process.env.SystemRoot,'System32'),
        TEMP:temp, TMP:temp, HOME:root, USERPROFILE:root,
        HOMEDRIVE:path.parse(root).root.slice(0,2), HOMEPATH:root.slice(2),
        APPDATA:appdata, LOCALAPPDATA:local, DBEAVER_DATA:data, DBEAVER_WORKSPACE:workspace
    };
    const args = [...options, '-Xms32m', '-Xmx320m', '-XX:-UsePerfData', '-XX:ActiveProcessorCount=2',
        '-Djava.awt.headless=true','-Djava.io.tmpdir='+temp,'-Duser.home='+root,'-Duser.name=test',
        '-Djdk.net.hosts.file='+file('hosts'), '-Djava.net.preferIPv4Stack=true', '-Djava.net.useSystemProxies=false',
        '-Dlab.driver='+driver, '-Dlab.mode='+(online?'tunnel':'offline'), '-Dlab.port='+port,
        '-cp',path.join(install,'plugins',launcher),'org.eclipse.equinox.launcher.Main',
        '-nosplash','-nl','en_US','-install', install, '-configuration',config, '-data',workspace,
        '-user',root, '-eclipse.keyring',file('keyring'), '-consoleLog',
        '-product','org.jkiss.dbeaver.headless.product', '-application','local.dbclient.probe'];
    return {root, args, env};
}

function deadline(p, ms = 30000) {
    let timer;
    return Promise.race([p, new Promise((_,reject) => {
        timer = setTimeout(()=>reject(new Error('DBeaver timeout')),ms);
        timer.unref();
    })]).finally(()=>clearTimeout(timer));
}

async function open(online, port) {
    check(!online || (Number.isInteger(port) && port > 1023 && port <= 65535),'Invalid managed loopback port');
    const {root, args, env} = prepare(online, port);
    const child = spawn(java,args,{cwd:root,windowsHide:true,env,stdio:['pipe','pipe','pipe']});
    const end = once(child,'close');
    const out = readline.createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
    let diag = '';
    let token;
    const debug = text => { if (!online) diag = (diag + text).slice(-6000); };
    child.stderr.on('data',debug);
    child.stdin.on('error',()=>{});
    const history = [];
    async function readEvent(name) {
        while(true) {
            const result = await out.next();
            check(!result.done,'DBeaver stopped before '+name);
            const line = result.value;
            if (!line.startsWith('LAB ')) { debug(line+'\n'); continue; }
            const event = line.slice(4);
            check(/^[A-Za-z0-9._ -]{1,140}$/.test(event),'Unexpected response');
            history.push({at:new Date().toISOString(),event});
            check(event.split(' ')[0] === name,'DBeaver expected '+name+', got '+event);
            return event;
        }
    }
    async function expect(name) { return deadline(readEvent(name)); }
    async function terminate() {
        child.stdin.end();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await deadline(end,6000).catch(()=>{});
    }
    async function finish() {
        await expect('done');
        child.stdin.end();
        const [code] = await deadline(end);
        check(code === 0,'DBeaver exit code '+code);
        const patterns = [Buffer.from(token), Buffer.from(token,'utf16le'), Buffer.from(Buffer.from(token).toString('base64'))];
        function scan(folder) {
            for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
                const file = path.join(folder,entry.name);
                if (entry.isDirectory()) scan(file);
                if (entry.isFile()) {
                    const bytes = fs.readFileSync(file);
                    check(!patterns.some(p=>bytes.includes(p)), 'Sensitive marker persisted in DBeaver run');
                }
            }
        }
        scan(root);
        token = null;
        history.push({at:new Date().toISOString(),event:'profile marker absent'});
        return history;
    }
    try {
        await expect('ready');
        if (!online) {
            token = randomBytes(32).toString('hex');
            child.stdin.write(token+'\n');
            return await finish();
        }
        // The parent calls this branch only after the explicit SFTP Sync AI Start SSH Tunnel action.
        const options = require('../netlab/lab').db('reader');
        check(options.host === 'mysql.test' && options.database === 'synclab' &&
            options.user === 'reader' && !!options.ssl.ca && typeof options.password === 'string' &&
            options.password.length > 10 && !/[\r\n]/.test(options.password),'Wrong lab configuration');
        child.stdin.write(Buffer.from(options.ssl.ca).toString('base64') + '\n');
        token = options.password;
        child.stdin.write(token + '\n');
        await expect('session');
        const first = await expect('select');
        check(/^select [0-9]+ 42$/.test(first),'Wrong first result');
        const connectionId = Number(first.split(' ')[1]);
        const send = command => child.stdin.write(command+'\n');
        async function expectClosed() {
            const aborted = await deadline(readEvent('closed'),12000);
            check(aborted.startsWith('closed '+connectionId+' 08'),'Unexpected interruption');
            return finish();
        }
        return {
            pid:child.pid, root, connectionId, history, terminate,
            async select() {
                send('select');
                check(await expect('select') === first,'DBeaver session changed');
                return 42;
            },
            async beginSleep() {
                send('sleep');
                check(await expect('starting') === 'starting '+connectionId, 'Unexpected session');
            },
            expectInterrupted:expectClosed,
            async expectClosed() { send('closed'); return expectClosed(); },
            async quit() { send('quit'); return finish(); }
        };
    } catch (e) {
        await terminate();
        if (!online && diag && !token) process.stderr.write(diag+'\n');
        throw e;
    }
}

module.exports = {openThroughTunnel:port=>open(true,port), offline:()=>open(false,0)};
// Direct execution always exercises the offline path, regardless of arguments.
if (require.main === module) module.exports.offline()
    .then(events=>console.log(JSON.stringify({offline:true,events},null,2)))
    .catch(e=>{ console.error(e.message); process.exitCode = 1; });
