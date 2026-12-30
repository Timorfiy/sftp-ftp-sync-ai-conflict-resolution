# Upgrade and rollback

Use this page even if the old agent cannot start. It is included in the VSIX at `docs/upgrade.md`. Finish or cancel pending work in your old editor. Keep the old VSIX, a verified copy of your workspace and any recovery copies before switching. Do not copy saved credentials or live MCP registration files into a project.

## Moving from 0.10.0

1. Check the Local profile, remote root and watcher at each site. Preserve `.vscode/sftp.json`. If a folder is moving or a different machine will open it, turn off unattended file events before opening the copy. A surviving public configuration can run its own automation even when private state is gone.
2. Install the universal 1.0.0 VSIX from the Extensions menu. Confirm `Timorfiy.sftp-sync-ai` and the installed version. Reload the window. Keep user-owned files, Git changes, ignore rules and credentials in their intended locations. Opening the updated extension does not convert the site to Remote or trigger a bulk synchronization.
3. In **SFTP: Project Access**, check every connection independently. A previous shared profile could direct two connections with different `defaultProfile` values to the same named environment. Selection is now per connection. A saved selection wins, otherwise each service uses its own default or base. When the old and new routing cannot safely be assumed equivalent, automatic transfers pause for review. Choose **Set Profile** and **Confirm Destination** as appropriate. Changes made while paused are not replayed.
4. Sign in with **SFTP: Connect Project**. Verify unfamiliar SSH keys independently. Enter any missing credential in the trusted editor. A destination change can require new credentials and approval. Verify one benign file at the expected host and path before resuming automation.
5. Review the AI state. Existing automatic file transfers and permission for an agent to start transfers are independent. The extension requires private evidence for the exact workspace and destination to continue the old file grant. A normal 0.10.0 installation did not record that evidence. An existing configuration, an old external opt-in or a running client cannot establish it. Choose **SFTP: Manage AI Permissions**. **Manual** requires a separate **Grant AI Access** while connected. **On Connect** grants your selected rights to every connected agent on sign-in. **Disabled** blocks agent actions.
6. Stop and restart each built-in and external MCP connection. If necessary remove an obsolete manual registration and point the client at the [installed launcher](mcp.md#external-client). Restart the editor after updating its extension. Confirm the new version and **36 tools**. Ask for the documentation index, discover the folder again and read current capabilities. Never reuse an earlier operation, conflict, page or transaction as authority.
7. Review outstanding work in **Activity History**. The private legacy conflict archive is separate from active 1.0.0 requests. Keep any local edits and compare current bytes. Start a fresh transfer only if the comparison shows it is needed.

## Behavior to check

- A Local connection stays Local by default. Existing FTP, FTPS and SFTP settings still work subject to safe validation. Omitted `conflictCheck` or `backup.enabled` stays off. New templates use different explicit defaults. Review [the table](options.md#generated-values-and-omission-behavior).
- A Local direct upload can still be interrupted. When a safe temporary commit is required, failure no longer frees the destination by deleting the original. Required recovery copies must succeed before a covered destructive operation. Check [backup boundaries](recovery.md).
- Backups are assigned to a destination and file history. A matching name is insufficient to identify an older backup. Keep an unassigned copy separately, compare its bytes to the intended destination and make a deliberate publication decision.
- An existing private legacy file grant, when proven and displayed, includes explicit upload, delete, rename, move and conflict tools. It has no SSH command or MySQL rights. Choosing an explicit AI policy supersedes compatibility mode.
- Old clients cannot read new data from the old conflict store. Switching versions cannot take back data already seen by a client. Stop outdated clients and review their history separately.

## Moving a folder or losing state

Use **Set Up Project Access → Restore a Saved Connection** for a moved project in the same editor profile. Confirm the old name, mode and destination. The new binding starts disconnected. Recheck access and credentials. Review older drafts and recovery history at the original binding. Reconnect Remote explicitly. Editor Secret Storage, bindings, the Remote cache and backups are separate.

A missing record with a known binding marker or a corrupt record stops the affected project. Restore from a known good copy or use **Preserve and Reset** to keep the suspect record aside. If all private state and its marker disappear, the extension cannot tell a returned project from a first visit. Review Local automation before opening the folder. No agent grant is inferred.

## Rolling back

1. Save unpublished work to a secure location. Verify pending uploads, database work, shell actions and moves independently. Stop managed access and all MCP clients.
2. Keep the 1.0.0 private data intact. Install your previous verified VSIX and reload. Inspect old profile selection, credentials and automation again before sending files.
3. The old version can use its existing Local configuration and original backups. It cannot consume new private bindings, drafts, managed database profiles or the new operation journal. Its earlier permission rules apply again. Reinstall 1.0.0 in the same editor profile to resume recovery.

See [connection settings](connection-settings.md), [permissions](project-access.md) and [troubleshooting](troubleshooting.md).
