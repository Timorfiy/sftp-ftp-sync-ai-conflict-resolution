# Commands

Use the Command Palette with Ctrl+Shift+P on Windows or Linux, Cmd+Shift+P on macOS. Search by title. The last column gives the suffix of each `sftpSyncAI.` command ID. Context menus and palette entries depend on the current selection. Choose the server item in Remote Explorer for its file commands. Alt selects an alternate command where available. A hidden menu never grants permission. Manual sign-in, path protection, trust and profile checks apply even to programmatic calls.

See [Local publication](configuration.md), [Remote editing](remote-editor.md), [agent permissions](project-access.md) and [recovery](recovery.md).

## Setup and connection

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Config** | Palette | Create Local settings from an ignore template or open the existing configuration. | `config` |
| **Apply Ignore Template** | Palette | Review and append exclusions to the selected Local connection or profile. | `applyIgnorePreset` |
| **Set Up Project Access** | Palette, View toolbar | Select a root and connection, add a Local or private Remote connection, or reattach an earlier binding. | `setUpProjectAccess` |
| **Project Access** | Palette, View toolbar, Tree | Review the selected destination, live transports, effective AI access, backups and open resources. | `projectAccess` |
| **Project Settings** | Palette | Choose environment, file mode, profile settings, encoding, save behavior, backup location, staging, directory mapping or timeout. | `projectSettings` |
| **Set Profile** | Palette, Tree | Switch the chosen connection only. Stay, finish or cancel remaining work when prompted. | `setProfile` |
| **Test Connection** | Palette, Tree | Read-only file diagnostic. It may prompt for credentials. This does not grant write or AI access. | `testConnection` |
| **Connect Project** | Palette, Tree | Start the selected managed transport after review. Explicit reconnection can resume On Connect. | `connectProject` |
| **Disconnect Project** | Palette, Tree | Resolve drafts, stop this connection and block new connections until an explicit sign-in. | `disconnectProject` |
| **Emergency Disconnect** | Palette, View toolbar | Immediately stop all managed connections and grants in the window. No confirmation is required. | `emergencyDisconnect` |
| **Clear Emergency Block** | Palette | Review and clear the workspace emergency state. Individual connections still need sign-in. | `clearEmergencyBlock` |
| **Select Network Interface** | Palette | Select an IPv4 adapter for a Local FTP or SFTP entry. This changes connection settings. | `selectNetworkInterface` |
| **Delete Saved Password** | Palette | Remove a listed Local or legacy credential. Private Remote, separate SSH and jump host entries can be absent. [Check the limits](../FAQ.md#why-am-i-asked-for-a-password). | `deleteSavedPassword` |
| **Project Access Help** | Palette | Read private settings and follow links to the bundled guides. | `projectHelp` |

## Permissions and services

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Grant AI Access** | Palette, Tree | After sign-in, grant reviewed permissions to all permitted agents of this profile. Disabled needs a policy change first. | `grantAiAccess` |
| **Revoke AI Access** | Palette, Tree | Withdraw AI access immediately. Personal terminals, personal tunnels and user-controlled Local automation remain independent. | `revokeAiAccess` |
| **Manage AI Permissions** | Palette, Tree | Choose Disabled, Manual or On Connect. Limit paths, actions and Remote change approvals. | `manageAiPermissions` |
| **Manage SSH Actions** | Palette, Tree | Choose the agent command policy, trust fixed programs, define actions, configure a log or review Automatic Server Access. | `manageSshActions` |
| **Test SSH Connection** | Palette | Check available SSH services individually for a configured SSH endpoint. Read each result. | `testSshConnection` |
| **Open SSH in Terminal** | Palette, Explorer, Tree | Open a managed tab for the selected site or folder. A separate SSH definition can serve an FTP site. | `openConnectInTerminal` |
| **Disconnect SSH Terminal** | Palette | Close one selected managed shell. Other channels remain available. | `disconnectSshTerminal` |
| **Reconnect SSH Terminal** | Palette | Close the selected tab and request a new shell in its working directory. | `reconnectSshTerminal` |
| **Open System SSH** | Palette | Review and launch a separate system client for Automatic Local SFTP. It outlives a managed disconnect. | `systemSsh` |
| **Start SSH Tunnel** | Palette, Tree | Use a loopback listener for a personal client. Choose a destination and port, or save only its description. | `startSshTunnel` |
| **Stop SSH Tunnel** | Palette, Tree | Close the selected listener, accepted sockets and SSH channels, including active client queries. | `stopSshTunnel` |
| **Manage Database Connections** | Palette, Tree | Add, test, edit, remove or change the policy of a private MySQL profile on this SSH connection. | `manageDatabaseConnections` |

## Remote working copies

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Open Remote File** | Palette, Tree | Select a connected Remote file by tree item or relative name. Large and binary files need Download As. | `openRemoteFile` |
| **Save Remote Working File** | Ctrl+S / Cmd+S | Save the focused writable Remote document. The explicit shortcut follows the connection choice. Auto Save stays local. | `remoteSave` |
| **Save to Server** | Palette, Editor, Editor title | Publish the selected changed document after checking its original version and required backup. | `saveToServer` |
| **Reload from Server** | Palette, Editor, Editor title | Replace the working copy from the connected server. Review any unsaved changes first. | `reloadFromServer` |
| **Compare with Server** | Palette, Editor, Editor title | Open a diff between the selected working file and the current authorized version. | `compareWithServer` |
| **Discard Local Changes** | Palette, Editor, Editor title | After confirmation, discard unpublished edits and return to the cached base. Can work offline. | `discardLocalChanges` |
| **Choose Remote File Encoding** | Palette, Editor, Editor title | Choose a UTF-8 or Windows-1251 interpretation for the active Remote file or clear the override. | `documentEncoding` |
| **Unpublished Changes** | Palette, Tree | Review saved drafts, conflicts and files needing verification. Open, compare, publish or discard deliberately. | `unpublishedChanges` |
| **Clear Remote Cache** | Palette, Tree | Choose a connection and cleanup scope. Open files and backups are protected. Including unpublished files requires review. | `clearRemoteCache` |
| **Upload Files…** | Palette, Tree | Choose regular local files for a connected Remote folder. Review collisions and permissions before sending. | `remoteUploadFiles` |
| **Replace from Local File…** | Palette, Tree | Review one selected Remote file and replace it with a local file, preserving bytes. | `remoteReplace` |
| **Download As…** | Palette, Tree | Copy a selected server file to a chosen local path. Confirm overwriting an existing file. | `remoteDownloadAs` |
| **Load More Remote Files** | Load More… row | Continue the same folder listing on the active connection. | `remoteMore` |

## Transfer

Project commands apply to Local connections. With one eligible Local connection,
the command uses it directly. With several, check the profile, environment,
server and folder in the picker. Remote connections have their own file commands.
If the profile or file connection changes during selection, open the list again.

**Check the path before a manual upload.** Upload File, Upload Active File and their All Profiles variants can bypass user ignore rules. Keep sensitive files outside the deployment tree. Use an explicit selection for a small change.

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Upload File** | Explorer, Editor, Tree | Publish selected Local files to their mapped destinations. | `upload.file` |
| **Upload Changed Files** | Palette, Source Control | Apply the selected Git group, or both staged and working tree changes, using saved file contents. **Can rename and delete server files without another prompt.** Review the whole group before running Ctrl+Alt+U on Windows/Linux. There is no per-file picker. | `upload.changedFiles` |
| **Upload Active File** | Palette | Upload the active Local file. | `upload.activeFile` |
| **Upload Folder** | Explorer, Tree | Upload a Local folder recursively using transfer rules. | `upload.folder` |
| **Upload Active Folder** | Palette | Upload the folder containing the active Local file. | `upload.activeFolder` |
| **Upload Project** | Palette | Upload the selected Local project tree. Check exclusions and overwrites first. | `upload.project` |
| **Force Upload** | Alt · Explorer, Alt · Tree | Upload despite user ignore rules. Internal path and session checks remain active. | `forceUpload` |
| **Upload File To All Profiles** | Explorer, Editor, Tree | Publish the selected Local file to configured profiles that allow the operation. | `upload.file.to.allProfiles` |
| **Upload Active File To All Profiles** | Palette | Publish the active Local file to the configured eligible profiles. | `upload.activeFile.to.allProfiles` |
| **Upload Folder To All Profiles** | Explorer, Tree | Publish the selected Local folder to eligible profiles. | `upload.folder.to.allProfiles` |
| **Upload Active Folder To All Profiles** | Palette | Publish the active Local folder to eligible profiles. | `upload.activeFolder.to.allProfiles` |
| **Upload Project To All Profiles** | Palette | Publish a Local project to eligible profiles. Review all endpoints, especially production. | `upload.project.to.allProfiles` |
| **Force Upload To All Profiles** | Alt · Explorer, Alt · Tree | Override user ignore rules for eligible profiles. This cannot unlock a blocked or Manual target. | `forceUpload.to.allProfiles` |
| **Download File** | Explorer, Editor, Tree | Copy a file to its mapped Local path. This can overwrite local edits. | `download.file` |
| **Download Active File** | Palette | Replace the active Local file with the server version. | `download.activeFile` |
| **Download Folder** | Explorer, Tree | Download the selected folder to its mapped Local destination. | `download.folder` |
| **Download Active Folder** | Palette | Download the folder of the active Local file. | `download.activeFolder` |
| **Download Project** | Palette | Download the current project tree to Local storage. Check your local backups first. | `download.project` |
| **Force Download** | Alt · Explorer, Alt · Tree | Override user ignore rules for a download. Internal protections remain active. | `forceDownload` |
| **Cancel All Transfers** | Palette | Request cancellation of pending transfers. Already completed changes remain. | `cancelAllTransfer` |

## Sync

From the Command Palette, Sync uses the folder of the active Local file.
With no active document, it uses the selected Local project root. With a
virtual Remote document active, Sync does not switch to a neighbouring
Local project. Select a Local folder in Explorer to set the scope explicitly.

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Sync Local → Remote** | Palette, Explorer | After confirmation, write local changes to the server. An enabled delete option can remove server-only items. | `sync.localToRemote` |
| **Sync Remote → Local** | Palette, Explorer | Write server content into the Local tree. An enabled delete option can remove local-only items. | `sync.remoteToLocal` |
| **Sync Both Directions** | Palette, Explorer | Compare modification times and write both ways. No text merge and no sync delete. | `sync.bothDirections` |

### Sync Remote → Local

This can overwrite local files. When deletion is enabled, review destination-only paths before approving. A successful download replacement has no extension recovery version. If the file changed during the operation, [check the sync limits](options.md#sync-options) and compare the current files before trying again.

### Sync Local → Remote

A confirmation is required before hooks, listing and transmission. Check the destination, previous versions and deletion scope. Cancellation prevents this invocation from making changes.

### Sync Both Directions

Use only when modification times are reliable. Review [sync options](options.md#sync-options).

## Compare and browse

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Diff with Remote** | Explorer, Editor | Compare the selected Local file with its server version. | `diff` |
| **Diff Active File with Remote** | Palette | Compare the active Local file with its server version. | `diff.activeFile` |
| **List** | Palette | Browse the server. Choosing a file downloads it to the mapped Local path and can overwrite it. Choosing `.` downloads the folder recursively. | `list` |
| **List Active Folder** | Palette | Start List at the active Local file’s server directory. The same download and overwrite rules apply. | `listActiveFolder` |
| **List All** | Palette | Use List without user ignore filters. Selecting a file or `.` can overwrite Local files. | `listAll` |
| **View Content** | Tree | Open remote content read-only for a Local connection. | `viewContent` |
| **Edit in Local** | Editor, Tree | Download a selected file for local editing. Review existing local content first. | `remoteExplorer.editInLocal` |
| **Refresh** | View toolbar | Refresh the selected folder or tree. An expanded eligible Automatic connection can read its folder again. | `remoteExplorer.refresh` |
| **Filter Remote Explorer** | Palette, View toolbar | Filter the items already loaded in Remote Explorer. | `remoteExplorer.filter` |
| **Clear Remote Explorer Filter** | Palette, View toolbar | Show all loaded tree entries again. | `remoteExplorer.clearFilter` |
| **Reveal in Explorer** | Editor tab, Tree | Reveal the corresponding local path when one exists. | `revealInExplorer` |
| **Reveal in Remote Explorer** | Explorer, Editor tab | Find a mapped Local item in Remote Explorer. | `revealInRemoteExplorer` |

## Remote mutation

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Rename Remote** | Tree | Rename or move the selected item without overwriting an occupied destination. For Remote, choose one regular file and a root-relative destination. | `rename.remote` |
| **Delete Remote** | Palette, Explorer, Tree | Delete on the server after review. Local supports folder deletion. Remote requires one regular file. Check delete backup coverage. | `delete.remote` |
| **Create File** | Tree | Create a file on a Local connection from the selected server folder. | `create.file` |
| **Create Folder** | Tree | Create a directory on a Local connection from the selected server folder. | `create.folder` |

## Backups

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Refresh Backups** | Palette, View toolbar | Refresh versions for the currently selected file. | `remoteBackups.refresh` |
| **Open Backup** | Tree | Preview a supported text version from Backups. | `remoteBackups.open` |
| **Restore Backup** | Tree | Restore a verified backup after reviewing its original profile and current version. This can change the server. | `remoteBackups.restore` |
| **Delete Backup** | Tree | Remove the selected eligible backup version after confirmation. | `remoteBackups.delete` |
| **Find Deleted Files in Backups** | Palette, View toolbar | Find a retired file history by its original connection, profile and name. | `remoteBackups.deleted` |

## Conflict state

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Clear Conflict State** | Palette | Review and clear inactive Local conflict records. Active decisions remain protected. | `clearConflictState` |

The Local conflict menu also provides Open Diff, Copy Agent Prompt, Troubleshoot, Overwrite, Overwrite All and Cancel upload. Closing the menu does not resolve a pending conflict. The retained inactive snapshots have separate limits of 90 days, 250 records per workspace, 500 MiB total and 100 MiB per snapshot. [Review the actual merge](configuration.md#resolve-a-local-conflict) before choosing an action.

## Activity

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Open Activity** | Palette | Open Activity in the extension sidebar. | `activity.open` |
| **View Transfer Details** | Tree | Inspect a transfer or choose a conflict action for the selected row. | `activity.details` |
| **Filter Activity** | Palette, View toolbar | Choose All, Active or Needs Attention. | `activity.filter` |
| **Cancel Operation** | Tree | Request cancellation of the selected active group or conflict. | `activity.cancelOperation` |
| **Activity History** | Palette, View toolbar | Find an operation or request ID across profiles of one connection. Check every item before marking the entire group reviewed. | `activity.history` |
| **Cancel Transfer** | Palette, Tree | Cancel the selected transfer. Inspect already dispatched changes separately. | `transferQueue.cancel` |
| **Clear Completed** | Palette, View toolbar | Remove completed groups for one selected connection from memory and disk. Preserve active work, unresolved checks and backups. | `transferQueue.clear` |

## Troubleshooting

| Command | Where | Effect | ID suffix |
|---|---|---|---|
| **Show Output** | Palette, View toolbar | Open the extension output channel. Redact diagnostics before sharing. | `showOutput` |
| **Open Troubleshooting** | Palette | Open the installed recovery guide at a relevant section. | `openTroubleshooting` |
