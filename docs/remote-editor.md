# Edit a Remote file

Use Remote when the server holds the published site and you want to open individual files without downloading a project. You can work without AI. A separate Local connection in the same folder keeps its own profile, file events and access settings.

For an agent edit, read [file permissions](project-access.md#profile-and-destination) and the [Windows-1251 example](recipes.md#text-and-binary-files). Ask `get_documentation` for `tool:remote_patch` for the exact call. After a permission change, check `get_capabilities` and read the file again for a new revision. A preview needs the same file rights as the edit.

## First connection

1. Open a trusted folder in the desktop editor. It can be empty. Choose **SFTP: Set Up Project Access** and **New Remote Connection**.
2. Enter the SSH server, port, account and authentication method. For a passphrase-protected key, unlock it in your local SSH agent and select **SSH Agent**. The private Remote key picker has no passphrase option. Select the route, the absolute SFTP root and, if known, the matching directory for shell commands. Choose where to keep backups. Review the destination before saving.
3. Before replacing an existing file, open **SFTP: Project Settings** → **Private Staging Directory**. Enter the absolute SFTP path of an existing directory owned by your account, with permissions `0700`, outside the site and any web root, on the same filesystem as the file. For example, a host might provide `/srv/private/shop-stage` alongside `/srv/www/shop`. Verify the location with the host and choose **Confirm Private Directory**. [If the host cannot provide one](#hosting-limits), keep the draft local while you review the risks.
4. If you chose **Remote** backups, verify the separate backup directory is private and outside web access. Choose **Project Settings** → **Confirm Server Backup Privacy** → **Confirm Private Backups**. Skip this step for local backups.
5. Choose **SFTP: Connect Project**. Verify an unfamiliar host fingerprint through a trusted channel. Expand a folder in Remote Explorer and select a text file.
6. Edit in the ordinary text editor. The status bar shows the connection, profile, publication state, save action and source encoding. Choose **SFTP: Compare with Server** to review your edits. Choose **SFTP: Save to Server** when ready.

Opening a file creates a private working copy outside the workspace. Editor history, Hot Exit, other extensions and AI clients can retain content separately. Use a suitable profile and review which extensions can read your documents. Language support comes from the editor and its installed extensions. Features that require other source files can be limited because Remote does not build a local mirror.

In the Harbor Books example, the owner saved new opening hours locally. Choose **Unpublished Changes** to find the working copy even after closing the tab.

![Unpublished Changes lists opening-hours.php on Harbor Books DEV.](../assets/showcase/unpublished.png)

After **Save to Server**, check the **Published** status and the result in Activity. The draft count drops to zero. Use **Compare with Server** to verify the file.

![Published Remote document with zero unpublished changes and a completed user upload in Activity.](../assets/showcase/remote-published.png)

## Saving

**SFTP: Project Settings** → **Ctrl+S** changes the action for this connection. The equivalent shortcut on macOS is Cmd+S.

| Action | Save locally, the default | Save to server |
|---|---|---|
| Ctrl+S in an editable Remote document while connected | Save the working copy | Save and publish the selected version, even after Auto Save |
| Auto Save, Save All, formatting or a programmatic document save | Local only | Local only |
| **SFTP: Save to Server** | Save locally and publish | Save locally and publish |
| Ctrl+S while disconnected | Local only | Local only |
| Restore a tab, reconnect or change the preference | No publication | No publication |

The shortcut belongs to the Remote text editor. Custom keybindings can override it. Use **SFTP: Save to Server** to publish explicitly if another command owns your shortcut or you are working in a comparison. The normal Local save behavior is unchanged.

**Offline · Local changes only** means the editor can still save the working copy. A server save may offer **Connect Project**. After connecting, review and publish explicitly. There is no deferred upload. During a normal disconnect or profile switch, choose to keep changes locally, publish where available, discard, or cancel. An emergency disconnect stops the managed connection immediately.

## Review a conflict

For example, you edit `templates/header.php` while a colleague modifies the same file. Even when its size and timestamp have not changed, the next Remote save checks the server content against the version you started from. A mismatch keeps your edits and stops replacement.

1. Choose **SFTP: Compare with Server**. Review the server version on the left and your working copy on the right. **Compare with Original** lets you see the earlier base when available.
2. Merge what you need in the working copy. If you want to keep those edits, choose **Use Current Server as Base** and confirm the version you reviewed. This changes the comparison base without publishing.
3. Review the result and choose **SFTP: Save to Server**. A further server change can cause another conflict.

**SFTP: Reload from Server** replaces the working copy with the latest authorized server bytes. **SFTP: Discard Local Changes** returns to the cached base and can work offline. Both can lose unpublished edits. Keep a separate copy before confirming if you may need them later.

**Needs verification** can follow an interrupted save. Compare the actual server file before deciding whether another save is necessary. A matching byte sequence can reconcile the working copy. It cannot prove who changed the server. If the file was removed or moved, inspect the directory and backups before choosing another destination. Saving an existing document never silently recreates a missing file.

After a confirmed deletion, rename or move, the extension removes the clean cached copy at the old path. It preserves any edits made during the operation. Check **Unpublished Changes** and the open editor before closing a tab. For a move, open the new path and compare versions before applying those edits.

When dragging existing files to another Remote folder, check both paths for every file before you confirm. The extension verifies the versions again during the move. If one file changed or a destination became occupied, review the confirmed and remaining items in **Activity History**. Earlier moves may already be live.

New typing during a save stays in the editor. Only the submitted revision can become published. An agent cannot replace a dirty editor buffer, a locally saved unpublished version or an unresolved conflict through the file tools. An independent shell session or another computer can still change server files.

## Source encoding and line endings

Choose the connection default in **SFTP: Project Settings** → **Text Encoding**. UTF-8 is the initial choice. Use **SFTP: Choose Remote File Encoding** for a particular document, or choose **Use Connection Setting** to clear its override. The choice belongs to the exact file and destination. If the file cannot be decoded, select its known encoding instead of guessing from a fragment.

The Remote file supports UTF-8 with or without a byte order mark (BOM) and Windows-1251. The editor's own encoding indicator can show UTF-8 with BOM for the internal document. Use the SFTP status item for the actual source encoding. Changing the interpretation does not convert the file. Save pending edits locally before reopening with a different interpretation. Check the result before publishing.

The working copy retains its source BOM, unchanged LF and CRLF line breaks and the absence of a final newline. Explicit formatting and editor save participants may change the lines they edit. Check the comparison when replacing whole sections. If you paste an emoji into a Windows-1251 file, `encoding_unrepresentable` leaves the input in the editor and the previous working bytes intact. Remove or replace that character and save again.

The editor limit is distinct from the 2 MiB MCP edit limit for both UTF-8 and the file encoding. For binary files, unsupported encodings and text over 8 MiB, use **SFTP: Download As…** and **SFTP: Replace from Local File…**. [Manual transfers](manual-transfers.md) do not recode the file. Protect any unpublished editor changes before replacing a file.

## Recover and clean up

Open **Unpublished Changes** under the connection in Remote Explorer or run **SFTP: Unpublished Changes**. The list includes locally saved files whose tabs you closed. Check the profile and status. Select **Open Working Copy** to continue, compare, publish or deliberately discard. Files from an earlier profile stay bound to the original destination. Select that profile before publishing.

After a restart you can review saved changes without signing in. The editor may restore a dirty tab without focusing it. Open the saved file through **Unpublished Changes** to return to its buffer. Unsaved input depends on the editor's Hot Exit and window restoration. Recovery after a crash is best effort. If a local save fails, keep the editor open, protect the text and check free space and permissions before closing it.

**SFTP: Clear Remote Cache** shows the scope, item count and size. The normal choice clears closed, unchanged copies. Including closed unpublished files requires a separate decision and can destroy your only working copy. Open documents stay protected. Closed clean copies can also be evicted automatically above 128 MiB or 1,024 entries per connection. A comparison may ask you to close another comparison when the 32 MiB snapshot budget is reached.

Cache cleanup does not delete server files, backups, native editor history or data held by other tools. See [project access settings](project-access.md) for private destinations and permissions, and [connection settings](connection-settings.md) for file and shell roots.

## Hosting limits

A verified private staging directory and server support for atomic replacement allow the extension to prepare and check new bytes before switching the live file. Neither backup nor atomic rename prevents another process from writing after the final check.

**No suitable staging directory?** Leave the directory unset and save locally. The default **Require Safe Replacement** blocks replacement when safe publication is unavailable. If the owner accepts the risk of downtime, choose **SFTP: Project Settings** → **Direct Overwrite** → **Allow direct overwrite when safe replacement is unavailable**. Check the destination and backup settings, then confirm **Allow Direct Overwrite**. This permission belongs to that destination. Safe replacement still takes priority.

An interruption during a direct overwrite can leave an empty or partial live file. Verify the actual server bytes before another attempt. A conflict, failed required backup, invalid staging permissions or an inconclusive safety check still stops the operation.
