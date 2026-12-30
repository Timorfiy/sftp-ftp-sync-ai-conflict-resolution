'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const {setTimeout: pause} = require('node:timers/promises');
const tar = require(path.join(path.dirname(process.execPath),'node_modules/npm/node_modules/tar'));
const base=path.resolve(process.argv[5]), cache=path.join(base,'cache');
const digest=(bytes,algorithm='sha256')=>crypto.createHash(algorithm).update(bytes).digest('hex');
const load=async file=>JSON.parse(await fs.readFile(file,'utf8'));

async function fetchChecked(item) {
    const url=new URL(item.resolved);
    assert.equal(url.origin,'https://registry.npmjs.org');
    assert(!url.search&&!url.hash&&!url.username&&!url.password&&url.pathname.endsWith('.tgz'));
    const [algorithm,expected]=item.integrity.split('-');
    assert(['sha512','sha1'].includes(algorithm));
    const key=Buffer.from(expected,'base64').toString('hex');
    assert.equal(key.length,algorithm==='sha512'?128:40);
    const relative=[algorithm,key.slice(0,2),key.slice(2,4),key.slice(4)].join('/');
    const target=path.join(cache,relative);
    const previous=await fs.readFile(target).catch(e=>{ if(e.code!=='ENOENT')throw e; });
    if(previous) {
        assert.equal(digest(previous,algorithm),key);
        return {relative,bytes:previous.length,cached:true};
    }
    let response;
    for(let i=0;i<4;i++) {
        try {
            const result=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(60000)});
            if(!result.ok)throw Error('HTTP '+result.status);
            response=Buffer.from(await result.arrayBuffer());
            break;
        } catch(e) {
            if(i===3)throw e;
            await pause(500*(i+1));
        }
    }
    assert.equal(digest(response,algorithm),key);
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,response,{flag:'wx'});
    return {relative,bytes:response.length,cached:false};
}

async function prepare(build,sha,run) {
    const label=path.basename(build);
    assert(/^[a-z0-9-]+$/.test(label)&&/^[0-9a-f]{64}$/.test(sha));
    assert(/^sftp-linux-[a-z0-9-]+$/.test(run));
    const source=path.join(build,'source');
    const snap=await load(path.join(build,'snapshot.json'));
    assert.equal(snap.stage,label);
    assert(/^[0-9a-f]{40}$/.test(snap.base));
    const file=path.join(build,'sftp-sync-ai-1.0.0.vsix'),bytes=await fs.readFile(file);
    assert.equal(digest(bytes),sha);
    const list=Object.keys(snap.paths).sort(),hash=crypto.createHash('sha256');
    for(const name of list) {
        assert(!path.isAbsolute(name)&&!name.includes('\\')&&!name.split('/').includes('..'));
        assert(!/(?:^|\/)(?:\.git|_debug|node_modules|dist|\.npmrc|\.env|sftp\.json|\.ssh|\.kent-tmp|\.codegraph)(?:\/|$)/i.test(name),name);
        if(/\.(?:pem|pfx|p12|crt|key|vsix)$/i.test(name)) assert(/^test\/fixtures\/ftp-test-(key|cert)\.pem$/.test(name),name);
        const file=path.resolve(source,name);
        assert.equal((await fs.realpath(file)).toLowerCase(),file.toLowerCase(),name);
        assert((await fs.lstat(file)).isFile());
        assert.equal(digest(await fs.readFile(file)),snap.paths[name],name);
        hash.update(name+'\0'+snap.paths[name]+'\n');
    }
    assert.equal(hash.digest('hex'),snap.tree);
    const lock=await load(path.join(source,'package-lock.json'));
    const byIntegrity=new Map();
    for(const [name,item] of Object.entries(lock.packages)) {
        if(!name)continue;
        assert.equal(new URL(item.resolved).origin,'https://registry.npmjs.org');
        if((item.os&&!item.os.includes('linux'))||(item.cpu&&!item.cpu.includes('x64'))) continue;
        byIntegrity.set(item.integrity,item);
    }
    const remaining=[...byIntegrity.values()],verified=[];
    await fs.mkdir(cache,{recursive:true});
    console.log('Verified '+list.length+' source files. Checking '+remaining.length+' registry archives.');
    await Promise.all(Array.from({length:6},async()=>{
        while(remaining.length) {
            verified.push(await fetchChecked(remaining.pop()));
            if(!(verified.length%200))console.log('Verified npm archives: '+verified.length);
        }
    }));
    const dir=path.join(base,'stage',run);
    await fs.mkdir(path.dirname(dir),{recursive:true});
    await fs.mkdir(dir);
    await tar.c({file:path.join(dir,'source.tar'),cwd:source,portable:true,noMtime:true},list);
    await tar.c({file:path.join(dir,'cache.tar'),cwd:cache,portable:true,noMtime:true},verified.map(p=>p.relative).sort());
    await fs.writeFile(path.join(dir,'candidate.vsix'),bytes);
    const meta={run,stage:label,base:snap.base,tree:snap.tree,sourceFiles:list.length,vsix:sha,vsixBytes:bytes.length,
        registry:'https://registry.npmjs.org',packages:verified.length,registryBytes:verified.reduce((sum,p)=>sum+p.bytes,0),
        cached:verified.filter(p=>p.cached).length,lock:snap.paths['package-lock.json']};
    await fs.writeFile(path.join(dir,'meta.json'),JSON.stringify(meta));
    await fs.writeFile(path.join(dir,'paths.json'),JSON.stringify(snap.paths));
    console.log(JSON.stringify(meta));
}
prepare(...process.argv.slice(2,5)).catch(err=>{console.error(err.message,err.stack?.split('\n')[1]);process.exitCode=1;});
