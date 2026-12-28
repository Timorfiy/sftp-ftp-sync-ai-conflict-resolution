# SFTP/FTP remote files and conflict resolution for editor agents

This server is registered automatically by
`Timorfiy.sftp-sync-ai` in supported VS Code and Cursor versions. Use the
editor's already-running agent and model. The extension does not provide a
model, AI-provider account, or API key.

First call `conflicts_workspaces` and select the absolute root matching the
project in your current task. Pass its `bucket` as `workspace` to every file or conflict
tool, including `conflicts_list`. Never select a different project just because
it has a pending conflict. External MCP discovers all opted-in editor windows
on each call; multiple projects require an explicit selection. If the intended
project is missing, enable `sftp.externalMcp.enable` there and reload that editor
window. A project can be available even when its conflict list is empty.

## Choose the operation

Act only on changes the user has authorized. Enabled MCP connections already
include remote deletion, renaming and moving. There is no second confirmation
in the editor. Keep the selected workspace and profile open. Supply 1–100
literal local paths or pairs relative to that workspace or as absolute paths.
Never use Sync Local → Remote, whole-project sync, direct FTP/SFTP commands
or third-party scripts for these tasks.

| Tool | Example arguments |
| --- | --- |
| `upload_files` for saved contents | `{"workspace":"BUCKET","paths":["assets/main.css"]}` |
| `delete_files` for obsolete remote files | `{"workspace":"BUCKET","paths":["old.css","old.js"],"dryRun":true}` |
| `rename_files` for a new name in the same directory | `{"workspace":"BUCKET","files":[{"from":"css/old.css","to":"css/main.css"}]}` |
| `move_files` for a new location, optionally a new name | `{"workspace":"BUCKET","files":[{"from":"old.js","to":"assets/js/main.js"}]}` |
| `files_wait` for an unfinished operation | `{"workspace":"BUCKET","operationId":"RETURNED_UUID","timeoutSeconds":60}` |

Remote actions use the server's own delete or rename operation. They leave
local project files alone. Old names may already be gone locally. Move creates
missing destination folders under the same remote root. For a move with edits,
finish the local refactor, call `move_files`, wait for `moved` or verified
`alreadyMoved`, then `upload_files` at the new path and check the uploaded
count and warnings. For a live dependency change, publish the new dependencies
first, switch the code using them, verify the site, then call `delete_files`
for the obsolete files.

## Previews, completion and failures

For delete, rename and move, optional `dryRun: true` checks the connection,
both paths, existing files, conflicts and required folders without writing
files. It returns `ready`, `directoriesNeeded` or `backupRequired` where
applicable. It cannot guarantee write permission or reserve a destination.
Omit dryRun to execute. The latest 100 preview results live in editor memory.

Each call waits 1–60 seconds (default 30). For `terminal: false`, keep polling
with the same workspace and operation ID. A timeout does not mean success.
Never resubmit a pending batch. Use Activity to cancel remaining work.
Cancellation cannot roll back completed operations. Inspect individual results,
including on partial failure.

- `deleted`, `renamed` and `moved` confirm a change. `notFound` is safe for
  deletion. `alreadyMoved` requires a matching recorded move and SHA-256.
- `targetExists` leaves the destination alone. Never delete it to force a move.
  `blocked` and `excluded` cover protected or ignored names, patterns, links,
  directories, different projects and overlapping pairs. Resolve dependent
  paths in separate confirmed batches.
- `conflict` leaves the server file intact. Check `reason` and `conflicts_list`.
  Resolve any live upload first. For a changed or untracked source, preserve
  local edits and review the remote file in the extension. An authorized
  download or reconciled upload at the original path records a fresh baseline.
  Then retry only the affected item. A file operation never creates an upload
  decision just to bypass this check.
- `failed` and `cancelled` require attention. For `unknown`, or after a session
  restart, verify the actual remote state before deciding what remains.
- When delete backups are required, only verified local copies are accepted.
  The extension will not put a delete backup under a potentially public site.
  Use an established connection with available credentials and a trusted SSH key.

## Upload content and resolve upload conflicts

Upload saved files with `upload_files`, passing the selected workspace and an
explicit list of relative or absolute file paths. This uses the live extension;
watcher and auto-upload can stay disabled. Active-profile configuration,
exclusions, hooks, backups and conflict checks remain in effect. Save dirty
editor buffers first. Directories, symbolic links and private state are refused.

Only `uploaded` counts confirm successful file transfers. `terminal: false`
means work is unfinished; call `uploads_wait` with the returned `operationId`
instead of resubmitting the batch. A timeout or cancelled wait does not cancel
an accepted transfer. Use Activity to cancel transfers. Operations belong to
one editor session; after a reload, inspect Activity/remote state before retrying.
Successful files without warnings are omitted from the `files` result to save
context. Failed, excluded and cancelled files remain visible. When a conflict
appears, follow the conflict steps below, then resume `uploads_wait` for the batch.

1. Call `conflicts_list`, then `conflicts_get` for the selected conflict. If its status is `capturing`, wait and check again until snapshot preparation reaches `pending` or `reviewing` before reading or editing.
2. Read both sides with `conflicts_read` and inspect `conflicts_diff`.
3. Prepare text-only merged content. Either call `conflicts_submit_local`, or save the file in the editor and call `conflicts_acknowledge_local`.
4. Use the newest returned revision with `conflicts_resolve` and action `upload`. Use action `cancel` to keep the remote file unchanged.
5. Call `conflicts_wait` until it reports `uploaded`, `failed`, `cancelled`, or `stale`. `failed` is not success.

Each upload conflict decision is revision checked. If a tool reports `stale`, inspect the refreshed conflict and repeat from the newest revision. Upload is refused until local content has been submitted or acknowledged. Remote content is never changed by submit or acknowledge.

Conflict tools expose only workspace-relative conflict files. Binary content, unavailable
snapshots, dirty editor buffers, symbolic links, oversized input, exhausted
conflict-state storage, terminal records, and records orphaned by an editor
restart cannot be mutated through these tools. Manual conflict resolution
remains available through the conflict picker.

FTP and SFTP are supported equally. FTPS remains experimental.
