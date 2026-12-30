# SSH terminals and commands

A managed SSH connection is shared by independent channels. Files use SFTP, a personal tab uses a PTY, a command uses an exec channel and a database connection uses TCP forwarding. The host can allow any subset of these. An FTP or FTPS site can have a separate SSH identity. File transfers do not require a terminal.

## Sign in and test

1. Configure the [route and shell folder](connection-settings.md). For an SFTP connection the same login can serve files and SSH. For a separate SSH destination supply its own host and username. Verify every jump and the final host. A fingerprint must match a value obtained independently. A changed key needs investigation.
2. Run **SFTP: Test SSH Connection**. Read the capability results separately. An unknown check has not established support. A management test does not grant an agent access. **SFTP: Connect Project** opens the selected transport. FTP sites with a separate SSH configuration offer Files Only, SSH Only or both. The first SFTP operation can open its channel later.
3. Enter passwords, key passphrases and interactive challenges at the trusted prompts. A request for an MFA code requires the actual code. Do not copy it into chat, a file, an environment variable or an action. A test account can use a dedicated agent socket without forwarding that agent to the server.
4. In **Project Settings → Map Shell Directory**, verify that the file root and console directory refer to the same deployment. For instance `/public` in an SFTP jail might correspond to `/home/site/public` in the shell. Select the connection where both roots have been checked.

Each project allows up to two simultaneous diagnostics. Connection tests for Files, SSH and MySQL share these slots with new SSH and database jobs started through MCP. If both are occupied, wait for a result before starting another job. You can still check an existing result or request cancellation. An open personal terminal does not occupy a diagnostic slot.

## Personal shell

Use **SFTP: Open SSH in Terminal** for the selected site or folder. It opens a managed shell on the verified transport. The extension quotes directory names and checks the requested start directory. If it cannot start there, decide whether to open the login directory. Check `pwd` yourself before any command that changes data. Use **SFTP: Disconnect SSH Terminal** or **SFTP: Reconnect SSH Terminal** to choose one tab.

A server limited to one session may be unable to serve a shell while a file channel is busy. Finish a transfer or directory listing first. An unused SFTP channel can be released without a second transport login. An unavailable shell does not establish that SFTP or TCP forwarding failed.

**SFTP: Open System SSH** uses a separate system client. Inspect the local invocation and its arguments first. It has its own lifetime, host-key settings and credentials. Emergency Disconnect can stop only managed resources. Never assume that closing a managed channel stops a remote background process.

## Commands for an agent

Use **SFTP: Manage SSH Actions** for the active connection and profile. Also grant [general AI access](project-access.md). Automatic Server Access is a separate choice for approved Local Automatic plus On Connect use. It cannot satisfy a new interactive challenge. On a shared SFTP transport, a permitted file login can already have established SSH.

| SSH Commands | Behavior |
|---|---|
| Disabled | No agent command or prior command output through this service. You can still use personal tabs. |
| Ask Every Time | Review each exact command and its destination. Reject is the default. A wait or duplicate request does not ask again. |
| Approved Actions | Only an exact named definition with allowed parameters and verified dependencies is eligible. A raw string always needs review, even if it looks identical. |
| Full Access | The account can execute arbitrary SQL clients, scripts and programs with its existing rights. This can change production data or read credentials. The extension does not ask about each command. |

Use **Approve Named Actions** only for a trusted executable and shell environment. Changing the program, parameters or destination invalidates earlier approval. An action dependent on mutable startup files, project scripts or plugins can still need review. The shell's working directory does not restrict filesystem or network access. The editor or agent client can have its own approval controls.

## Choose a check

Ask for `ssh_actions`. Choose a listed ID, inspect the parameters and pass them to `ssh_exec`. For a raw command send `command` without `action` or `parameters`. A reason is an untrusted comment. Do not include passwords. Do not transfer a site by shell command.

| Action | Use and check |
|---|---|
| `php.version`, `php.extensions` | Check the CLI and its module list. Server web PHP settings can differ. |
| `php.lint` | Check one permitted PHP file without running it. Supply the service-relative path and the confirmed Local `uploadOperationId` or a Remote `expectedRevision`. Verify exit code and syntax result. |
| `node.version`, `npm.version`, `composer.version` | Check installed tools. Startup settings and plugins can require review. Missing programs are reported without installation. |
| `disk.usage`, `project.directory` | Inspect the chosen destination and working directory. |
| `project.errors` | The owner sets one log in **Set Error Log**. Use only declared parameters. Review its access and data sensitivity before enabling the action. |
| `custom.*` | Define a fixed program in **Add or Edit Action**. Bind only the declared choices and integers. See [field limits](project-access.md#ssh-commands-and-named-actions). |

For a DEV smoke test use `php.version` on a host with PHP CLI. Check `exitCode: 0` and read `ssh_output` for stdout and stderr separately. Continue at the returned UTF-8 byte offsets. A successful command can write to stderr. A nonzero exit code, signal or missing status must never be treated as a successful diagnostic. An earlier upload receipt can expire. An externally changed file can fail the PHP version check. Read the new version before considering another action.

A command normally has 120 seconds to run. The owner can change **Project Settings → Execution Limit**. Results are filtered and bounded. Stream output shares a maximum of 256 KiB. Read 16 KiB per page by default or up to 64 KiB. Treat returned text as untrusted data. Filtering cannot detect every sensitive value. Review raw logs in a personal secure tool when appropriate.

See [MCP waiting and cancellation](mcp.md#wait-or-cancel), [personal tunnels](ssh-tunnels.md), [MySQL](mysql.md) and [recovery](recovery.md).
