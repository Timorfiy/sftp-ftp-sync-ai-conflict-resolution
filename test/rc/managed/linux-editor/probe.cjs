'use strict';
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
exports.activate=async function(context) {
    const root='/home/node/lab';
    assert.equal(process.env.SFTP_DESKTOP_RUN,root);
    assert.equal(vscode.workspace.workspaceFolders?.length,1);
    assert.equal(vscode.workspace.workspaceFolders[0].uri.fsPath,root+'/workspace');
    const phase=process.env.SFTP_DESKTOP_PHASE;
    assert(['initial','restart'].includes(phase));
    const status={phase,version:vscode.version,app:vscode.env.appName,node:process.versions.node,
      electron:process.versions.electron,isolated:process.env.HOME==='/home/node'&&!process.env.SSH_AUTH_SOCK,
      uid:process.getuid(),workspace:vscode.workspace.isTrusted};
    const publish=async()=>{
        await fs.writeFile(path.join(root,phase+'.tmp'),JSON.stringify(status));
        await fs.rename(path.join(root,phase+'.tmp'),path.join(root,phase+'.json'));
    };
    try {
        await publish();
        if(!vscode.workspace.isTrusted)await new Promise(ok=>{
            const sub=vscode.workspace.onDidGrantWorkspaceTrust(()=>{sub.dispose();ok();});
            if(vscode.workspace.isTrusted){sub.dispose();ok();}
        });
        status.workspace=vscode.workspace.isTrusted;
        status.trustEnabled=vscode.workspace.getConfiguration('security.workspace.trust').get('enabled');
        const ext=vscode.extensions.getExtension('Timorfiy.sftp-sync-ai');
        assert(ext&&ext.extensionPath.startsWith(root+'/extensions/'));
        await ext.activate();
        status.active=ext.isActive;
        const commands=await vscode.commands.getCommands(true);
        const advertised=ext.packageJSON.contributes.commands.map(c=>c.command);
        status.advertised=advertised.length;
        status.registered=advertised.filter(c=>commands.includes(c)).length;
        status.mcpCommands=commands.filter(c=>c.startsWith('workbench.mcp.'));
        status.providerAPI=typeof vscode.lm?.registerMcpServerDefinitionProvider==='function';
        status.extensionVersion=ext.packageJSON.version;
        await publish();
        const key='disposable-secret-check';
        const hash=text=>crypto.createHash('sha256').update(text).digest('hex');
        if(phase==='initial') {
            const token=crypto.randomBytes(32).toString('hex');
            await context.secrets.store(key,token);
            assert((await context.secrets.get(key))===token);
            await context.globalState.update('expected',hash(token));
            status.secretRoundTrip=true;
        } else {
            const token=await context.secrets.get(key);
            assert(token&&hash(token)===context.globalState.get('expected'));
            await context.secrets.delete(key);
            assert((await context.secrets.get(key))===undefined);
            await context.globalState.update('expected',undefined);
            status.secretRecoveredAndRemoved=true;
        }
        await publish();
        if(phase==='initial') {
            await vscode.commands.executeCommand('sftpSyncAI.projectHelp');
            status.help=vscode.window.tabGroups.all.flatMap(g=>g.tabs.map(t=>t.label))
                .some(s=>s.includes('project-access.md'));
            await publish();
            await vscode.commands.executeCommand('workbench.mcp.startServer','*',{waitForLiveTools:true});
            const tools=vscode.lm.tools;
            const marker=tools.find(t=>t.name.endsWith('conflicts_workspaces'));
            if(marker) {
                const prefix=marker.name.slice(0,-'conflicts_workspaces'.length);
                status.mcpTools=tools.filter(t=>t.name.startsWith(prefix)).length;
            }
        }
        status.complete=true;
    }catch(e){status.error=e.name;}
    await publish();
};
