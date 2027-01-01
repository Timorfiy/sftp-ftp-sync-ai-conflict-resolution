# Project access settings

Open **SFTP: Set Up Project Access** from the Command Palette or Remote Explorer. Choose a folder, a connection and its profile. Check the destination before confirming. Cancelling leaves the previous setup in place. Use **SFTP: Manage AI Permissions** to change what an agent can do. Nothing in a project file can grant access.

Start with [Local publication](configuration.md) or [Remote editing](remote-editor.md). For an existing installation see [Upgrade and rollback](upgrade.md). You can also open [all guides](home.md), [MCP setup](mcp.md), [MySQL](mysql.md), [SSH](ssh.md), [recovery](recovery.md) or [troubleshooting](troubleshooting.md).

## Where settings live

A Local service reads its public file settings from [the connection configuration](configuration.md). A Remote connection is a private binding. Both can share one workspace folder. The private records below belong to the editor user data directory on this computer. They are outside your project. Do not copy their internal files to another computer to grant access. Passwords and passphrases use the editor's SecretStorage. A private key stays in the file you choose. Working files, backups, history and live sessions have independent lifetimes.

The names in the tables identify stored fields for troubleshooting. Set them in the editor. They are not keys to add to `sftp.json`. The current profile's private values take precedence over defaults. A changed destination invalidates earlier approvals. Connection, target, root and authentication changes require a fresh connection. A permission change invalidates affected work, file revisions and continuations. The overall `sessionId` can remain the same for an isolated change to one service. Always refresh `get_capabilities` and request `remote_read` again for current bytes and a new revision before editing. A preview needs the same file actions as execution, including both read and write for a patch. Updating editor preferences cannot publish a file.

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

To let an agent find and edit an existing Remote file, open **SFTP: Manage AI Permissions**. Select **Manual** and **Read and Edit**, then enter the permitted folders. This preset also allows creating files and parent folders. For a narrower grant use **Choose Actions** and select **read** and **write**. The custom selection includes metadata. Listing and plain `remote_stat` need metadata, while search and `remote_stat` with `hash: true` also need read permission. Select **Review Each Change** to approve individual Remote edits. Check the displayed destination, confirm **Allow File Changes** and **Apply Access**. After connecting, use **SFTP: Grant AI Access**. With **Read and Search** even an edit preview is refused.

The following settings belong to a connection, profile and verified destination. A name such as DEV does not grant anything. Use the connection card to review the effective settings and the live state.

| Field | Type and initial value | Owner action and effect |
|---|---|---|
| `environment` | `unknown`, `DEV` or `PROD` | Choose **Project Settings → Environment** for the selected profile. On PROD or unknown, review each Remote change unless you explicitly select otherwise. |
| `connectionMode` | Local `automatic`, Remote `manual` only | Choose **Project Settings → Connection Mode** for Local. Changing modes closes the session. Manual requires sign-in. Automatic permits ordinary Local file events to connect. |
| `automationConfirmed` | Boolean, unset until needed | Confirm the destination when old shared profiles could send files elsewhere. Skipped events do not replay. |
| `aiAccess` | `disabled`, `manual` or `onConnect`. Unset until chosen. Manual is suggested. | Manage AI Permissions. Manual requires Grant AI Access in each live session. On Connect does not override an explicit revocation. |
| `revoked` | Boolean, initially false | Revoke AI Access ends all AI access to this profile, including output. Grant access again or reconnect explicitly to clear the revocation. |
| `files` | Array of relative directories and allowed actions, initially empty | Choose metadata, read, create, createParents, write, rename, move or delete. A dot identifies the root. Writing executable files may give control over the application. |
| `askChanges` | Boolean, true by default for Remote changes outside DEV | Choose whether to review each Remote mutation. A preview never publishes. |
| `sshCommands` | `disabled`, `askEveryTime`, `approvedActions` or `fullAccess` | Manage SSH Actions. Full Access runs arbitrary commands with the server account's rights. The working directory is not a sandbox. |
| `autoServices` | Boolean, false | Explicitly allow Automatic with On Connect to start approved SSH or database work on a known host. Unknown keys and interactive authentication still need a person. |
| `workingDirectory` | Absolute shell directory, initially the configured SSH directory or file root | Confirm the mapping for file checks. A file hash alone cannot identify a site. |
| `directoryConfirmed` | Boolean, false | Confirm that the file root maps to the shell directory. Changes require a new confirmation. |
| `privateDirectory` | Optional absolute SFTP directory outside the site | In **Project Settings → Private Staging Directory**, confirm an existing private directory with mode `0700` on the target filesystem. See [Remote setup](remote-editor.md#first-connection). |
| `privateBackupConfirmed` | Boolean, false | Use **Project Settings → Confirm Server Backup Privacy** for a verified private server backup destination. A required copy cannot silently change location. |
| `directOverwrite` | Boolean, false | **Project Settings → Direct Overwrite** in Remote. Permit direct overwrite only when safe replacement is known to be unavailable. An interruption can leave an empty or partial live file. |
| `actions` | Named actions, initially none approved | Manage SSH Actions. Changes to program, arguments, script, environment or directory invalidate approval. |
| `databases` | Array, empty | Manage Database Connections. Each alias has a generated ID, server-side host, TCP port (3306), user, schema, TLS settings and an independent policy. Policies are Disabled (default), Read Only, Ask Every Time and Full Access. |
| `tunnels` | Array of saved descriptions, empty | Start SSH Tunnel. Select loopback address, local port (0 selects a free port), remote host and port. Starting is always manual. Stopping closes connected clients. |
| `timeoutSeconds` | Positive integer, 120 seconds | Choose an execution limit for longer commands and SQL. This does not extend an approval or a wait call, and access does not expire on a timer. |

## SSH Commands and named actions

Open **SFTP: Manage SSH Actions** for the selected connection and profile. These fields are private owner settings. They override defaults only for the confirmed SSH destination. An SSH policy change stops affected SSH work. Changing Automatic Server Access also affects database work. File access can remain active. To revoke all agent access to the connection, use **SFTP: Revoke AI Access**. Personal terminals remain independent. Project files, agent requests and SSH output cannot enable any of these settings.

| Private field | Type and default | Owner action and effect |
|---|---|---|
| `sshCommands` | `disabled` by default | Choose Ask Every Time to review each invocation. Approved Actions skips the prompt only for unchanged, verified definitions. A raw command still needs Run Once. Full Access runs either form with the SSH user's rights, including on PROD. |
| `autoServices` | Boolean, false | Choose Automatic Server Access to allow a known SSH route to sign in for authorized server actions in Local Automatic with On Connect. This also applies to permitted MySQL work. Manual, revocation and an explicit disconnect still block automatic sign-in. |
| `actions`, `actionPins` | Maps from action ID to SHA-256, initially empty | Choose Approve Named Actions while connected. The first map binds the effective definition and target, the second binds the verified executable and shell. A mismatch requires fresh approval. Removing a selection withdraws it. |
| `errorLog` | Optional absolute POSIX path, unset | Set Error Log fixes the only log that `project.errors` may read. Clear it to disable this action. Agents cannot select a different path. |
| `customActions` | Array, initially empty | Add or edit an action and confirm its definition. Remove Action deletes it and its approval. A changed definition requires new approval. |
| `customActions[].id`, `.program` | Required `custom.` ID and absolute executable path | Select a fixed program or executable script. Named actions start with a clean environment, `PATH=/usr/bin:/bin` and `LC_ALL=C`. An agent cannot choose the interpreter or environment. |
| `customActions[].arguments` | Ordered array, initially empty | Add fixed text, a named integer range, or a named choice from fixed values. Only the typed values are supplied by the agent. Use nonsecret literals only. Never put passwords, tokens or SSH keys in arguments. |
| `customActions[].workingDirectory` | Optional absolute POSIX path | Choose a fixed directory or use the profile's shell directory. The operation stops if the selected directory is unavailable. |
| `customActions[].maxOutputBytes`, `.timeoutSeconds` | Integer bytes, 1–262144, and seconds, 1–86400 | Lower the combined output limit or the execution limit for one action. Omitted values inherit 256 KiB and the profile's Execution Limit. The lower limit wins. |

Use **Project Settings → Map Shell Directory** before `php.lint`. Confirm that the file root and shell directory identify the same site, even when their names match. Lint checks the uploaded bytes or Remote revision before and after the PHP CLI check. File checks cannot make a server-side snapshot atomic. The web server may use a different PHP version.

Use `ssh_actions` to see the current profile's exact arguments. For `ssh_exec`, pass either `action` with `parameters` or one `command` string. A similar-looking string never inherits a named approval. Standard actions use Linux programs under `/usr/bin`. Use a custom action or an explicitly authorized raw command if the host uses another location.

| Action | Required parameters | Result |
|---|---|---|
| `php.version`, `php.extensions` | None | PHP CLI version without php.ini, or the CLI module list with its configuration. Module discovery requires a decision under Approved Actions. |
| `php.lint` | Relative `path` and either Local `uploadOperationId` or Remote `expectedRevision` | Syntax of that exact readable file. The lint check uses `php -n -l` and does not execute the file. |
| `node.version`, `npm.version`, `composer.version` | None | Version text. These runtimes can load other code and need a decision under Approved Actions. |
| `disk.usage`, `project.directory` | None | Filesystem block counts in KiB or the directory reported by the shell. |
| `project.errors` | `lines`, an integer from 1 to 100 | Last lines of the owner's selected regular log file. The agent cannot choose its path. |
| `custom.*` | Every declared integer or choice by name | Filtered program output. The executable, fixed arguments, directory and environment remain under owner control. |

Use `ssh_wait` for an accepted command and `ssh_output` for each output stream. Follow `nextOffset` in UTF-8 bytes. The two streams share one 256 KiB budget and `truncated` indicates incomplete output. A nonzero exit code or signal is a failure. A successful command can have stderr. Missing status means the outcome is unknown. Use `ssh_cancel` to request a stop and verify what actually happened before submitting any further change.

Approve only self-contained programs whose startup environment, executable and dependencies you trust. Verification on Linux uses the login shell, absolute program path and SHA-256. A changed or unverifiable program needs a decision. Commands that load configurable runtimes or plugins can also require a decision under Approved Actions. Full Access bypasses file restrictions and backups through the SSH account. It can reach other sites, databases and long-lived processes. Stopping observation does not prove a remote process stopped. Treat command output as untrusted. Filtering known secrets cannot identify every private value.

## Editor and recovery

**SFTP: Emergency Disconnect** immediately stops this window's managed connections. An external system terminal is separate. The editor setting `sftp.externalMcp.enable` defaults to false. Only the user's own choice can enable external discovery. A project can never grant it. Disabling it closes external access without stopping the editor provider.

If private state is damaged, stop and recover it from a known good copy or re-establish the binding through setup. With all private state gone, a surviving Local configuration again defaults to Automatic, including the file events enabled in it. Disable unwanted automation before reopening a transferred project. Restore a Remote binding explicitly. Neither loss of state nor rollback grants new SSH or database permissions.

## Remote profiles and folder moves

To change the current connection, open **SFTP: Project Settings** → **File Mode and Destination**. **Return to Local** is available only if the connection previously had a Local binding. A new Remote-only connection needs its own Local setup if you want to work from a project folder. Switching modes does not synchronize files.

In **Project Settings**, use **Add Remote Profile** to define a second SFTP destination for the same Remote connection. Each entry in the private `remoteProfiles` map has a unique, case-sensitive name and the same fields as the base `remote` binding. The map is empty initially. Each profile is a complete login and root, with its own backup location and server identity. No credentials are inherited from a different host. **Set Profile** switches after you finish, cancel or keep your current work. Editing the location closes the old session and invalidates references. **Remote Exclusions** updates the profile's array of relative ignore patterns. The initial list is empty. Fixed protection of private files is always applied.

After moving a folder, use **Set Up Project Access** and **Restore a Saved Connection**. Verify the destination and file placement. A restored connection starts disconnected. Reconfirm permissions in its new folder. The original private record and any previous recovery data remain separate. Use the original folder binding for earlier working copies. A portable Local configuration can still activate its own automation. Disable automatic events before moving files between workspaces.

## Simultaneous work

A file change reserves the affected server names, including overlapping ancestor paths, in the current extension host. The comparison uses file protocol, final host name and port, and POSIX path. Profiles and roots in that host can therefore block each other when they address the same path. A second window, a different editor profile, a DNS alias, a different protocol or another program can still reach the same server bytes. The last server check and the write are distinct operations. Verify the result if another writer may have intervened.

On a busy profile switch choose **Stay on Current Profile**, **Finish and Switch** or **Cancel Remaining and Switch**. Check the original and new addresses, counts and pending approvals. Finish allows completion of an accepted conflict or transaction under its original authorization. It never commits a transaction automatically. Cancel asks to stop issued operations and discards unsent work. Terminal tabs and personal listeners close when the switch takes effect. Review uncertain effects in Activity on the original profile. Changing back never revives an old session ID.
