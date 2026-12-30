# Connection and work recipes

Start with a disposable site or a reviewed DEV profile. Replace example hosts, usernames, directories and key paths. The JSON belongs to **Local** `.vscode/sftp.json`. A Remote connection is entered through **Set Up Project Access**. Private permissions, fingerprints, passwords, execution approvals and direct-write decisions belong to the owner in the editor.

Have the agent inspect `get_configuration_schema` and call `validate_configuration` with the proposed non-secret object before saving. For every recipe check the returned errors, warnings and unchecked dependencies. Keep a working configuration intact. Use **Test Connection**, then **Connect Project**, and check one file at the chosen destination. Verify the uploaded bytes independently before using real content.

## FTP and FTPS

Ask your host which file protocol, TLS mode and port are supported. Plain FTP exposes login and content. Keep it confined to an isolated test network.

```json
{"name":"Local lab","protocol":"ftp","host":"127.0.0.1","port":2121,"username":"demo","secure":false,"remotePath":"/site","uploadOnSave":false}
```

For explicit FTPS use a trusted certificate for the exact hostname and protect the data channel. The server must accept private data connections. The legacy `control` selection also requires full explicit protection. For implicit FTPS set `secure` to `"implicit"` and supply your host's port, commonly 990. Never bypass a certificate error. Check both the listing and the transferred file.

```json
{"name":"TLS site","protocol":"ftp","host":"ftp.example.com","port":21,"secure":true,"username":"files","remotePath":"/site","concurrency":1}
```

Use these file settings with no SSH account when only FTP is available. If a separate shell is allowed, [configure the second login](connection-settings.md#choose-a-destination) with its own address, route, username and absolute shell directory. Choose **Files Only** to verify file access, then test SSH separately. The agent may diagnose only the service you authorized.

## Password, key, SSH agent and MFA

For an SFTP password prompt omit the password. The owner enters it in the editor and can choose Secret Storage. A first connection should show the expected server identity before file work.

```json
{"name":"Password login","host":"sftp.example.com","username":"site","remotePath":"/public"}
```

For a private key keep the key outside the workspace and enter its passphrase only at the prompt.

```json
{"name":"Key login","protocol":"sftp","host":"dev.example.com","username":"dev","privateKeyPath":"~/.ssh/site_ed25519","passphrase":true,"remotePath":"/site"}
```

For an SSH agent provide the socket available to this editor. This example uses a Unix socket. Use a supported named agent such as `pageant` on Windows when applicable. Enable keyboard-interactive authentication only if the host requests it. A first code prompt must be answered with the requested factor. Test from a clean editor session, verify the expected identity and reject unexpected challenges.

```json
{"name":"Interactive login","protocol":"sftp","host":"dev.example.com","username":"dev","agent":"/run/user/1000/ssh-agent.socket","interactiveAuth":true,"remotePath":"/site"}
```

## Jump host and separate roots

List the first SSH server on the connection, then each next server in route order. Give each hop an independently valid login. This example ends on the private host. Use credentials only the owner provides at login. Test each key, then check an existing file on the **last** host.

```json
{
  "name":"Jump to DEV",
  "protocol":"sftp",
  "host":"jump.example.com",
  "username":"jump-user",
  "hop":[{"host":"internal.example.com","port":22,"username":"site-user"}],
  "remotePath":"/public",
  "ssh":{"workingDirectory":"/home/site/public"}
}
```

Compare a harmless known file through the two services before the owner confirms the mapping. A wrong directory can mean a different site even with the same username. Do not bypass an SFTP jail by publishing over SSH.

## Several projects

Create the two local folders first. This example uses one independently selected DEV service and another connection with its own override. Replace the PROD address only after review. The profile label is separate from the owner-selected environment.

```json
[
  {
    "name":"Shop","context":"shop","host":"shop.example.com","username":"shop",
    "remotePath":"/public","defaultProfile":"DEV","uploadOnSave":false,
    "profiles":{"DEV":{"host":"dev.example.com"},"PROD":{"host":"prod.example.com"}}
  },
  {
    "name":"Catalog","context":"catalog","host":"catalog.example.com","username":"catalog",
    "remotePath":"/site","defaultProfile":"QA","profiles":{"QA":{"remotePath":"/qa"}}
  }
]
```

Select each root separately in a multi-root window. On a profile change, stay, finish accepted work or cancel the rest. Verify the neighbouring connection did not change. An agent should resolve the exact bucket, ID and current session for each batch. If two windows claim the same root, close the duplicate before acting. A moved folder needs [explicit reattachment](upgrade.md#moving-a-folder-or-losing-state).

To work without a local mirror beside Shop, add a **New Remote Connection** to the same folder and label it PROD. Keep Local on DEV. Give Remote its own tested SSH path, private staging directory and backup location. Before personal sign-in only the private working copies already on this computer should be available offline. Compare a Remote change against its server path and verify the same-named Local file stayed unchanged.

## Explicit publication with an agent

Use the [Local example](configuration.md#start-with-one-site). Keep watcher actions and Upload on Save off. For a trusted DEV account the owner can explicitly choose On Connect, allow the needed file actions and independently set **Full Access** in SSH Commands and on one database alias. A shell may reach writable credentials even if the database adapter is Read Only. Use separate limited accounts when this matters.

Ask the agent to upload a new dependency, wait for the full result, then update its caller and run a version-bound PHP syntax check. Resolve a conflict by [reviewing both sides](configuration.md#resolve-a-local-conflict). Check a database change in a new session. Confirm the application sees it before removing an old dependency. Disable both service permissions and verify an allowed file transfer still works.

## Remote control over publishing

Keep Manual for a project that should require a fresh grant. Choose On Connect for an already reviewed profile if access should be automatic on **personal sign-in**. A revoked grant needs an explicit new grant or connection. Neither option allows unattended Remote login. Choose a small read-only scope first. An agent attempting an edit should report the refusal and wait for you to update permissions.

Try Ctrl+S with **Save locally**. Verify the remote bytes stayed unchanged. Select **Save to server** if desired. Auto Save still writes only a local working copy. Press Ctrl+S in the focused writable Remote editor or choose **Save to Server** to publish. After any disconnection, inspect **Unpublished Changes**, reconnect and compare before sending. See [editing and drafts](remote-editor.md).

On a host without a usable private staging directory, the first replacement should stop. If the owner accepts the possibility of a partial live file, enable **Direct Overwrite** only on that profile. A verified safe replacement still has priority. An absent, changed or inaccessible original or failed required backup is never permission to fall back. Reconnect and verify any lost acknowledgement before considering another write.

## Text and binary files

Choose Windows-1251 as the connection's default encoding and override individual UTF-8 files with **Choose Remote File Encoding**. Try this on a DEV page containing the unique text `Старый заголовок`.

1. Give the agent [read and write access](project-access.md#profile-and-destination) to the page's folder. Even a preview needs write access. After a permission change, refresh capabilities and read the page again.
2. Check `encoding` and preview `remote_patch` with that exact fragment and `newText` set to `Новый заголовок`. Use a fresh request ID for the actual change and keep the same expected revision.
3. Read the published file again. Check the encoding, original line endings and unmodified text. For an exact byte check, call `remote_stat` with `hash` set to `true` and compare the SHA-256 with the expected Windows-1251 bytes, including any final newline.

Windows-1251 cannot represent an emoji. Keep the input, replace the character deliberately and compare again.

Use [manual byte transfers](manual-transfers.md) for a PDF. Replace the selected remote file from disk, drag a pair of images onto the target directory and review name collisions. Skip existing matches if you only want additions. Download the file to an unused path and compare the bytes. Do not send binary data through a text patch.

## Recovery, databases and tunnels

- For Local backups set a positive version count and an excluded folder. To use server storage, verify a private directory with the host and confirm it for the selected profile. Remove a disposable file only after enabling delete backups. Reconnect to its original profile and find it in **Find Deleted Files in Backups**. Confirm that a same-named file in another profile is not a match. Keep old unassigned copies for manual review.
- Use [Activity History](recovery.md) to check a lost reply. The last 100 completed groups are shared across the profiles of one connection. Check every item in the affected group before marking it reviewed. Clearing completed groups keeps unfinished work. Clear closed, clean Remote files separately with **Clear Remote Cache** and verify drafts and backups remain.
- For an external database client follow the [DBeaver steps](ssh-tunnels.md). Choose port 0 on loopback. Verify the certificate at the actual database hostname when the second leg leaves the SSH host. Revoke AI and run a second read in the external client. Stop the tunnel and confirm the client disconnects.
- For an [adapter account](mysql.md), test a direct SELECT-only login before choosing Read Only. Choose Ask Every Time to review each query and transaction action. In Full Access use disposable rows, change two rows and verify a deliberate rollback in an independent query. A positive row count inside the transaction does not confirm COMMIT. Without forwarding, use the installed server CLI in a personal terminal or as a separately authorized SSH command with its own server login. The agent must not switch methods automatically.

## Bitrix deployment

For a reviewed Bitrix installation start with the [Bitrix exclusions](ignore-templates.md). Authorize only the needed theme, component or application folders, such as `local/templates/example` and `local/components/example`. Keep `bitrix/.settings.php`, `bitrix/php_interface/dbconn.php`, installation settings, runtime caches, logs, personal uploads, backups and secrets outside the agent's file scope. Work on a test environment first.

Publish dependencies before the PHP template that uses them. Check the exact published PHP version with `php.lint`. Verify the visible page, relevant form or component and its error logs using authorized tools. Use the application's own cache, event and indexing procedures. A database acknowledgement alone cannot establish that the updated content is visible to users.
