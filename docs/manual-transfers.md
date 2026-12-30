# Manual file transfers in Remote

Choose the connection and profile in **SFTP: Project Access**, then **Connect Project**. Check the environment, server and folder in Remote Explorer. These actions use the live SFTP connection. They do not require AI access, a local site tree or a Git repository.

| In Remote Explorer | What happens |
|---|---|
| **Upload Files…** on a folder | Select one or more local files. Their names are used inside that server folder. Dropping regular files from the system file manager follows the same review. |
| **Replace from Local File…** on a file | Choose one local file. The selected server name stays the same, even if the local name differs. Review the existing server version before replacing it. |
| **Download As…** on a file | Select a local name and destination. Review any existing local version. The download is checked in a temporary file before it is committed. |

## Review an upload

For example, select the DEV site's `assets` folder, choose **Upload Files…**, then choose `cover.jpg` and `guide.pdf`. If `guide.pdf` already exists, use **Review Matches** to check the destination and current version. **Replace Existing** sends new files and the listed replacements. **Skip Existing** sends only new files. **Cancel** or Escape leaves the server untouched. If two selections have the same destination name, choose one of those files and submit it separately.

To publish a revision of `guide.pdf` from `guide-final.pdf`, select the existing server file and use **Replace from Local File…**. Check its current SHA-256, the server folder and whether Backups is enabled. A file that appears or changes after review is never implicitly approved. Save or revert dirty local documents and resolve unpublished Remote edits before transferring those files.

The transfer streams original bytes. PHP, CSS, JPEG, PNG, PDF, ZIP, WOFF2, video, empty files, UTF-16 and other encodings are supported as files. There is no text conversion, BOM insertion or newline normalization. The editor and MCP text limits do not apply to a manual byte transfer. File-system and hosting limits, local space, permissions and backup quotas still apply.

Choose regular files on this computer. Links, network UNC paths, protected settings, private storage, keys and excluded paths are blocked. For a new download, the local filesystem must support hard links so a file that appears at the last moment cannot be overwritten. Use a local NTFS folder on Windows. A picker or a drop does not authorize an agent to read the selected local path.

## Replacement and recovery

Safe replacement requires a [private staging directory](remote-editor.md#first-connection) on the same server filesystem and server support for atomic replacement. Configure it under **Project Settings → Private Staging Directory**. If the server cannot provide safe replacement, review the profile's [direct overwrite option](remote-editor.md#hosting-limits). A broken direct overwrite can leave a partial or empty live file. The extension never switches to direct overwrite in response to a failed transfer.

**File permissions.** Safe replacement checks the owner, group and ordinary UNIX permission bits. SFTP v3 does not expose POSIX access control lists (ACLs) to this extension. Replacing a file can remove named ACL entries even when the owner, group and mode stay the same. If your site requires ACLs, verify the hosting policy before publishing and check the resulting ACL on the server. A content backup cannot restore those entries.

When enabled with a positive version count, a verified backup of the old server bytes is required before replacement. A failed backup blocks that item. If backups are off, there may be no version to restore. Inspect **Backups** for the selected profile before restoring a previous version. The server and local file systems cannot exclude an external writer changing a file just after the last check.

## Download and verify

To verify published bytes, download the file to a new name outside the project. Compare its SHA-256 with the selected source. For example, in PowerShell run `Get-FileHash -Algorithm SHA256 -LiteralPath .\guide-final.pdf, .\downloaded-guide.pdf`. Both values must match. A download into a watched Local folder suppresses the extension's own download event. Later independent edits still follow that Local connection's settings.

Use **Cancel** in progress to stop a running batch. Earlier confirmed transfers stay on the server. Review the single batch result and **Activity History** for skipped, failed or uncertain items. If the server did not acknowledge a change, download and compare the actual version before deciding whether another transfer is needed. Never resubmit the whole batch as a recovery step. Disconnecting does not schedule an automatic retry.
