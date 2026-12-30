const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID}=require('node:crypto');
const {digest,writePrivate}=require('../src/access/storage');
const {initBackupCatalog,backupHistories,recordBackupChange,activeHistory}=require('../src/core/backupCatalog');

test('T51: reuse only a verified listing, no shared mutation or same-size metadata trust',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'listing-integrity-'));
  const config={targetId:digest('profile'),remotePath:'/dev',backup:{location:'local',folder:'copies'}};
  const source='/dev/old.php';
  try {
    initBackupCatalog(root);
    const original=await activeHistory(config,source);
    const rows=await backupHistories(config,source);
    rows[0].originalPath='/dev/draft.php';
    expect(await backupHistories(config,source)).toEqual([original]);
    await recordBackupChange(config,source);
    const deleted=await backupHistories(config);
    expect(deleted).toEqual([{...original,deleted:true}]);
    const file=path.join(root,'index',(await fs.readdir(path.join(root,'index')))[0]);
    const prior=await fs.stat(file);
    const replacement={id:randomUUID(),originalPath:'/dev/new.php',deleted:true};
    await writePrivate(file,{target:config.targetId,histories:[replacement]});
    await fs.utimes(file,prior.atime,prior.mtime);
    expect((await fs.stat(file)).size).toBe(prior.size);
    expect(await backupHistories(config,source)).toEqual([]);
    expect(await backupHistories(config)).toEqual([replacement]);
    const bytes=await fs.readFile(file);
    bytes[bytes.length-6]^=1;
    await fs.writeFile(file,bytes);
    await fs.utimes(file,prior.atime,prior.mtime);
    await expect(backupHistories(config)).rejects.toMatchObject({code:'state_invalid'});
    await fs.unlink(file);
    expect(await backupHistories(config)).toEqual([]);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});
