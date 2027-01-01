# Connection and work recipes

Start with a disposable site or a reviewed DEV profile. Replace example hosts, usernames, directories and key paths. The JSON belongs to **Local** `.vscode/sftp.json`. A Remote connection is entered through **Set Up Project Access**. Private permissions, fingerprints, passwords, execution approvals and direct-write decisions belong to the owner in the editor.

For manual setup, start with [one Local site](configuration.md#start-with-one-site) or [a Remote folder](remote-editor.md#first-connection). If you use an agent, [connect it first](mcp.md). Have it inspect `get_configuration_schema` and call `validate_configuration` with the proposed non-secret object before saving. For every recipe check the returned errors, warnings and unchecked dependencies. Keep a working configuration intact. Use **Test Connection**, then **Connect Project**, and check one file at the chosen destination. Verify the uploaded bytes independently before using real content.

## Choose a workflow

| What you want to do | Start here |
|---|---|
| Publish saves or generated files without AI | [Local automation](configuration.md#automatic-uploads-without-an-agent) |
| Have an agent publish a reviewed list | [Explicit batches](#explicit-publication-with-an-agent) |
| Review agent work or edit without a mirror | [Remote controls](#remote-control-over-publishing) and [drafts](remote-editor.md#first-connection) |
| Delegate a DEV task, with or without per-action approval | [Access choices](#delegate-a-dev-task) |
| Keep several sites and environments separate | [Shop and Catalog](#several-projects) |
| Check PHP, query MySQL or connect DBeaver | [SSH and database checks](#check-a-dev-service) |
| Recover after a conflict or interrupted change | [Recovery drill](#recover-a-test-file) |
| Deploy a Bitrix component | [Bitrix deployment](#bitrix-deployment) |

Replace the site, file names and scope in the prompts below. For a new Local configuration, try this before granting any server access.

> Prepare a Local SFTP configuration for Shop on dev.example.com, port 22, user shop, root /srv/www/shop. I will enter credentials in the editor. Keep transfers manual, enable conflict checks and local backups, and exclude private files. Check the existing project rules, use get_configuration_schema and validate_configuration, and show me the proposed diff and anything you could not verify. Do not save or connect.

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
    "conflictCheck":true,"ignore":[".git",".vscode",".env",".env.*","private/**"],
    "backup":{"enabled":true,"location":"local","versions":100,"onDelete":true},
    "remotePath":"/public","defaultProfile":"DEV","uploadOnSave":false,
    "profiles":{"DEV":{"host":"dev.example.com"},"PROD":{"host":"prod.example.com"}}
  },
  {
    "name":"Catalog","context":"catalog","host":"catalog.example.com","username":"catalog",
    "conflictCheck":true,"ignore":[".git",".vscode",".env",".env.*","private/**"],
    "backup":{"enabled":true,"location":"local","versions":100,"onDelete":true},
    "remotePath":"/site","defaultProfile":"QA","profiles":{"QA":{"remotePath":"/qa"}}
  }
]
```

1. Choose **SFTP: Set Profile** for Shop and select DEV. In **Project Settings** label the destination DEV. Confirm the host and folder before connecting. Repeat for Catalog and QA.
2. Upload one disposable file under `shop/` and another under `catalog/`. Check Activity and compare each file against its own service. In this example the files belong under `/public` and `/qa` respectively.
3. Before switching Shop to PROD, finish pending work. Check the actual host, set the environment to PROD and review permissions separately. Inspect Catalog again. It should still use QA. Do not send a test file to production.

Select each root separately in a multi-root window. On a profile change, stay, finish accepted work or cancel the rest. Verify the neighbouring connection did not change. An agent should resolve the exact bucket, ID and current session for each batch. If two windows claim the same root, close the duplicate before acting. A moved folder needs [explicit reattachment](upgrade.md#moving-a-folder-or-losing-state).

To work without a local mirror beside Shop, add a **New Remote Connection** to the same folder and label it PROD. Keep Local on DEV. Give Remote its own tested SSH path, private staging directory and backup location. Before personal sign-in only the private working copies already on this computer should be available offline. Compare a Remote change against its server path and verify the same-named Local file stayed unchanged.

## Explicit publication with an agent

1. Follow the [Local example](configuration.md#start-with-one-site). In DEV turn off watcher actions and Upload on Save. Grant **Read and Edit** only for `assets`. Keep SSH and database access disabled.
2. Create and save two approved CSS files in that folder. Review the diff before sending the prompt.
3. Check that Activity and the agent both report two successful uploads on the intended connection. [Compare each file](configuration.md#verify-a-local-upload). If one fails, verify both before deciding what remains. For dependent changes, publish and check dependencies in a separate batch first.

> Use SFTP Sync AI on Shop DEV only. Check the live folder, profile and permissions. Publish only assets/menu.css and assets/theme.css in one upload_files call. Wait for the final counts, report skipped files or conflicts and stop on an uncertain result. Do not sync the folder.

## Delegate a DEV task

**With approval.** Start with a Remote test connection, sign in, select **Manual** AI Access and **Choose Actions** with read and write on `pages`. Choose **Review Each Change**, apply the policy and grant access. For SSH or a database choose **Ask Every Time** separately if needed. Review the destination and exact change in the editor. Reject a first test, compare the unchanged server file and grant a new, revised request only when satisfied.

> On the Remote DEV site, read pages/hours.txt. Preview changing the single line Saturday 16:00 to Saturday 17:00. Show me the diff and wait for my decision. After approval, apply only that revision and read it back. Stop if the text changed.

**With Full Access.** Use a disposable DEV site, a restricted server account, a tested database alias and verified backups. In **Manage AI Permissions** choose **On Connect**, allow only the required file actions and folders and, for Remote, **Allow Changes in Selected Folders**. Explicitly choose **Full Access** in SSH Commands and on the test database alias only if both are needed. Connect personally. Remote always requires sign-in. These grants apply to all connected agents. The shell can reach anything the OS account can access.

> On the isolated Shop DEV site only, check capabilities, update pages/hours.txt from Saturday 16:00 to Saturday 17:00 if it matches exactly, read it back, check the PHP CLI version and run SELECT DATABASE(), 1 on the ShopTest alias. Report the file revision, exit status and schema. Stop on a mismatch. Do not change the database.

Check Activity, compare the new text and confirm the expected schema. **Revoke AI Access**, turn off unneeded policies and verify that the agent can no longer read the file. A later sign-in can reactivate On Connect. Use **Disabled** to prevent future grants.

## Check a DEV service

1. On a connected SSH site with PHP CLI, [verify the route](ssh.md#sign-in-and-test). Choose **Approved Actions** and approve `php.version` in **Manage SSH Actions**. Grant AI access. No file write permission is needed for this check.
2. Ask the agent to list the approved PHP actions, run `php.version`, wait for the command and read both streams. Expect exit code zero and the intended CLI version. Stop if unavailable. The web server may use a different PHP version.
3. For the [built-in MySQL adapter](mysql.md), use a separate SELECT-only account with **Read Only**. Test the alias, then ask for `SELECT DATABASE(), 1`. Confirm a single row containing your schema and 1. Follow [transaction and paging rules](mysql-driver.md) for larger tasks.
4. To work personally instead, [connect DBeaver](ssh-tunnels.md#connect-dbeaver). Use local port 0 and copy the assigned loopback address. Verify the schema, close the tunnel and confirm the client disconnects.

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

## Recover a test file

1. In a Local DEV project enable `conflictCheck` and local backups with positive retention. Upload a disposable text file and keep its original contents.
2. Have a second authorized editor change the same file through SFTP Sync AI. Edit your Local copy and upload. If a conflict appears, [open the diff](troubleshooting.md#conflicts), preserve both changes and review the merged file before publishing. Without a prompt, compare the actual server file before proceeding.
3. After a lost reply, check Activity History and compare the server with both versions. If the intended result is already there, stop. For a confirmed bad replacement, keep the current file, select the correct previous version in Backups and [restore it](recovery.md). If a backup is unavailable, compare your preserved original and review a new upload.
4. Compare the restored server text and reconcile your Local copy before enabling automatic uploads.

## Bitrix deployment

For a reviewed Bitrix installation start with the [Bitrix exclusions](ignore-templates.md). Authorize only the needed theme, component or application folders, such as `local/templates/example` and `local/components/example`. Keep `bitrix/.settings.php`, `bitrix/php_interface/dbconn.php`, installation settings, runtime caches, logs, personal uploads, backups and secrets outside the agent's file scope. Work on a test environment first.

1. For Local choose the Bitrix ignore template and the DEV profile. Disable watcher actions and Upload on Save. For Remote, configure **Exclusions** separately. The Local template does not populate them. Check the actual allowed folders in both cases.
2. Review a small CSS change in `local/templates/example/style.css` and the related `template.php` in a component folder. Publish and verify the CSS first. Publish the template only after its dependency is available. If permitted, check the published PHP file with `php.lint` using the confirmed upload operation ID and a verified shell mapping.
3. Verify the visible page, relevant form or component and its error logs using authorized tools. Use the application's own cache, event and indexing procedures. A database acknowledgement alone cannot establish that the updated content is visible to users.

> On Bitrix DEV, review the saved changes to local/templates/example/style.css and local/components/example/news/templates/list/template.php. Publish them through SFTP Sync AI in that order. Stop after any failed check. Report both Activity results and the PHP lint result if authorized. Leave production, caches and database records untouched.
