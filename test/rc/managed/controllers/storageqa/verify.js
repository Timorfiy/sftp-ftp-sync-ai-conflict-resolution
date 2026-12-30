'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {allowed}=require('./categories');

function verify(file) {
  assert(/^storageqa-[a-zA-Z0-9._-]+\.json$/.test(file)&&!file.includes('..'));
  const d=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../evidence',file),'utf8'));
  assert(/^[a-zA-Z0-9_-]+$/.test(d.stage));
  const candidate=fs.readFileSync(path.resolve(__dirname,'../builds',d.stage,'sftp-sync-ai-1.0.0.vsix'));
  const sha=createHash('sha256').update(candidate).digest('hex');
  const all=[d.install,d.restart];
  const noHits=entries=>Object.keys(entries||{}).length===0;
  const evidence={
    completed:d.ok&&!d.error&&!d.cleanupError,
    archiveMatches:all.every(r=>r?.sha256===sha&&r.entries===d.install.entries&&r.entries>0&&r.editor===d.editor),
    environment:all.every(r=>r?.trust&&r.trustEnabled&&r.history&&r.isolated&&r.storageIsolated&&
      r.hotExit==='onExitAndWindowClose'&&r.restore==='all'&&r.capture.active===9),
    firstProbeEarly:d.hosts[0]?.beforeActivation===true,
    differentHosts:d.install?.extensionHostPid!==d.restart?.extensionHostPid&&d.checks.firstHostExited,
    observedFileWrites:d.hosts.length===2&&d.hosts.every(row=>
      row.wrapped.length>=25&&row.remainingHandles===0&&row.openedHandles>0&&row.verificationCount===d.install.entries&&
      row.product['cacheTemporary.fileHandle.writeFile']>0&&row.product['receiptTemporary.fileHandle.writeFile']>0&&
      row.product['bindings.fileHandle.writeFile']>0&&row.product['discovery.writeFileSync']>0&&
      row.publicDescriptor.join(',')==='instance,processId,updatedAt,version'),
    expectedAppWrites:d.hosts[0]?.markerHits['product.cacheTemporary.opened']>0&&
      d.hosts[0]?.markerHits['product.cacheTemporary.patch']>0&&d.hosts[0]?.markerHits['product.backup.opened']>=2&&
      d.hosts[1]?.markerHits['product.cacheTemporary.otherProfile']>0,
    fileOnly:d.openReads?.['opened.reads']>0&&!d.openReads?.['directory.reads']&&
      !d.openReads?.['unopened.open']&&!d.openReads?.['nested.open']&&!d.openReads?.['siteLog.open'],
    limitedSearch:d.search?.matches===1&&d.search?.partial&&d.searchReads?.['directory.reads']>0,
    powers:d.checks.applicationResults&&d.dirtyRejected==='dirty_remote_buffer'&&d.checks.discardCancelled,
    markerIsolation:noHits(d.issues)&&noHits(d.snapshots.beforeLaunch?.hits)&&noHits(d.snapshots.beforeOpen?.hits)&&
      Object.entries(d.snapshots).every(([,s])=>noHits(s.unexpected)&&Object.keys(s.hits).every(key=>allowed(...key.split('.'))))&&
      d.hosts.every(s=>noHits(s.unexpected))&&noHits(d.events?.unexpected),
    snapshots:d.snapshots.afterOpen?.hits['cache.opened']===1&&d.snapshots.afterPatch?.hits['cache.patch']===1&&
      d.snapshots.beforeCrash?.hits['editorHotExit.draft']>=1&&d.snapshots.sameNameSeparateProfiles?.hits['cache.otherProfile']===1&&
      d.snapshots.afterClear?.hits['cache.draft']===1&&!d.snapshots.afterClear?.hits['cache.otherProfile']&&
      d.snapshots.afterExit?.hits['backup.opened']===2&&noHits(d.snapshots.afterExit?.unreadable),
    rights:d.permission?.actualCode==='EPERM'&&d.permission?.dirty&&d.permission?.contentsRetained&&
      d.permission?.backupsUntouched&&d.permission?.unchanged&&d.permission?.stagedRemaining===0&&
      d.permission?.retried&&!!d.unlinkDenied,
    quota:d.noSpace?.dirty&&d.noSpace?.unchanged&&d.noSpace?.contentsRetained&&d.noSpace?.stagedRemaining===0&&
      d.noSpace?.retried&&d.noSpace?.backupsUntouched&&d.checks.secondProfileQuotaProtected&&
      d.hosts.every(row=>row.partialWrites>=1&&row.failures.simulatedENOSPC>=1),
    recovery:d.recovery?.restoredHotEdit&&d.recovery?.noAutoLogin&&d.offlineReads&&noHits(d.offlineReads),
    cleanup:d.checks.differentProfiles&&d.checks.activeAndDraftProtected&&d.checks.onlyCleanClosedRemoved&&
      d.checks.verifiedBackupCount===2&&d.checks.backupsAfterClear===2,
    local:d.checks.noMirror&&d.sibling?.watcher&&d.sibling?.sync&&d.sibling?.onlyControls,
    observer:d.events?.failures===0&&d.events?.overflow===0&&d.events?.pending===0&&d.events?.links===0,
    stopped:d.checks.serverFixtureRemoved&&d.isolation?.hostExited&&d.isolation?.liveSockets===0,
  };
  const failed=Object.keys(evidence).filter(k=>!evidence[k]);
  return {file,sha,editor:d.editor,release:d.install?.release,failed,preActivation:all.map(r=>r?.capture?.beforeActivation),
    hooks:d.hosts.map(row=>({opened:row.openedHandles,remaining:row.remainingHandles,cacheWrites:row.product['cacheTemporary.fileHandle.writeFile'],
      receiptWrites:row.product['receiptTemporary.fileHandle.writeFile']})),
    transient:{coalesced:d.events?.coalesced,skippedLarge:d.events?.skippedLarge,
      unavailable:Object.values(d.events?.unreadable||{}).reduce((a,b)=>a+b,0)},
    afterExitUnscanned:Object.values(d.snapshots.afterExit?.unreadable||{}).reduce((a,b)=>a+b,0)};
}

if(require.main===module){
  const files=process.argv.slice(2);
  assert.equal(files.length,2,'Provide the VS Code and Cursor receipts for the same archive');
  const rows=files.map(verify);
  assert.deepEqual(rows.map(row=>row.editor).sort(),['cursor','vscode']);
  console.log(JSON.stringify(rows));
  if(rows.some(row=>row.failed.length)||new Set(rows.map(row=>row.sha)).size!==1)process.exitCode=1;
}
module.exports={verify};
