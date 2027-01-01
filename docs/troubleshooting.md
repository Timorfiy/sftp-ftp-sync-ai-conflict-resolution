# Troubleshooting

In **SFTP/FTP Explorer**, a folder whose read fails is marked **Read failed**
with an error icon. This is not an empty-directory result. The notification
gives the failure category, next step, and diagnostic/help actions. Correct the
connection, path or access problem, then use **Retry** or select the folder and
use **Refresh** to read it again. Failed reads do not modify remote files.

This bundled guide applies equally to plain FTP and SFTP unless a section says
otherwise. FTPS support is experimental: TLS negotiation and certificate
behavior can vary by server.

The extension does not send telemetry or diagnostics. **Copy Diagnostics** copies a small, redacted allowlist containing the failure ID, operation/protocol, retry safety, troubleshooting section, low-level error code/message, and partial-result counts. It never includes connection/config objects, credentials, interactive answers, file contents, or stacks.

## Overview

Keep Activity visible. Use **SFTP: Activity History** and select the affected connection to review the last 100 completed groups across its profiles and any unresolved changes. Clear Completed leaves unresolved work available.

Only retry operations that the error action explicitly marks safe. Connection, read, list, and staged download operations can be replayed after failure. Upload, delete, restore, and other operations that may already have changed remote data must be inspected before they are started again.

## Configuration

Open `.vscode/sftp.json` and fix the named setting. Check `protocol`, `host`, `port`, `username`, `remotePath`, profiles, and JSON syntax. Plain FTP uses `protocol: "ftp"`; SFTP uses `protocol: "sftp"`. FTPS is selected through FTP secure options and remains experimental.

Existing configurations are not silently migrated. Generated values apply only
when **SFTP: Config** creates a new file. See the tested
[defaults matrix](options.md#generated-values-and-omission-behavior).

## Authentication

Verify the username and the configured credential source. Re-enter prompted passwords, private-key passphrases, or keyboard-interactive answers. Saved credentials are scoped to the endpoint and workspace; deleting one saved credential does not delete unrelated credentials.

Repeated authentication failures are not fixed by transfer retry. Correct the credential or server-side account policy first.

Saved passwords use the editor's SecretStorage API. On Linux, check that the
desktop keyring is available and unlocked; see the editor's
[credential-store troubleshooting](https://code.visualstudio.com/docs/configure/settings-sync#_troubleshoot-credential-store-issues).
On macOS, check Keychain access for the editor. This extension does not replace
the editor's credential store or fall back to writing passwords into the config.

For SSH keys, `~/` expands to the local user's home. On Linux/macOS use local
POSIX paths, for example `~/.ssh/id_ed25519`. Set `agent` to the SSH agent socket
path exposed by `SSH_AUTH_SOCK` when using an agent; the setting takes the actual
socket path, not a shell expression. Terminal SSH uses the shell's inherited agent.

## Network

Check the host, port, DNS, VPN, proxy, local firewall, and server availability. FTP requires both control and data connections; passive-mode data ports can be blocked even when login succeeds. SFTP uses the SSH connection, normally on port 22.

Retry is safe only when no write could have been committed, such as connect, list, read, or staged download. Do not blindly replay an upload after a connection loss.

## Remote paths

Verify `remotePath`, slash direction, letter case, chroot/home-directory behavior, and that the requested item still exists. FTP and SFTP servers can expose a different root than an interactive shell.

## Local paths

Verify the workspace folder, native local path, free disk space, and OS access
rules. On Windows check antivirus/Controlled Folder Access; on macOS check file
access permissions. Linux and case-sensitive macOS volumes distinguish letter
case. Local paths use the local OS format; server paths use `/` separators.
Downloads are staged before replacing the local destination, so a failed staged
download should leave the previous local file intact.

## Permissions

Confirm server ownership and file/directory modes for FTP or SFTP, and that the
editor can read and write the local path. On Linux/macOS a staged download applies
the selected mode, including executable bits, before replacement. A mode failure
leaves the existing destination intact. A permission failure during a remote
write is not automatically retryable because the server may have accepted part
of the operation.

## Host keys

SFTP host keys protect server identity. If a saved key changes, stop and verify the new SHA-256 fingerprint through a trusted channel with the server owner. Then remove or update the matching known-host entry manually and reconnect.

The extension never automatically accepts a changed key. Rejecting an unknown
key is treated as cancellation, not a generic transfer failure.

## FTP timestamps

Some FTP servers do not provide an exact `MDTM` modification time. When an exact timestamp is unavailable, the extension cannot safely infer that a remote file is unchanged. Review the conflict and compare captured content before overwriting.

This limitation is specific to FTP metadata. SFTP normally supplies exact timestamps through its file attributes.

## Conflicts

1. Open **SFTP: Open Activity** and select the paused upload. Choose **View Transfer Details** and **Open Diff**. Keep the saved Local file and the captured server version until you know which changes to retain.
2. Merge in the Local file, save and review it. Choose **Overwrite** only for the reviewed file if the result is correct. If the server changed again, review the new version. **Cancel upload** leaves that server file untouched. Closing the menu leaves the decision pending.
3. Check the original batch in Activity. Compare the published file with **SFTP: Diff Active File with Remote**. For a Remote draft, use [Compare with Server](remote-editor.md) before publishing.

### External MCP clients

An agent can see the tools without having permission to run them. In User settings, check `sftp.externalMcp.enable`. Enabling it in a project alone has no effect. Disabling it closes external exchanges without requiring a window reload. Keep discovery files and IPC keys private.

Follow [external client setup](mcp.md#external-client). Restart stale clients after an upgrade. Check for 36 tools, select one live workspace and request current capabilities. Choosing a folder in an external launcher cannot override the profile, User settings or owner permissions. A duplicate window for the same folder can make routing ambiguous. Close the duplicate or choose the intended built-in provider.

For `session_required`, the owner signs in through Connect Project. For `grant_required`, grant AI access to that session after reviewing the scope. For `session_revoked`, stop using old results. Recheck access and verify earlier effects in Activity. Use [the error reference](mcp-errors.md) for other responses.


For the agent path, fetch
context/diff, submit or acknowledge the local merge, resolve the newest
revision, and wait for `uploaded`, `failed`, `cancelled`, or `stale`. On
`stale`, fetch the refreshed revision and review again. Manual fallback remains
available.

Conflict snapshots have separate bounded forensic retention: 90 days, at most
250 inactive/terminal or restart-orphaned records per workspace, 500 MiB total,
and 100 MiB per snapshot. Active decisions are preserved. If a snapshot cannot
fit, it is reported unavailable rather than silently replacing a workspace
file. **SFTP: Clear Conflict State** clears inactive records after
confirmation.

## Overwrite backups

Ordinary Local overwrite backups cover text files when enabled. The upload can continue with a warning if the copy failed. Check the transmitted bytes and repair backup storage before another overwrite.

An enabled Remote replacement with positive retention requires a verified recovery copy. For `backup_unavailable`, check the selected profile, private folder, free space and access. Review registered versions in Backups. Never retry by silently disabling protection. See [Recovery](recovery.md).

## Delete backups

The explicit **Delete Remote** flow with `backup.enabled`, `backup.onDelete`, and positive `backup.versions` is **fail-closed**. Every promised copy is attempted before deletion. If any copy fails, the result reports how many copies were already created and states that nothing was deleted.

This protection is not promised for `syncOption.delete`. Do not infer that bulk sync deletion has the same backup preflight.

## Packaging

Packaging inspection is local and does not publish the extension. A failure reports `packaging.inspection-failed`, a redacted reason, and this section. Rebuild the VSIX after removing forbidden development files or secret canaries. Missing/corrupt VSIX files must also be fixed before inspection can pass.

## Transfers

Inspect the retained queue item and copied diagnostics. Confirm which side contains the desired file before rerunning a write. Upload, delete, backup restore, and remote rename can have changed remote state even if the final response was interrupted.

Safe automatic recovery is limited to connection/read/list operations and staged downloads. FTP and SFTP follow the same no-blind-write-retry rule.

## Partial results

An operation summary reports deterministic completed, failed, cancelled, not-started, and warning counts. Earlier attempts remain part of the same operation result when a safe retry is made.

Cancelling preserves a record of the remaining work. Review completed items before starting again. Cancellation does not roll back transfers that already finished. If other items are missing, check the original profile and request ID in [Activity History](recovery.md#activity-history). A damaged group or missing item requires independent verification.

## Remote drafts and uncertain changes

| Symptom | Check before doing anything else | Recovery |
|---|---|---|
| Offline or blocked | Inspect the workspace emergency state and connection card. | Clear the workspace block if appropriate, then reconnect only the chosen site. Confirm the new profile and compare drafts. |
| Dirty file or changed revision | Check the active editor and Unpublished Changes. | Protect the user's input and compare server bytes. Re-read before preparing a new patch. |
| Safe replacement unavailable | Inspect the private staging directory, host permissions and filesystem support. | Ask the host for a private location. Keep the draft. Only the owner can explicitly enable risky direct writes in Remote. |
| Encoding refused | Confirm the file's actual encoding and first unsupported character. | Choose the correct interpretation or remove the unsupported character. Save locally and compare before publishing. |
| Unconfirmed write | Check the original file, any destination, backup and operation history. | Verify bytes on the intended server in a new authorized context. Never retry automatically. |
| No matching backup | Check the original connection, profile, deletion history and backup location. | Find Deleted Files in Backups can locate a retired history. Keep older unassigned backups separate. |

## Shell, tunnel or MySQL failure

Check separate SSH capabilities. A shell refusal does not establish that SFTP or forwarding failed. For a busy session limit, close an unused terminal or finish a transfer. For a busy local port, choose another or use port 0. Never stop the process occupying that port.

For a certificate error verify the MySQL DNS name and trusted CA on the database leg. For an unverified Read Only login, request a dedicated restricted account and test it again. A missing CLI, an unsupported Unix-socket-only database and a denied TCP forward require different host changes. Do not copy application passwords into a command or silently switch methods.

An expired transaction ID cannot be resumed. If the last statement reported `active` before the connection closed, verify earlier changes on a fresh connection. A disconnected command might continue running. Verify the affected rows, files or server process before a new action. See [SSH](ssh.md), [personal tunnels](ssh-tunnels.md) and [transaction outcomes](mysql-driver.md).
