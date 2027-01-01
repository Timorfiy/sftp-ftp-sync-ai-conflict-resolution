<p align="center">
  <img src="https://raw.githubusercontent.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/v1.0.0/resources/icon.png" width="100" height="100" alt="SFTP Sync AI">
</p>

# SFTP Sync AI

Use VS Code or Cursor to work on a site over SFTP, FTP or experimental FTPS. Keep your existing local project or open individual files on the server. You can use the file tools without an AI agent, a terminal or a database account.

[Install or update](#install-or-update) · [First connection](#quick-start) · [Recovery](#recovery) · [Command reference](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/commands.md) · [Help](#troubleshooting)

## What you can do

**I want an agent to edit local files and publish only the files I choose.** Use **Local**. Keep the watcher and Upload on Save off. Give the agent access to the project folder in its editor and allow file changes in **SFTP: Manage AI Permissions**. Ask it to send one saved test file and confirm the result in Activity and on the server. Follow the [Local walkthrough](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/configuration.md).

**I want to open a file on the server and decide when to involve an agent.** Use **Remote** in a trusted folder, even an empty one. Connect, open one file in **SFTP/FTP → Explorer** and save a draft with Ctrl+S. Choose **SFTP: Compare with Server** to see the difference. Publish only when ready. Follow the [Remote walkthrough](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/remote-editor.md).

![A DEV site and an offline Local connection in one workspace. Compare with Server shows a draft change to Saturday hours.](https://raw.githubusercontent.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/v1.0.0/assets/showcase/remote-compare.png)

In this example, Saturday closing time is still 16:00 on the server. **Unpublished Changes** shows one draft. **Save to Server** publishes the new time after checking the server version.

## Install or update

**Updating from 0.9.3?** Go straight to 1.0.0. Check automatic transfers and keep your recovery copies [before updating](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/upgrade.md). The same guide covers the unpublished 0.10.0 build.

1. In desktop VS Code 1.104.0+ or Cursor 3.17.8+, open Extensions, search for `Timorfiy.sftp-sync-ai` and choose **Install** or **Update**. Check the publisher **Timorfiy** on [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=Timorfiy.sftp-sync-ai) or [Open VSX](https://open-vsx.org/extension/Timorfiy/sftp-sync-ai). For an offline install, download the VSIX from [GitHub Releases](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/releases) and choose **… → Install from VSIX…**.
2. Reload the window. Open a folder you trust. In Restricted Mode, project access stays closed. Open the Command Palette with Ctrl+Shift+P or Cmd+Shift+P.
3. After an upgrade, open **SFTP: Project Access Help** → **Upgrade and rollback** or read `docs/upgrade.md` in the installed extension folder. Check each destination and AI grant. Restart existing MCP clients and verify that they list 36 tools.

## Quick start

### 1. Open a folder and create the configuration

Run **SFTP: Set Up Project Access**. Choose the correct root and existing connection, **New Local Connection** or **New Remote Connection**. You can keep both kinds in the same folder. A profile such as DEV changes the destination of just its connection.

For Local, **SFTP: Config** creates or opens `.vscode/sftp.json`. Set the server address, username and remote folder. Keep the password out of the file. Use the [examples below](#configuration-examples) or [recipes](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/recipes.md). For Remote, enter the SSH route and server folder in the editor. Choose local backups and [set up a private staging directory](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/remote-editor.md#first-connection) before replacing existing files.

### 2. Test the connection

Check the profile, server and folder in **SFTP: Project Access**. The examples below use **Base**. If **Confirm Destination** appears, verify the target before accepting it. In **SFTP: Project Settings**, label the actual **Environment** and, for Local, choose **Connection Mode**.

Use **SFTP: Test Connection** to check file access. Check an unfamiliar SSH fingerprint against a value obtained independently from the host. A test does not grant AI access or prove write permission. Choose **SFTP: Connect Project** to start a managed session.

### 3. Make your first transfer

Use a disposable DEV file. In Local, right-click the file and select **SFTP: Upload File**. In Remote, open a text file, edit, save and choose **SFTP: Save to Server**. Open **SFTP: Open Activity** and check the file result. For Local text, use **SFTP: Diff Active File with Remote**. For Remote, use **SFTP: Compare with Server**. **SFTP: Disconnect Project** closes the connection and blocks automatic sign-in until you reconnect explicitly.

## Configuration examples

Each example is a complete `.vscode/sftp.json` for one connection, with the
full **Basic** ignore list. Replace the example connection details with yours.
Use **SFTP: Config** to generate a configuration with a stack-specific template.

### SFTP

<details>
<summary><strong>SFTP — complete configuration</strong></summary>

```json
{
  "name": "My SFTP Server",
  "host": "sftp.example.com",
  "protocol": "sftp",
  "port": 22,
  "username": "deploy",
  "remotePath": "/var/www/site",
  "uploadOnSave": false,
  "conflictCheck": true,
  "useTempFile": false,
  "openSsh": false,
  "concurrency": 4,
  "watcher": {
    "files": false,
    "autoUpload": false,
    "autoDelete": false,
    "autoRename": false
  },
  "syncOption": {
    "delete": false,
    "skipCreate": false,
    "ignoreExisting": false,
    "update": false
  },
  "ignore": [
    ".vscode",
    ".git",
    ".github",
    ".idea",
    ".DS_Store",
    "Thumbs.db",
    ".env",
    ".env.*",
    "AGENTS.md",
    "CLAUDE.md",
    ".claude",
    ".cursor",
    "*.log",
    "*.tmp",
    "*.bak"
  ],
  "backup": {
    "enabled": true,
    "location": "local",
    "folder": ".vscode/sftp-backup",
    "versions": 100,
    "onDelete": false
  }
}
```

</details>

### Plain FTP

<details>
<summary><strong>FTP — complete configuration</strong></summary>

```json
{
  "name": "My FTP Server",
  "host": "ftp.example.com",
  "protocol": "ftp",
  "port": 21,
  "username": "deploy",
  "remotePath": "/public_html",
  "secure": false,
  "uploadOnSave": false,
  "conflictCheck": true,
  "useTempFile": false,
  "openSsh": false,
  "concurrency": 1,
  "watcher": {
    "files": false,
    "autoUpload": false,
    "autoDelete": false,
    "autoRename": false
  },
  "syncOption": {
    "delete": false,
    "skipCreate": false,
    "ignoreExisting": false,
    "update": false
  },
  "ignore": [
    ".vscode",
    ".git",
    ".github",
    ".idea",
    ".DS_Store",
    "Thumbs.db",
    ".env",
    ".env.*",
    "AGENTS.md",
    "CLAUDE.md",
    ".claude",
    ".cursor",
    "*.log",
    "*.tmp",
    "*.bak"
  ],
  "backup": {
    "enabled": true,
    "location": "local",
    "folder": ".vscode/sftp-backup",
    "versions": 100,
    "onDelete": false
  }
}
```

</details>

**Plain FTP sends credentials and file content without encryption.** Prefer
SFTP when your host supports it. FTPS modes are [experimental](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/options.md#ftp-and-experimental-ftps).

**Already have a configuration?** It is not rewritten automatically. In an
existing file, omitting `conflictCheck` leaves it `false`, and omitting
`backup.enabled` leaves backups disabled. The examples set these explicitly.
See the [generated values and omission defaults](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/options.md#generated-values-and-omission-behavior).

## Everyday workflows

### Follow transfers in Activity

Open **SFTP: Open Activity** to review work in this window. Use **SFTP: Activity History** to find an operation or request ID across profiles of one connection. The last 100 completed groups are retained per connection. Unresolved changes stay available for verification. A draft saved in Remote has not been published.

### Upload automatically

In Local, set `uploadOnSave` to `true` for editor saves or [watch a folder](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/configuration.md#automatic-uploads-without-an-agent) for external changes. **Automatic** allows sign-in when an event occurs. **Manual** requires you to sign in first. Neither enables an upload trigger on its own. These events can publish changes even with AI access off.

### Ignore files for your stack

Choose **SFTP: Apply Ignore Template** and review the [exclusions](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/ignore-templates.md). Keep private keys, live credentials, environment files, repository metadata and backups outside published folders.

### Sync a folder or project

**Sync Local → Remote** may overwrite many remote files. Review both endpoints and the delete option. Sync has no merge or preview. Use an explicit list when you intend to change only a few files. See [sync directions](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/commands.md#sync).

## Resolve upload conflicts

### Resolve manually

Inspect the captured server version in the diff. Merge locally and save. Choose an explicit action only after checking the new result. If the server changed again, review the new conflict. Cancelling leaves the server file alone.

### Resolve with your editor's agent

MCP is the connection between the editor and an agent's tools. Choose **Manual** for the session or review the effect of **On Connect**. Give the minimum file permissions needed for the task. Use **SFTP: Grant AI Access** after sign-in for Manual. The agent can review a Local conflict and submit the agreed merge. Wait for `uploaded`, then check the original batch. See [connect an agent](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/mcp.md), the [Local conflict procedure](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/configuration.md) and the [36-tool reference](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/mcp-tools.md).

## Recovery

Use **SFTP: Unpublished Changes** to reopen a Remote working file, including offline. In Backups select a prior version and compare it first. Use **SFTP: Find Deleted Files in Backups** if the original disappeared. Ordinary Local overwrite backups and required Remote recovery copies have [different guarantees](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/recovery.md). After a lost reply, check Activity and actual server data before any new request.

## Security and privacy

### Secure password storage

Enter secrets at the editor prompts. Store passwords in the editor's Secret Storage when appropriate. Keep keys on the local device. Plain FTP exposes login and file data on the network. A personal [SSH tunnel](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/ssh-tunnels.md) listens only on loopback, which other local programs can reach.

SSH, files and each MySQL profile have separate permissions. Full Access can change production data. An unrestricted shell, a database account or a writable executable file can affect the entire application. A workspace directory is no security boundary for a shell. Review [SSH policies](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/ssh.md) and [database access](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/mysql.md). Editors and agent clients may retain their own history.

**SFTP: Revoke AI Access** stops all agents for the selected connection and keeps personal terminals and tunnels open. **SFTP: Emergency Disconnect** immediately stops managed connections across this window. Clear the workspace block and reconnect each intended project yourself.

## Troubleshooting

Open **SFTP: Project Access Help** or [Troubleshooting](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/troubleshooting.md). Confirm the profile and live state before changing any permission. Check [error codes](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/mcp-errors.md). For a reproducible problem, [open an issue](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/issues) with versions and redacted steps. Never include a real configuration, key, credential, private log or project data.

## Limitations

This universal package targets desktop editors. Linux and macOS support was implemented with AI assistance and has not been manually tested in installed VS Code or Cursor on those systems. Editor UI, credential storage, and editor MCP integration on those systems remain preliminary. See [compatibility](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/platform-compatibility.md). FTPS is experimental. Remote editing requires SSH with SFTP. Direct writes can leave a partial file. Server-side processes and database effects can outlive a disconnected session.

## Documentation and project

| Reference | Covers |
| --- | --- |
| [All guides](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/home.md) · [Recipes](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/recipes.md) | Set up multiple sites, use a watcher, publish with an agent or deploy Bitrix |
| [Project access](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/project-access.md) · [Manual transfers](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/manual-transfers.md) | Control permissions, upload binary files, replace or download a copy |
| [SSH](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/ssh.md) · [Tunnels](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/ssh-tunnels.md) · [MySQL](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/mysql.md) | Run diagnostics, connect DBeaver or use the database adapter |
| [Configuration options](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/options.md) | Connection fields, defaults, SSH keys, profiles, hooks, watcher, and sync behavior |
| [Ignore templates](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/ignore-templates.md) | Stack-specific exclusions, inheritance, and the complete Bitrix list |
| [Command reference](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/commands.md) | All setup, transfer, remote file, backup, and conflict commands |
| [Editor settings](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/setting.md) | Extension settings outside `sftp.json` |
| [Network interface](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/network-interface.md) | Bind FTP or SFTP to a named network adapter |
| [Troubleshooting](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/troubleshooting.md) · [FAQ](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/FAQ.md) | Connection failures, recovery, and common questions |
| [Upgrade and rollback](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/blob/v1.0.0/docs/upgrade.md) · [Releases](https://github.com/Timorfiy/sftp-ftp-sync-ai-conflict-resolution/releases) | Updating an installation and downloading VSIX packages |

## License and attribution

MIT license. Independently maintained by Timorfiy, with code contributions
inherited from SFTP Neo and earlier vscode-sftp projects.

For offline help, open **SFTP: Project Access Help** or `docs/home.md` in the installed extension folder. For release notes and attribution, open `changelog.md` and `LICENSE.txt`
in the installed extension folder. In the repository, open `CHANGELOG.md` and `LICENSE`.
