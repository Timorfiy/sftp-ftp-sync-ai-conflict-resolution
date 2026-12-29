# Project access settings

Open **SFTP: Set Up Project Access** from the Command Palette or Remote Explorer. Choose a folder, a connection and its profile. Check the destination before confirming. Cancelling leaves the previous setup in place. Use **SFTP: Manage AI Permissions** to change what an agent can do. Nothing in a project file can grant access.

## Where settings live

A Local service reads its public file settings from [the connection configuration](configuration.md). A Remote connection is a private binding. Both can share one workspace folder. The private records below belong to the editor user data directory on this computer. They are outside your project. Do not copy their internal files to another computer to grant access. Passwords and passphrases use the editor's SecretStorage. A private key stays in the file you choose. Working files, backups, history and live sessions have independent lifetimes.

The names in the tables identify stored fields for troubleshooting. Set them in the editor. They are not keys to add to `sftp.json`. The current profile's private values take precedence over defaults. A changed destination invalidates earlier approvals. Connection, target, root and authentication changes require a fresh connection. A permission change invalidates affected AI work and prior session references. Updating editor preferences cannot publish a file.

| Connection field | Type and default | How to change it and what it affects |
|---|---|---|
| `id` | UUID issued once by the extension | Select a saved binding in setup when reattaching a folder. An ID is not a credential. |
| `fileMode` | `local` for existing file services, or `remote` | Choose in setup. Switching closes the old session. Local files stay on disk. Neither direction triggers a sync. |
| `profile` | A profile name or null for base settings. Starts with the service's own `defaultProfile`. | **Set Profile** affects this connection only. A missing profile needs a decision. A change drops the previous session. |
| `remote` | Optional private SFTP configuration | Remote setup selects the SSH host, port (22), username, authentication and absolute server root. Remote does not need a project JSON file. |
| `encoding` | `utf-8` or `windows-1251`, initially UTF-8 | Select the preferred text encoding. A document override for the same path and destination wins. A change invalidates text revisions and leaves the original bytes intact. |
| `saveBehavior` | `local` by default, or `server` | For Remote, choose what explicit Ctrl+S or Cmd+S does. Auto Save and Save All remain local. |
| `blocked` | Boolean, initially false | Disconnect blocks even Automatic until an explicit connection. Emergency Disconnect also blocks the window's workspace and its connections. |

## Profile and destination

The following settings belong to a connection, profile and verified destination. A name such as DEV does not grant anything. Use the connection card to review the effective settings and the live state.

| Field | Type and initial value | Owner action and effect |
|---|---|---|
| `environment` | `unknown`, `DEV` or `PROD` | Choose in setup. On PROD or unknown, review each Remote change unless you explicitly select otherwise. |
| `connectionMode` | Local `automatic`, Remote `manual` only | Choose in setup. Manual requires a user connection before any remote work. Automatic permits ordinary Local file events to connect. |
| `automationConfirmed` | Boolean, unset until needed | Confirm the destination when old shared profiles could send files elsewhere. Skipped events do not replay. |
| `aiAccess` | `disabled`, `manual` or `onConnect`. Unset until chosen. Manual is suggested. | Manage AI Permissions. Manual requires Grant AI Access in each live session. On Connect does not override an explicit revocation. |
| `revoked` | Boolean, initially false | Revoke AI Access ends all AI access to this profile, including output. Grant access again or reconnect explicitly to clear the revocation. |
| `files` | Array of relative directories and allowed actions, initially empty | Choose metadata, read, create, createParents, write, rename, move or delete. A dot identifies the root. Writing executable files may give control over the application. |
| `askChanges` | Boolean, true by default for Remote changes outside DEV | Choose whether to review each Remote mutation. A preview never publishes. |
| `sshCommands` | `disabled`, `askEveryTime`, `approvedActions` or `fullAccess` | Manage AI Permissions. Full Access runs arbitrary commands with the server account's rights. The working directory is not a sandbox. |
| `autoServices` | Boolean, false | Explicitly allow Automatic with On Connect to start approved SSH or database work on a known host. Unknown keys and interactive authentication still need a person. |
| `workingDirectory` | Absolute shell directory, initially the configured SSH directory or file root | Confirm the mapping for file checks. A file hash alone cannot identify a site. |
| `directoryConfirmed` | Boolean, false | Confirm that the file root maps to the shell directory. Changes require a new confirmation. |
| `privateDirectory` | Optional absolute SFTP directory outside the site | Confirm a nonpublic staging location. Permission, link and filesystem checks still apply. |
| `privateBackupConfirmed` | Boolean, false | Confirm that the specified server backup destination is private. A required copy cannot silently change location. |
| `directOverwrite` | Boolean, false | Remote advanced save settings. Permit direct overwrite only when safe replacement is known to be unavailable. An interruption can leave an empty or partial live file. |
| `actions` | Named actions, initially none approved | Manage SSH Actions. Changes to program, arguments, script, environment or directory invalidate approval. |
| `databases` | Array, empty | Manage Database Connections. Each alias has a generated ID, server-side host, TCP port (3306), user, schema, TLS settings and an independent policy. Policies are Disabled (default), Read Only, Ask Every Time and Full Access. |
| `tunnels` | Array of saved descriptions, empty | Start SSH Tunnel. Select loopback address, local port (0 selects a free port), remote host and port. Starting is always manual. Stopping closes connected clients. |
| `timeoutSeconds` | Positive integer, 120 seconds | Choose an execution limit for longer commands and SQL. This does not extend an approval or a wait call, and access does not expire on a timer. |

## Editor and recovery

**SFTP: Emergency Disconnect** immediately stops this window's managed connections. An external system terminal is separate. The editor setting `sftp.externalMcp.enable` defaults to false. Only the user's own choice can enable external discovery. A project can never grant it. Disabling it closes external access without stopping the editor provider.

If private state is damaged, stop and recover it from a known good copy or re-establish the binding through setup. With all private state gone, a surviving Local configuration again defaults to Automatic, including the file events enabled in it. Disable unwanted automation before reopening a transferred project. Restore a Remote binding explicitly. Neither loss of state nor rollback grants new SSH or database permissions.
