# Frequently asked questions

## Where is the configuration?

For Local use `.vscode/sftp.json`. Run **SFTP: Config** to create a template or open the existing file. **SFTP: Set Up Project Access** can add a private Remote connection to the same folder without a local site copy. See [settings](docs/connection-settings.md) and [upgrading directly from 0.9.3 or the 0.10.0 development build](docs/upgrade.md).

## Why am I asked for a password?

The examples deliberately contain no credentials. Enter the password when
prompted and choose the Secret Storage option if you want the editor to retain
it securely. Saved values are scoped to the workspace and endpoint. Use **SFTP: Delete Saved Password** for listed Local and legacy entries. The list does not cover every private Remote, separate SSH or jump host login. An empty list does not prove that the editor has no saved secrets. Disconnect and rotate the credential on the host if you need to invalidate it. Manage database passwords separately.

## Is FTP secure?

Plain FTP is not encrypted; credentials and content can be observed in transit.
Use only a trusted network/server. SFTP is the qualified encrypted protocol.
FTPS remains experimental. It requires verified TLS on both channels.

## Why did Test Connection pass but an upload fail?

**Test Connection** checks the selected route and login without uploading a file. It can check the configured path, but an FTP root can be implicit. Open the directory and compare a known file to check listing and read access. Test a new disposable DEV file for write access. Conflict checks, hooks, backups and a changed destination can also block an upload.

## Why was an upload blocked as a conflict?

With `conflictCheck: true`, the extension refuses to assume that an existing
remote file is safe to overwrite when its metadata changed, no baseline exists,
or an FTP timestamp is unavailable. Open the diff, merge if needed, and make a
new revision-checked decision. See [Conflict recovery](docs/troubleshooting.md#conflicts).

## Does AI resolve conflicts automatically?

The extension exposes tools to an already-running supported VS Code or Cursor
agent. It does not include a model or own an AI API key. The agent must inspect
context/diff, prepare or acknowledge the local merge, resolve the newest
revision, and wait for a terminal upload result. Manual resolution is always
available.

## Can an agent delete remote files?

Only with effective file permissions. Choosing a server or enabling external MCP does not grant these rights. A confirmed legacy Local grant includes the original file operations. Under an explicit policy, authorize only the folders and actions you need. Check `dryRun: true` for supported move, rename and delete calls. A preview is not an approval or a reservation. The [agent guide](docs/mcp.md) explains how to wait and verify results.

## Can I work without an agent?

Yes. Use **SFTP: Manage AI Permissions** and select **Disabled**. The personal terminal, tunnels and user-controlled transfer features remain separate. A watcher can still send changes made by any process. Turn it off when publication must always be explicit.

## Why did saving leave a Remote change unpublished?

Ctrl+S normally saves your working copy. Auto Save never publishes a Remote document. Use **SFTP: Save to Server** after comparison or change the explicit shortcut in Project Settings. See [Remote editing](docs/remote-editor.md).

## Does Read Only protect all site data?

It restricts a verified MySQL adapter login. It cannot narrow an unrestricted shell or prevent changes through executable application files. Restrict server accounts and each service separately. See [database access](docs/mysql.md).

## Can sync delete files?

Only when `syncOption.delete` is explicitly `true`. The warning names the
destination side before sync starts. `backup.onDelete` does not cover these
sync deletions, so there is no promised undo.

## What do backups cover?

Ordinary Local uploads can continue with a warning if an optional text backup fails. In Remote, enabled replacements with positive retention require verified backups including binary content. For a covered explicit deletion, enable `backup.onDelete` and positive retention. Failure of a required copy blocks the operation. Sync deletion and downloads over local files have different limits. See [recovery](docs/recovery.md).

## How do I upload a folder's contents without the folder itself?

Set `context` to that local folder and `remotePath` to the desired destination:

```json
{
  "name": "Built site",
  "context": "build",
  "host": "sftp.example.com",
  "protocol": "sftp",
  "port": 22,
  "username": "deploy",
  "remotePath": "/var/www/site",
  "conflictCheck": true
}
```

Then upload or sync paths inside `build`.

## Why are remote dotfiles missing?

The server controls directory listings. Verify its FTP/SFTP listing policy,
then check `remoteExplorer.filesExclude` and your ignore rules. The extension
does not provide a portable switch that forces every server to show dotfiles.

## Where do I get help?

Read [Troubleshooting](docs/troubleshooting.md), copy redacted diagnostics when
offered, then open a [product issue](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/issues).
Do not post credentials, keys, tokens, or confidential content.
