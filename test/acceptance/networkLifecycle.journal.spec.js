'use strict';
const {scenario, report, summarize, now, rounds} = require('./networkLifecycle.fixture');

// Measure the contribution of the real durable records independently of the
// editor. Do not stub the disk, skip fsync, or use a different transfer path.
test('T11 measure durable Activity writes for a reused Local FTP connection', async () => {
  const rows = [];
  await scenario({mode:'ftp', manual:false}, async f => {
    const client = await f.sdk();
    const name = 'record.bin';
    await f.write(name, Buffer.alloc(10240));
    await f.connect();
    expect((await client.upload(name)).uploaded).toBe(1);

    const journal = f.p.journal;
    const save = journal.save.bind(journal);
    let elapsed = {};
    journal.save = async record => {
      const phase = record.ended ? 'final' : record.items[0]?.state || 'pending';
      const start = now();
      await save(record);
      elapsed[phase] = (elapsed[phase] || 0) + now() - start;
    };
    for(let i = 0; i < rounds; i++) {
      const bytes = Buffer.alloc(10240, i + 1);
      await f.write(name, bytes);
      const stores = f.count('STOR');
      elapsed = {};
      const start = now();
      const result = await client.upload(name);
      const total = now() - start;
      expect(result.uploaded).toBe(1);
      expect(f.count('STOR') - stores).toBe(1);
      expect(f.count('RETR')).toBe(0);
      expect((await f.box.read('/site/' + name)).equals(bytes)).toBe(true);
      expect(Object.keys(elapsed)).toContain('sending');
      expect(Object.keys(elapsed)).toContain('confirmed');
      const durable = Object.values(elapsed).reduce((a,b) => a+b, 0);
      rows.push({...elapsed, total, durable, other:total - durable});
    }
  });
  await report('journal',{unit:'ms', count:rows.length, stats:summarize(rows), rows});
}, 60000);
