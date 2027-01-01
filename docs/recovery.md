# Recovery and verification

If a change might have reached the server, first stop competing work. Keep drafts and backups. Verify the destination and actual bytes before any retry. A connection, shell or database can disappear after applying the operation but before sending a reply.

Silent network failures can take time to detect. Setting `keepalive` to `0` stops periodic checks. A stalled SFTP request can then wait for the operating system to report a broken connection. For FTP, an explicit `ftpKeepAliveInterval` takes precedence. If work stalls, use **Disconnect Project** or **Emergency Disconnect**. Verify any change already sent before starting another operation.

With Local FTP and a separate SSH connection, losing FTP leaves the independent SSH service available. Losing SSH closes its terminals, tunnels and database sessions while the FTP service can stay connected. Check each service in **SFTP: Project Access** and reconnect only the missing one. SFTP and SSH on a shared transport can go offline together.

## Activity History

Open **SFTP: Open Activity**. Select **SFTP: Activity History** and the affected connection. Search by time, operation ID or request ID. Inspect the recorded profile and environment, even if the current selection has changed. Select the matching operation by time or ID and review its items. A multi-connection invocation can have separate parts sharing one batch ID. To stop one live AI job, select it in Activity History and choose **Request Cancellation** → **Stop Operation**. Check the final outcome, especially if a command or database statement was already sent.

| State | What to verify |
|---|---|
| Not sent or refused | Check why the item stopped. Earlier items can already be live. |
| Confirmed | The recorded server action was acknowledged. A later warning can still need attention. |
| Conflict | Preserve the saved version, review both sides and use the correct [Local](configuration.md#resolve-a-local-conflict) or [Remote](remote-editor.md#review-a-conflict) procedure. |
| Unknown or needs verification | Check the actual object in a newly authorized session. Do not assume a rollback. |
| Cancel requested | Wait for a result. A server may finish a command after the client disconnects. |

History retains the most recent **100 completed groups per connection**, shared by its profiles. Unresolved changes, pending work and conflicts are kept separately from that limit. Waits, page reads and refreshes do not create a group per poll. **SFTP: Clear Completed** removes the selected connection's completed activity from disk and the current list. It keeps drafts, backups, unresolved verification and live duplicate protection. It does not erase the editor's logs, local history or AI conversations.

After a crash, reopen the same folder and editor profile. Look for each request ID in Activity History. Use **Set Profile** for the recorded destination and sign in explicitly where required. Verify each affected path, both names of a move, the independently observable outcome of a command or the rows and schema a SQL operation could have changed. The agent cannot recover a previous client's output, active transaction or consent.

A folder transfer is one group. Expand it and check the entire list, including items marked **not sent**, before marking the group reviewed. A large group can span several private storage files, each limited to 4 MiB. Keep those files together when recovering a profile. If the editor could not read the full record, stop and check the destination independently. Missing history cannot prove that a transfer never started.

These records survive **Clear Completed** and the 100-group limit until you explicitly review them.

- **Interrupted batch** can include confirmed items alongside unfinished ones. Inspect each item and verify the remaining work before starting another batch.
- **Interrupted operation** means the editor stopped before the group closed. A confirmed last step stays confirmed. A step marked `not_sent` did not reach the server. Find the request ID before considering any new work.
- **Review backup protection** means a recovery copy might still be held. Verify the destination and preserve any copies you need before releasing protection. Use the original profile. Reconnect for backups stored on the server.
- **Review delivery** can follow an acknowledged file change, shell command or SQL operation if contact with the client was lost. Keep the known results. For a confirmed COMMIT, verify the affected rows in a separate session and never repeat that COMMIT.
- **Check prior changes** can appear when a transaction boundary is uncertain even if the latest statement has a known result. Rejecting a pending COMMIT or ROLLBACK closes the connection without confirming a rollback. Check the earlier transaction separately. A rollback of a later transaction cannot undo an earlier commit.

Only after investigating, select the operation in **Activity History** → **Mark Verification Reviewed** → **Mark Reviewed**. This acknowledges your review without converting an unknown result into success. Leave unresolved work pending if no independent check exists.

An open database transaction keeps its acknowledged steps available until COMMIT or ROLLBACK. If the connection ends between statements, look for **Check prior changes**. The server acknowledged those statements inside a transaction. Closing the channel alone does not confirm the final outcome. After a storage error during backup review, correct the storage problem and repeat **Mark Verification Reviewed** for that operation.

## Backups

| Operation | Coverage |
|---|---|
| Ordinary Local upload | An enabled text backup is attempted. A failed copy can leave a warning while the upload succeeds. Binary files are outside this ordinary overwrite promise. |
| Remote replacement | With backups enabled and a positive version count, a required copy of the previous bytes, including binary data, must be verified before replacement. |
| Explicit deletion | With backups enabled, `onDelete: true` and a positive version count, a failed required copy blocks the covered deletion. Recheck a folder after a partial result. |
| Local bulk sync with `syncOption.delete` | No delete-backup guarantee. Back up the receiving side independently. |
| Download over a local file | No recovery version of the replaced local file. Remote offers Download As… to an unused path. In Local, preserve your original separately and [compare before downloading](configuration.md#verify-a-local-upload). |

For a Local connection configure `backup` in [options](options.md#backups). Remote uses **Project Settings → Backups**. For server storage use an existing absolute directory outside the site’s SFTP root and web access, with no group or other permissions. Verify that the server cannot serve or execute its contents. Confirm privacy in Project Settings when prompted. Keep permissions narrow. A folder name alone does not establish privacy. Location and private staging are separate decisions.

The limit applies to a single file history at the selected destination. A current, protected or unresolved copy may temporarily take priority over pruning. **Zero versions or disabled backups means no promise of recovery.** An editor cache is never a substitute. Retain your own independent site and database backups.

### Recover a previous version

1. Select the connection and original profile. Connect explicitly where required. Select the file in Remote Explorer and refresh Backups. For a deleted file choose **SFTP: Find Deleted Files in Backups**. This list can include several sites. A profile name such as DEV can appear more than once. If two rows share the same label and path, cancel. Isolate the intended site and confirm its destination before restoring or deleting anything.
2. Confirm the original path, history, size, date and digest. An acknowledged move follows its history. Deleting and recreating a name starts a new history. A matching filename in another profile or an unassigned old archive is insufficient.
3. Open a text version up to 2 MiB for comparison using its original encoding. For binary data keep the original bytes intact. Preserve any outstanding editor changes. Verify whether the server file has been recreated. Do not replace an unexpected occupant.
4. Use **SFTP: Restore Backup**. Review the destination and make sure any required copy of the current file can be created. Check the result independently. Stop on failure or loss of acknowledgement.
5. If the restore outcome is uncertain, the selected version and its rollback copy, when created, stay protected until verification. For example, when restoring B over C, compare the live file with both B and C before marking the operation reviewed. Return to the original profile and reconnect for server backups. After review the version limit applies again, so keep any copies you still need before releasing protection.
6. Use **SFTP: Delete Backup** only for an unneeded version.

## Remote drafts and cache

**SFTP: Unpublished Changes** lists saved changes across the connection's profiles, including closed files. Open the working copy and compare with the current server version. Ctrl+S normally saves locally. Reconnecting does not publish an offline edit. Recovering text that was never saved depends on the editor's Hot Exit behavior.

**SFTP: Clear Remote Cache** shows the scope, count and size. Select the intended connection and clear closed clean files first. Explicitly including closed unpublished copies can destroy the last saved edit. Open documents stay protected. Backups and Activity are independent. If the editor reports a storage failure, keep it open and copy important unsaved input to a trusted location before freeing space or changing permissions.

A safe SFTP replacement can leave a private temporary object after a disconnect. Review the cleanup offered on reconnect. Keep an unexpected or changed object for inspection. Never remove a file merely because its name looks temporary.

## Limits of verification

A safe rename does not atomically compare the original content to your expected hash. Another writer can change the file between the final check and the commit. SFTP v3 cannot guarantee preservation of extended ACLs or arbitrary metadata. Check site-specific permissions after replacing an inode. A direct upload can leave an empty or partially updated live file after interruption. Check both the saved copy and the actual server file.

The extension does not back up database changes. Use an application-aware recovery procedure. A successful COMMIT alone does not verify triggers, application caches, search indexes or external effects.
