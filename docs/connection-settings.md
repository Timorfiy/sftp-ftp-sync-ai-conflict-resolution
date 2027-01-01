# Connection settings

Use a strict JSON object or a nonempty array in `.vscode/sftp.json` for Local files. Open **SFTP: Set Up Project Access** for a private Remote binding or to change who may connect. See [Project access settings](project-access.md) for private fields, [Configuration options](options.md) for the existing transfer settings, and the [JSON schema](../schema/config.schema.json) for editor completion.

## Choose a destination

Each object describes one connection. `context` selects its local directory within a workspace. The most specific matching Local context wins. An unresolved, disabled or ambiguous match does not hand its files to a parent connection. An empty workspace folder can hold a private Remote binding alongside an existing Local connection.

`defaultProfile` names a key in that connection’s `profiles` object. Omit it to start with the base configuration. A saved selection in the editor takes priority on later visits. A missing selected profile needs a decision. Profile names are case-sensitive. Changing a profile cannot change Local into Remote.

While the editor reloads a file with several Local connections, saves and watchers can continue for unchanged, independent folders. The extension checks this only for configurations up to 256 KiB. If it cannot establish a unique, unchanged match, automatic transfers pause during the reload. Check the affected files before resuming work.

The example uses a different path for the shell. Files still use SFTP. The developer can change the shell directory without changing the SSH identity.

```json
{
  "name": "Example Site",
  "protocol": "sftp",
  "host": "dev.example.com",
  "username": "developer",
  "remotePath": "/public_html",
  "ssh": { "workingDirectory": "/srv/example/public_html" },
  "uploadOnSave": false,
  "conflictCheck": true,
  "backup": { "enabled": true, "location": "local", "versions": 100 },
  "ignore": [".git", ".vscode", ".env", ".env.*", "private/**"],
  "defaultProfile": "DEV",
  "profiles": {
    "DEV": { "ignore": ["/scratch"] },
    "PROD": {
      "host": "prod.example.com",
      "ssh": { "workingDirectory": "/srv/production/public_html" }
    }
  }
}
```

A separate console is optional for FTP and FTPS. The example uses explicit TLS for files and port 22 for the shell.

```json
{
  "name": "Example Hosting",
  "protocol": "ftp",
  "secure": true,
  "host": "ftp.example.com",
  "port": 21,
  "username": "site-files",
  "remotePath": "/public_html",
  "ssh": {
    "host": "shell.example.com",
    "username": "site-console",
    "workingDirectory": "/home/site/public_html"
  }
}
```

## Resolution order

1. Start with one connection. Overlay the selected profile from that object only. Append `ignore` patterns. Replace existing nested options such as `watcher`, `backup` and `syncOption` as whole objects. Merge the new `ssh` object by field. A supplied `hop` replaces its entire chain. A new endpoint, route or identity cannot borrow authentication material from the previous one.
2. A `remote` string names a `remotefs.remote` editor setting for this workspace folder. It fills omitted fields after the profile overlay. `scheme` supplies `protocol`, and `rootPath` is ignored. A missing reference prevents this configuration from connecting. Reference values cannot change a field you supplied, including `false`, a supported `null` or zero.
3. For SFTP, a matching `Host` entry in `sshConfigPath` (normally `~/.ssh/config`) resolves an alias through `HostName`. `Port`, `User`, `IdentityFile`, `ConnectTimeout` and `ServerAliveInterval` fill omitted values. The last two use seconds in OpenSSH and convert once to milliseconds. The extension does not execute commands from this file. Supply any required jump route explicitly. Missing an explicitly selected SSH configuration is an error.
4. Apply omission defaults to the effective connection. SFTP uses port 22 and FTP uses 21, including implicit FTPS unless you supply a different port. Existing Local settings use a 10,000 ms connection timeout. `keepalive` defaults to 30,000 ms for SFTP and is off for FTP. An explicit `0` disables the respective timer. FTP uses one file operation at a time. See [generated values and omission behavior](options.md#generated-values-and-omission-behavior) for the exact template differences.
5. Check every effective profile and its transports before use. Changes to a destination, its authentication, TLS trust, route, mapped directory or execution settings invalidate the affected approvals. Correct a bad entry in place. The extension does not overwrite your JSON or send skipped work later.

## Optional SSH fields

All keys below belong under `ssh` in a Local connection or one of its profiles. Set them in JSON or change the corresponding private destination in project setup. A profile overrides only fields it includes. A confirmed private destination or shell mapping belongs to the selected connection and profile. Connection changes require a fresh session. A different shell directory requires a new mapping check before file diagnostics.

| Key | Type and behavior when omitted | Effect of an explicit value |
|---|---|---|
| `ssh` | Object. SFTP reuses its endpoint. FTP has no console by default. | Supply separate console details or override individual SFTP fields. No AI access is granted. |
| `ssh.host` | String. Inherit the effective SFTP host only for the same endpoint. | For a separate SSH destination supply both host and username. |
| `ssh.username` | String. Inherit the effective SFTP username only for the same endpoint. | A different user requires separate authentication. |
| `ssh.port` | Integer 1–65535. Inherit the same SFTP port or use 22 for separate SSH. | Changing the port changes the destination. An FTP port never supplies the console port. |
| `ssh.workingDirectory` | Absolute POSIX path. An absolute file root is the initial suggestion for a shared endpoint. | Set the shell path and confirm its mapping. The shell can have a different root. |
| `ssh.privateKeyPath` | Local path or `null`. Inherit only on the same endpoint. | Use an absolute path, `~/` or a path relative to the workspace. `null` clears the inherited key. Keep the passphrase in SecretStorage. |
| `ssh.agent` | String or `null`. Inherit only on the same endpoint. | Choose a local socket, `pageant` or an environment reference such as `$SSH_AUTH_SOCK`. `null` clears the agent. A missing requested variable prevents connection. |
| `ssh.connectTimeout` | Integer milliseconds ≥ 0. Inherit the same endpoint’s value or use 15,000 ms for a separate SSH destination. | Zero disables the network timeout. Interactive input has separate timing. |
| `ssh.keepalive` | Integer milliseconds ≥ 0. Inherit the same endpoint’s interval or use 30,000 ms. | Zero disables keepalive. |
| `ssh.networkInterface` | Adapter name or `null`. Inherit only on the same SFTP route. | Bind the first outgoing socket. `null` uses system routing. A missing selected adapter stops the connection. |
| `ssh.hop` | One node or an array of nodes. Inherit the route only for the same endpoint. | Supply the entire route. An empty array selects no onward nodes. Review each node’s credentials independently. |
| `ssh.interactiveAuth` | Boolean. Inherit the same endpoint’s setting or use `false`. | Enable keyboard-interactive prompts. Enter one-time codes in the editor. |

For a chain, configure the first SSH server on the connection and put subsequent servers in `hop`, in order. The last node is the destination. Give each node its own `host` and `username`, with optional `port` (22), `privateKeyPath`, `agent`, `interactiveAuth`, `connectTimeout` and `keepalive`. A key on an intermediate server cannot be read by a managed connection. Select local credentials. A route change requires a fresh trust and credential check. Access to a shell does not imply access to SFTP, command execution or forwarding.

## Settings that need attention

- With `watcher.files` set to `false`, `null` or omitted, `autoUpload` and `autoDelete` have no file events to process. Choose a glob to use them. `autoRename` is a separate editor action. File events can publish external edits even with AI access off.
- `backup.onDelete` needs enabled backups and a positive version count. Without both, it cannot preserve a deleted version.
- `openSsh` is a compatibility field. `useTempFile` selects staging. Replacing an existing SFTP file this way requires the server’s OpenSSH atomic rename extension regardless of the `openSsh` value.
- `secure: true` and `"control"` use explicit TLS for both FTP channels. `"implicit"` starts with TLS immediately. Plain FTP has no encryption. For a private CA, `secureOptions.ca` accepts a PEM string or an array of PEM strings. Omit it for system trust. `minVersion` and `maxVersion` may select TLS 1.2 or 1.3. Certificate verification is required. `rejectUnauthorized` can only be `true`. A supplied `servername` must match the configured host. Changing trust material requires review.
- Keep secrets out of configuration examples. Legacy Local password and passphrase fields remain sensitive. Set credentials in the editor. Do not copy passwords, one-time codes, agent socket names or key paths into an AI conversation.
- Change AI Access, SSH Commands, MySQL policies, file placement, encoding, direct overwrite and the Remote save action in the editor. A project property cannot grant Full Access. Hooks and `sshCustomParams` still need separate approval.

## Check without connecting

`get_configuration_schema` describes supported fields and defaults. Ask for a section such as `watcher`, `backup` or `ssh` and an optional `sftp` or `ftp` protocol. `validate_configuration` accepts a nonsecret object or array and an optional profile name. It reports errors, ineffective combinations and external dependencies that remain unchecked. It does not read an indicated file, resolve an environment variable, write settings, run a hook or connect. Check actual dependencies in the editor before using the connection.
