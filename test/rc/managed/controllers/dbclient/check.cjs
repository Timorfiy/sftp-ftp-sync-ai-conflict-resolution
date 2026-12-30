'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const client = require('./client.cjs');

async function checkOffline() {
    const invalid = [-1, 0, 22, '3307', 65536, null];
    for (const port of invalid) {
        await assert.rejects(client.openThroughTunnel(port), /Invalid managed loopback port/);
    }
    const parallel = await Promise.all([client.offline(), client.offline()]);
    for (const events of parallel) {
        assert.deepEqual(events.map(item => item.event), [
            'ready DBeaverTestPlatform MySQLDataSourceProvider mysql8 26.10',
            'done',
            'profile marker absent'
        ]);
    }
    const proof = {offline:true,invalidPortsRejected:invalid.length,parallel};
    fs.writeFileSync(path.join(__dirname,'proof','offline.json'), JSON.stringify(proof,null,2)+'\n');
    console.log('Offline PASS. Loaded two isolated DBeaver processes. No connection requested.');
}
checkOffline().catch(e=>{ console.error(e.message); process.exitCode = 1; });
