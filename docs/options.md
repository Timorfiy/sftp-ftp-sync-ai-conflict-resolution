# Configuration options

Version 1.0.0 reads one Local connection object or a nonempty array from `.vscode/sftp.json`. Each connection has its own profiles. Start with [profile and route resolution](connection-settings.md#resolution-order). Choose a private [Remote connection](remote-editor.md) without a JSON mirror if you want to open files directly on the server.

These fields are owner-controlled public Local options. An agent can propose a non-secret change and validate it without connecting. A new template explicitly sets only the fields listed in the generated column or in its JSON. Other optional fields are absent. An omitted optional field without a default is inactive. The selected profile inherits the base unless otherwise specified. Review a new effective destination, hook, credential source or TLS setting before sending a file. A configuration reload can close the affected session. Use [Project Access](project-access.md) for all private decisions.

Start with the strict-JSON [Local walkthrough](configuration.md#start-with-one-site) or [connection recipes](recipes.md).
Do not put passwords, passphrases, private keys, or tokens in examples or a
committed workspace file.

## Generated values and omission behavior

**SFTP: Config** writes explicit safety values only for a new file. It never
rewrites an existing configuration.

| Setting | New generated file | If omitted by an existing file | Schema default |
| --- | --- | --- | --- |
| `protocol` | `"sftp"` | `"sftp"` | `"sftp"` |
| `port` | `22` | SFTP `22`; FTP `21` | protocol-specific |
| `remotePath` | `"/"` | `"./"` | `"./"` |
| `uploadOnSave` | `false` | `false` | `false` |
| `conflictCheck` | `true` | `false` | `false` |
| `downloadOnOpen` | omitted | `false` | `false` |
| `ignore` | explicit safety list | `[]` plus internal exclusions | `[]` |
| `watcher.*` | all disabled | watcher absent/disabled | disabled |
| `syncOption.*` | all `false` | absent/`false` | `false` |
| `backup.enabled` | `true` | `false` | `false` |
| `backup.location` | `"local"` | `"remote"` | `"remote"` |
| `backup.folder` | `".vscode/sftp-backup"` | same | same |
| `backup.versions` | `100` | `100` | `100` |
| `backup.onDelete` | `false` | `false` | `false` |
| `concurrency` | `4` | `4`; FTP is forced to `1` | `4` |
| `connectTimeout` | omitted | `10000` ms | `10000` |
| `keepalive` | omitted | SFTP `30000` ms; FTP disabled | protocol-specific |
| `secure` | FTP example `false` | `false` | `false` |

The generated ignore list is a template choice, not the runtime default.
`.vscode` and private conflict state are excluded internally even when
`ignore` is empty.

New configurations let you choose a [stack-specific ignore template](ignore-templates.md).
Use **SFTP: Apply Ignore Template** to add rules to an existing configuration.

## Common connection fields

| Property | Type | Behavior |
| --- | --- | --- |
| `name` | string | Optional display name. |
| `context` | string | Local path relative to the workspace root. Defaults to the workspace root. |
| `protocol` | `"sftp"` or `"ftp"` | Defaults to SFTP. |
| `host` | string | Required server hostname or IP address. |
| `port` | integer 1–65535 | Omission resolves to 22 for SFTP or 21 for FTP. |
| `username` | string | Required username. |
| `password` | string or `null` | Prefer omission/`null`; Secret Storage and prompting are used. |
| `remotePath` | string | Remote root. Runtime omission is `"./"`. |
| `connectTimeout` | non-negative integer | Connection timeout in milliseconds; default 10000. |
| `networkInterface` | string or `null` | Bind FTP or SFTP to a named IPv4 adapter; see [network interface selection](network-interface.md). |
| `remoteTimeOffsetInHours` | number | Remote time minus local time; default 0. |
| `concurrency` | positive integer | Default 4 for SFTP; FTP is serialized to 1. |
| `remote` | string | Optional reference to a `remotefs.remote` editor setting. |

`name` is not required by runtime validation. For an array of connections, the
configuration with the longest matching `context` handles a local path.

## SFTP

| Property | Type | Behavior |
| --- | --- | --- |
| `agent` | string or `null` | SSH agent socket or `"pageant"`. |
| `privateKeyPath` | string or `null` | Path to an SSH private key. |
| `passphrase` | string, `true`, or `null` | `true` requests a prompt if there is no saved passphrase. Prefer Secret Storage. |
| `interactiveAuth` | boolean or string array | Keyboard-interactive authentication. |
| `algorithms` | object | `ssh2` transport algorithm overrides. Omit unless required. |
| `sshConfigPath` | string | OpenSSH config path; the platform home-file path is used when omitted. |
| `sshCustomParams` | string | Extra shell parameters used only by **Open System SSH** after the owner's confirmation. |
| `hop` | object or object array | SSH connection chain. Each hop needs explicit usable authentication. |
| `limitOpenFilesOnRemote` | boolean or number | `false`/omitted disables; `true` uses 222; a number is clamped to at least 127. |
| `keepalive` | non-negative integer | Milliseconds. Omission uses 30000 for SFTP; `0` disables. |

SFTP host keys are scoped to workspace, host, and port. A changed key is
rejected. Verify the new fingerprint through a trusted channel before changing
the stored record.

## FTP and experimental FTPS

| Property | Type | Behavior |
| --- | --- | --- |
| `secure` | boolean, `"control"`, or `"implicit"` | `false` is plain FTP. `true` is explicit TLS. `"control"` currently maps to full explicit TLS. `"implicit"` selects implicit TLS. FTPS is experimental. |
| `secureOptions` | object or `null` | Verified TLS options only. See [certificate settings](connection-settings.md#settings-that-need-attention). |
| `passive` | boolean | Accepted compatibility property; the current client manages passive transfers internally. |
| `ftpKeepAliveInterval` | non-negative integer | FTP NOOP interval in milliseconds. Omit to use `keepalive`. An explicit `0` disables NOOP even with a positive `keepalive`. |
| `ftpReconnectAttempts` | non-negative integer | Retry count for safely restartable FTP transfers. Omission is `0`. |
| `keepalive` | non-negative integer | Used by FTP only when `ftpKeepAliveInterval` is omitted. Omission disables FTP keepalive. |

Plain FTP does not encrypt credentials or content. Secret Storage protects only
the locally retained credential.

## Transfer and conflict behavior

| Property | Type | Default |
| --- | --- | --- |
| `uploadOnSave` | boolean | `false` |
| `conflictCheck` | boolean | `false` when omitted; generated as `true` |
| `useTempFile` | boolean | `false` |
| `openSsh` | boolean | `false`. Compatibility field. Staged SFTP replacement always requires atomic rename support. |
| `downloadOnOpen` | boolean or `"confirm"` | `false` |
| `filePerm` | number | omitted |
| `dirPerm` | number | omitted |

`conflictCheck` compares server modification time at second precision and byte size against
the last observed baseline. It blocks when the remote changed, the baseline is
missing, or FTP cannot provide a safe timestamp. It is intentionally
incompatible with Local-to-Remote `syncOption.delete`.

For Local, `useTempFile: false` publishes directly. A transfer interruption can leave a partial server file. If you request a staged upload, choose a private location outside the site in **Project Settings → Private Staging Directory** on the same filesystem and verify its permissions. A failed safe rename never triggers removal of the original or automatic direct fallback. Direct Overwrite in a Remote profile cannot change this Local option. `filePerm` and `dirPerm` are numeric Unix permission digits such as `644` and `755`. Omission avoids forcing a new mode. Review ownership and ACL requirements with the host.

## Ignore and watcher

```json
{
  "ignore": [
    ".git",
    ".env",
    "*.log"
  ],
  "ignoreFile": ".gitignore",
  "watcher": {
    "files": "**/*",
    "autoUpload": false,
    "autoDelete": false,
    "autoRename": false
  }
}
```

`watcher.files` accepts a glob, `false` or `null`. With no glob, `autoUpload` and `autoDelete` have no matching file events. `autoDelete` can recursively remove server content. `autoRename` uses editor rename events. A command-line rename can produce separate filesystem events.

An enabled watcher can publish changes made by **any process**, including an agent whose MCP access is disabled. Save events have the same independence. Turn off `uploadOnSave` and all watcher actions when only explicit publication is wanted. Manual drops offline events. No queued event follows a profile change to another server.

## Sync options

```json
{
  "syncOption": {
    "delete": false,
    "skipCreate": false,
    "ignoreExisting": false,
    "update": false
  }
}
```

- `delete` removes destination-only items. Its direction depends on the sync
  command and it is not protected by `backup.onDelete`.
- `skipCreate` does not create destination items.
- `ignoreExisting` skips items already present at the destination.
- `update` replaces an existing destination only from a newer source.

Local-to-Remote sync always requires modal confirmation. Both Directions writes
both sides, compares modification times, and does not use `delete`.

Sync rechecks a selected file before replacing or deleting it. If the destination
appears or changes during the operation, review the affected entry in Activity
before trying again. File size and modification time cannot detect every edit.
External programs can also write after the last check. Sync is not an atomic
update of the whole folder.

Local downloads stop for unsaved editor changes. For a new name, the extension
uses a hard link to the completed temporary file in the same folder and removes
the temporary name. A filesystem that cannot create that link may refuse the
download. Use a local folder that supports hard links.

## Backups

```json
{
  "backup": {
    "enabled": true,
    "location": "local",
    "folder": ".vscode/sftp-backup",
    "versions": 100,
    "onDelete": false
  }
}
```

`versions` is a non-negative integer. Zero disables new recovery copies. A positive limit applies per file history. An active or unverified replacement can protect a recovery copy until its outcome is known. See [backup coverage](recovery.md#backups).

- Ordinary Local upload attempts text backups and can proceed with a warning on failure.
- Remote replacements with enabled positive retention and explicit deletions covered by `onDelete` require verified copies, including binary bytes.
- `syncOption.delete` and replacement of a local file by a download have no extension recovery promise.
- An omitted Local `backup.location` uses remote storage. A generated template and the initial Remote choice prefer local storage. A relative server folder in Local resolves from `remotePath`. Confirm a private server location before use. The backup folder is excluded from transfers and Remote Explorer.

## Remote Explorer

```json
{
  "remoteExplorer": {
    "filesExclude": [],
    "order": 0,
    "enableDragAndDrop": false
  }
}
```

Drag-and-drop performs server-side rename and refuses overwrite or
cross-configuration moves.

## Hooks

```json
{
  "hooks": {
    "preUpload": "npm.cmd test",
    "postUpload": "",
    "preDownload": "",
    "postDownload": "",
    "preSync": "",
    "postSync": ""
  }
}
```

Each non-empty value is a local shell command run from the workspace root with a
30-second timeout. The owner must approve executable settings independently. A changed program or unverifiable command may require a new decision. A failing pre-hook stops the operation; a failing post-hook
cannot undo completed work. Review hooks before using configuration from
another person or repository.

## Profiles

`profiles` contains named override objects and `defaultProfile` selects one.
Profiles inherit the top-level connection, then override specified values.
`ignore` is appended. Objects such as `watcher` are replaced as a whole. `ssh` merges by field and `hop` replaces the full chain. A new endpoint cannot inherit the old authentication. See [the full resolution order](connection-settings.md#resolution-order).

```json
{
  "name": "Site",
  "host": "sftp.example.com",
  "protocol": "sftp",
  "username": "deploy",
  "remotePath": "/var/www/site",
  "defaultProfile": "staging",
  "profiles": {
    "staging": {
      "host": "staging.example.com",
      "remotePath": "/var/www/staging"
    }
  }
}
```

## Security notes

- Prefer Secret Storage; saved credentials are scoped by workspace, transport,
  normalized host, effective port, username, and credential type.
- Never commit plaintext credentials, private keys, or tokens.
- Keep destructive watcher and sync deletion disabled until tested.
- The extension sends no telemetry.
- Conflict state is private from transfer and bounded as documented in
  [Recovery](recovery.md).

## Editor notifications

`sftp.notifications.showSuccess` is an editor setting, not a field in
`.vscode/sftp.json`. Its default is `true`. Set it to `false` to hide successful
manual-operation summaries. Automatic success is shown in Activity and the
status bar; errors and conflicts are still reported. All notifications use the
editor UI on Windows, Linux and macOS, without OS notification helper processes.
