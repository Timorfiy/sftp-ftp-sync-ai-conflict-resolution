# Local development

Use Local when you have a project on disk and want the editor or an agent to publish selected saved files. You still control where the project connects, which rights to grant and whether an existing file can be replaced. Remote is a separate [editor workflow](remote-editor.md).

## Start with one site

1. Open a trusted project folder in desktop VS Code or Cursor. Review its existing `.vscode/sftp.json` without exposing credentials. If there is no configuration, choose **SFTP: Config** or **SFTP: Set Up Project Access** → **New Local Connection**. Choose an [ignore template](ignore-templates.md). Do not replace a working file with an example.
2. Replace `dev.example.com`, `site-user` and `/srv/www/demo` in this example with your test host, account and server folder. This connection has only **Base**. If your existing configuration defines a DEV profile, choose it with **SFTP: Set Profile** and check its actual destination. Keep the private key, password and host confirmation with the owner. See [field definitions and path rules](connection-settings.md).

```json
{
  "name": "Shop",
  "protocol": "sftp",
  "host": "dev.example.com",
  "username": "site-user",
  "remotePath": "/srv/www/demo",
  "uploadOnSave": false,
  "downloadOnOpen": false,
  "conflictCheck": true,
  "watcher": { "files": false, "autoUpload": false, "autoDelete": false, "autoRename": false },
  "syncOption": { "delete": false },
  "ignore": [".git", ".vscode", ".env", ".env.*", "private/**", "cache/**"],
  "backup": { "enabled": true, "location": "local", "folder": ".vscode/sftp-backup", "versions": 100, "onDelete": true }
}
```

3. Check the fields against the editor schema. If you have [connected an agent](mcp.md), ask it to validate the **non-secret** object with `validate_configuration`. Omit `profile` for Base. Read both `errors` and `warnings`, even if `valid` is true. `unchecked` identifies facts requiring a real host or an editor decision. Validation neither writes files nor signs in. Review and save the configuration in the editor.
4. Open **SFTP: Project Access**. Check the effective host, account and folder, then choose **Confirm Destination** if offered. For this test site choose **SFTP: Project Settings** → **Environment** → **DEV**. This labels the selected destination without creating a profile or changing hosts. Reopen **Project Settings** → **Connection Mode** and choose **Manual** to require sign-in. **Automatic** allows approved file events to connect. Manual discards offline events. Skipped work never replays.
5. Choose **SFTP: Test Connection**, verify the fingerprint independently and sign in with **SFTP: Connect Project**. Switching from Automatic to Manual closes the session. If you changed the mode after signing in, connect again before granting access.
6. **Without an agent**, create a disposable `assets/review.css` in an existing DEV directory. Save it, right-click the file and choose **SFTP: Upload File**. Check **SFTP: Open Activity** and [compare the result](#verify-a-local-upload). Leave AI Access disabled. Stop here for manual uploads.

## Automatic uploads without an agent

1. Start with the working DEV site above. Keep AI Access disabled. Use **Manual** while signed in for the first test. Choose **Automatic** later if you also want enabled events to sign in.
2. For editor saves, change `uploadOnSave` to `true` and leave the watcher off. To publish generated CSS instead, leave `uploadOnSave` off and replace the `watcher` value with `{"files":"assets/**/*.css","autoUpload":true,"autoDelete":false,"autoRename":false}`. Check that the generated folder is inside the connection and is not ignored.
3. Save a change in the editor or regenerate the CSS with your build tool. Verify that only the expected DEV path appears in Activity and compare it with the server. The watcher can see writes from **any** local process.
4. To stop, turn off `uploadOnSave` and all watcher actions. Choose **SFTP: Disconnect Project** to block sign-in until you reconnect. Compare files edited while offline before sending them manually.

## Give an agent access

1. [Connect the agent](mcp.md) and check that it can read the help index. Under **SFTP: Manage AI Permissions** choose **Manual** and **Read and Edit** on the needed directories. Choose **SFTP: Grant AI Access**. For unattended work you can explicitly select **On Connect**. Use **Read, Edit, Rename, Move and Delete** only for tasks that need those actions. Independently allow a verified PHP check in [SSH Actions](ssh.md) or grant an appropriate database policy in [Database Connections](mysql.md).
2. Confirm the editor agent has access to the saved Local files and the [MCP tools](mcp.md). A separate client also requires the owner's User setting. Ask the agent to discover the exact folder and live profile before submitting anything.

## Publish an explicit list

Try a harmless new `assets/review.css` in DEV. Ask the agent to save the local change, check the diff and upload only that path. The file must be a regular saved file inside its Local service. A dirty editor buffer, protected file, unsafe link, ignored path or overlapping task can block an item. The agent cannot save an unsaved editor buffer on your behalf.

For each batch of 1–100 saved paths, pass the workspace bucket, connection ID, session ID, a fresh request UUID and `paths` to `upload_files`. Use paths relative to the workspace root, including the service's `context`. A confirmed old Local grant can also use its original absolute-path contract. Send separate explicit batches for different connections.

Check `terminal`, `uploaded`, `total` and each reported item. A compact result can omit successful items. A skipped item has not been published. A warning about a failed ordinary backup or follow-up hook can accompany a confirmed upload. Do not resubmit it just because the warning is present. For unfinished work call `uploads_wait` or `files_wait` with the original operation ID.

## Verify a Local upload

The acknowledgement confirms the transfer. In a Local conflict, `remote.sha256` still describes the **captured pre-merge version**. The `remote_read` and `remote_stat` tools require a Remote connection.

- To compare the current files, open the saved Local file and choose **SFTP: Diff Active File with Remote**. This is a text comparison. **Download File** can replace your Local original. For a byte check, keep an independent copy of the intended file. If you have an authorized Remote connection to the same site, verify the host and root, then use **Download As…** to an unused path and compare SHA-256 values. Otherwise report the transfer acknowledgement and the limits of your check.
- To check PHP syntax, confirm **Project Settings → Map Shell Directory**. Call `ssh_exec` with `action` set to `php.lint`. In `parameters`, include the path **relative to the service** and the `uploadOperationId` of this successful upload. A later upload cannot prove the earlier version.
- To check what visitors see, open the affected page on the DEV site. A successful transfer alone cannot confirm the application's response.

An agent without an independent authorized check must report transfer confirmation only.

## Resolve a Local conflict

A missing baseline, unavailable timestamp or remote change can pause an upload. Ordinary comparison of size and modification time can miss changes with identical metadata. Review the captured bytes and validate the saved candidate. Do not blindly choose Overwrite All.

1. With the original exchange, call `conflicts_list` and `conflicts_get`. Match the workspace, path and conflict ID. Wait for capture to finish. Record the current integer revision.
2. Read `conflicts_diff` and use `conflicts_read` on both `local` and `remote`. Continue at the exact `nextOffset` until the page is complete. Compare the captured remote text to the saved local candidate. Never reconstruct a file from a shortened diff or a redaction.
3. Agree on the merged text. Use **one** branch. To replace the saved local candidate, call `conflicts_submit_local` with the complete UTF-8 text, current `expectedRevision` and `expectedLocalSha256`. If a person or agent has already saved the exact merged file, read it again and call `conflicts_acknowledge_local` with its current hash and revision. Preserve a Windows-1251 source encoding. Neither branch publishes by itself.
4. Take the latest returned integer revision. Call `conflicts_resolve` with `action` set to `upload` or `cancel`. Every change has a distinct request UUID. Use the revision **returned by that resolution** as `expectedRevision` for `conflicts_wait`. Never increment it yourself.
5. If `stale` is true, refresh and review again. Only `uploaded` confirms the conflict upload. Then wait for the **original upload operation**, check the batch and [compare the current server file](#verify-a-local-upload). An unavailable snapshot, lost exchange or ambiguous version requires a fresh comparison.

## Move a file and retire the old path

Publish new dependencies first and check them. With permission, preview `rename_files` in one folder or `move_files` between folders. Pass exact `from` and `to` pairs, then inspect every item. Use a new request ID for actual execution. A successful preview is not a reservation. Confirm the move, update the local project and upload changed contents to the new path. Verify the consumer before deleting the retired file. A file batch is not an atomic deployment. An already occupied target is never freed for you.

## Stop and recover

Choose **SFTP: Revoke AI Access** to stop the selected connection's agents, or restrict just SSH Commands or a database profile. Watcher events may still publish changes made by any process. Keep `uploadOnSave` and all watcher actions off for explicit publication only. Local edits in an unconnected project stay on disk. Check [Activity History](recovery.md) after a disconnect. For a workspace emergency use **SFTP: Emergency Disconnect**.

See [options](options.md), [FTP](ftp_configuration.md), [SFTP](sftp_configuration.md), [recipes](recipes.md), [MCP examples](mcp-tools.md) and [operating limits](platform-compatibility.md).
