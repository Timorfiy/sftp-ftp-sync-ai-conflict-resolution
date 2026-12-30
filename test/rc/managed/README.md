# Reproduce the 1.0.0 acceptance checks

Use a Windows x64 test host with PowerShell 7.2+, Node.js 24 and npm, Git for Windows, OpenSSL and the local Docker Desktop Linux engine. Install the repository dependencies on the test host. The two desktop applications are expected under the per-user Programs directory. No command in this guide updates an existing editor profile or publishes a package. Only use synthetic lab data.

The [SSH and MySQL lab](../../acceptance/managedSshLab/README.md) creates separate OpenSSH endpoints, non-root site accounts, a relay on IPv4 loopback, MySQL 8.4 with independent roles, a CA, disposable keys and test schemas. The storage and failure tests deliberately interrupt transfers, crash their own test editor process or delay responses. Run them with the controller and unmodified VSIX described below. Keep all profiles, logs, controller ports and private fixture files inside the test environment.

## Build and inspect

Start from an audited, clean local commit, with the original 0.10.0 VSIX outside Git. Run from the repository root. Choose a new build name for every attempt. The following example includes the live protocol lab. Without `-Network`, the integration suites requiring those fixtures are skipped.

```powershell
pwsh -NoLogo -NoProfile -File test/rc/managed/build.ps1 -Stage rc1 -Network
if ($LASTEXITCODE) { throw 'Inspect the build evidence before proceeding.' }
$build = '_debug/builds/rc1'
$hash = (Get-Content (Join-Path $build 'sha256.txt') -Raw).Trim()
$archive = Join-Path $build 'sftp-sync-ai-1.0.0.vsix'
```

The build makes a source-only copy, records source SHA-256 values, uses a disposable home and runs `npm ci`, lint, `tsc --noEmit`, Jest in band, FTP, SFTP, packaging and inspection. `commands.json` records each exit code and elapsed time. The lab started by the build is stopped in its cleanup. Keep `snapshot.json`, `commands.json` and `sha256.txt`. Inspect the eight private logs locally and keep a redacted summary. A skipped case needs its own result. Timing and coverage from a different archive cannot qualify this one.

To run the optional real-media subset in the build, generate the [corpus](media/README.md) first under a separate scratch path, then pass `-Media _debug/<scratch>/mediaqa/corpus1/original`. Leave the input VSIX and the logged build unchanged throughout qualification.

## Prepare a separate installed run

When testing an existing archive, set `$archive` and `$hash` to the already verified file and its independently recorded digest. The optional fourth argument supplies a different **path** to the exact 0.10.0 reference. Its identity and checksum are fixed in the controller.

```powershell
$run = 'qa-example'
node test/rc/managed/prepare.cjs $run $archive $hash
if ($LASTEXITCODE) { throw 'Preparation failed.' }
$test = (Resolve-Path "_debug/$run").Path
$env:OPENSSL_BIN = 'C:\Program Files\Git\usr\bin\openssl.exe'
$env:SSH_AUTH_SOCK = $env:SSH_AGENT_PID = $null
$env:SFTP_SYNC_TEST_LAB = Join-Path $test 'netlab/private'
node test/acceptance/managedSshLab/run.js up
if ($LASTEXITCODE) { throw 'No synthetic network lab.' }
pwsh -NoProfile -File (Join-Path $test 'dbclient/prepare.ps1') -Fetch
if ($LASTEXITCODE) { throw 'No verified DBeaver environment.' }
```

Prepare the [media corpus](media/README.md) under the same run name for file-transfer checks. The [DBeaver instructions](controllers/dbclient/README.md) explain dependency verification and the headless JDBC session. Runtime downloads stay outside version control. The [Windows UI guide](controllers/README-windows.md) covers the test-only probe, private desktop, scoped renderer actions, screen captures and platform limitations.

Run the commands below from `$test`. Do not copy controller files into a live profile or execute them directly out of the sources in `controllers`. `prepare.cjs` copies only tracked controller inputs into a new directory, checks both VSIX files and extracts the packaged server and guides for the separate protocol tests. The stage name `rc` in that directory always identifies the pinned archive in `qualification.json`.

```powershell
Push-Location -LiteralPath $test
try {
    foreach ($editor in 'vscode','cursor') {
        node stage-run.js rc $editor
        if ($LASTEXITCODE) { throw "Editor preflight failed in $editor." }
        node installed-upgrade.js rc $editor
        if ($LASTEXITCODE) { throw "Upgrade failed in $editor." }
        node installed-mcp.js rc $editor
        if ($LASTEXITCODE) { throw "MCP failed in $editor." }
    }
} finally {
    Pop-Location
}
```

Check each exit code, the corresponding file in `evidence` or `filelab`, the installed file count, isolation flags and the digest. A controller failure is not a successful check. The installed-file verifier compares each archive entry and removes only the editor-added package metadata from the manifest comparison. Some scripts emit a separate report per subprocess. Use the same literal stage and a fresh profile for every test.

| Command from the prepared directory | Coverage |
|---|---|
| `node baseline-run.js vscode base-vscode-1` | Original package, profiles, two SDK clients, 15 tool schemas and transfer costs. Repeat with `cursor` and a new label. |
| `node two-windows.js vscode` | Baseline workspace selection and secret scope within a disposable profile. |
| `node stage-run.js rc vscode` | First upload, watcher, emergency stop, restart and no replay. |
| `node installed-upgrade.js rc vscode` | Actual upgrade, rollback, protection against a previous process, reader and conflict. |
| `node installed-saved-login.js rc vscode` | Save an ephemeral password in 0.10.0, reopen, upgrade and roll back using only the original endpoint. Repeat with the last argument `sftp` for the extra partial SSH configuration check. |
| `node installed-download-open.js rc vscode` | Open seven Local files on four loopback servers. Verify Off, On, Confirm with both choices, an independent edit during the question and disconnected Manual. Check the card details, RETR counts, disk bytes and Open history. |
| `node installed-profiles.js rc vscode update` | First destinations, two default profiles, confirmation and persisted choice. Also run without `update`. |
| `node installed-equal-context.js rc vscode` | Equal Local contexts, independent automatic events and scoped MCP selection. Verify recovery after removing one match. |
| `node installed-watcher.js rc vscode enabled` | Rename, missing source, occupied destination, lost reply and explicit stop. Repeat with `false`, `null` and `other`. |
| `node installed-boundaries.js rc vscode` | Watcher deletion versus recreation, nested services, ignore-file ownership, name changes and a missing last profile. |
| `node installed-local-selection.js rc vscode` | Start typing in a real local document while the approved pre-upload hook waits. Inspect unsaved text, disk, server and the next multi-selection. |
| `node installed-list.js rc vscode` | Browse back to a second Local service with the same root. Check all three List commands and an explicit project upload. Repeat with the last argument `root` for cancellation on an unnamed relative root and a personal file choice after AI revocation. |
| `node installed-mcp.js rc vscode` | Registration, two external clients, result ownership after a client restart, deduplication, output and revocation. VS Code also invokes the built-in provider against an external client's operation. |
| `node installed-ssh.js rc vscode full` | Real SSH, terminal selection, file transfer, diagnostics. Repeat with `noSftp`. |
| `node installed-route.js rc vscode` | Two loopback SSH test servers. Change each host key separately, restore it, then edit the alias configuration while connected. Verify server counters and old access. |
| `node installed-remote.js rc vscode` | First remote connection, manual login, owner actions, managed file access and publication. |
| `node installed-dual-remote.js rc vscode` | Two sites and one relative filename, distinct save policies, remapped Ctrl+S, metadata-only access, database and old conflict, closed offline drafts and explicit reconnect. |
| `node installed-neighbour.js rc vscode` | A working Remote copy alongside enabled Local events. Verify no mirror, no background Local connection and two explicit positive controls for the same relative path. |
| `node remote-editor-run.js rc vscode` | UTF-8, BOM, Windows-1251, formatting, mixed line endings, new input, hot exit and restored working files. |
| `node installed-db.js rc vscode` | Database-only access and denial, interactive transactions, actual SQL effects, CLI and DBeaver. Cursor exercises the built-in adapter subset. |
| `node installed-storage.js rc vscode` | Separate markers, observed extension and editor writes, server reads, restart, failure injection, cleanup and no mirror. Run `node storageqa/verify.js <vscode.json> <cursor.json>` with the two storage result basenames. |
| `node installed-measure.js rc vscode` | Same five 20-sample FTP series as 0.10.0. Compare cold/warm median, p95, first response, bytes, reads, requests and both process peaks. |

Repeat the above candidate commands with `cursor` except when a row explicitly identifies a single editor. Run the following in their designated editor.

| Command | Coverage |
|---|---|
| `node installed-a.js rc vscode` | A, actual upgrade, Local, conflict, verification, SSH, SQL and withdrawal. |
| `node installed-b.js rc vscode` | B, empty workspace, withheld access, remote publication, replay of a partial batch, consent, two terminals and a tunnel during revocation for two clients, draft recovery. |
| `node installed-terminal-paths.js rc vscode` | Local and Remote Explorer folders, palette, independent terminals, actual shell directories, owner warnings and unavailable folders on OpenSSH. |
| `node installed-cli.js rc vscode noForward` | Blocked adapter, separate explicit SSH invocation with the server fixture's restricted CLI login and a personal interactive terminal query. |
| `node installed-manual.js rc vscode` and `node installed-manual-media.js rc vscode corpus1` | B, file dialogs, drag-and-drop payload, backup, downloads, encodings and interrupted download. |
| `node mediaqa/delete-check.js rc corpus1` | FTP and SFTP binary deletion coverage with generated originals. |
| `node installed-duration.js rc vscode cycles` | 50 real open and close cycles. |
| `node installed-duration.js rc vscode day` | C, 8 hours and 90 seconds of real operation, two sites, two clients, terminals, database, tunnel, profile switch and revocation. `pilot` and `cycle-pilot` exercise the controller only. |
| `node installed-lifecycle-crash.js rc` | Stops only the owned VS Code process after an FTP write and before the reply. Checks restart, SecretStorage and reconciliation. |
| `node installed-history.js rc vscode` and `node installed-history.js rc cursor` | 101 completed groups plus a conflict and two lost SDK responses. Each extension command creates one empty temporary directory outside the site in the disposable SSH container. Verify the counts before exit, after restart and after history cleanup and restart. |
| `node installed-tour.js rc vscode` | Editor screenshots, comparison, draft, verified publish and stopping a live operation in history. |
| `node installed-switch-dialog.js rc` and `node installed-switch-windows.js rc` | Three choices during a busy switch, two isolated windows and independent work. |
| `node installed-roots-suite.js rc` | Both editors with trust on, off, denied, changed hooks, root reordering and Extension Host restart. |
| `node installed-vscode-ui.js rc vscode` and `node installed-cursor-ui.js rc cursor` | Three themes per editor, narrow sidebar, keyboard, notifications, visible access and approval states. |

## Independent documentation reader

See the [reader protocol](controllers/reader.md). Keep the operator and reader separate. Record the reader's own effort, unexpected refusals, incorrect advice, calls, bytes, any editor confirmations and the verified server state. A scripted SDK walkthrough alone does not count as a fresh reader.

## Opt-in protocol measurements

Use a clean project test process in the source checkout. Keep `SFTP_SYNC_TEST_LAB` pointed to this run. Set `SFTP_TEST_SERVER` to the extracted `$test/builds/rc/source/dist/mcp-server.js`. Use an unused result file or prefix for every attempt. The Jest command for one case is `node --expose-gc node_modules/jest/bin/jest.js --runInBand --runTestsByPath test/acceptance/<suite>.spec.js`. Set only the environment switches for that row in a fresh process. Check the full assertions and the recorded SHA against the pinned archive.

| Suite | Extra environment and evidence |
|---|---|
| `networkLifecycle.timing`, `networkLifecycle.access`, `networkLifecycle.watcher`, `networkLifecycle.journal` | `SFTP_NETWORK_LONG=1` and `SFTP_NETWORK_REPORT` set to an unused path prefix. Includes TCP closure, disabled keepalive, changes by a separate local process and actual durable writes. |
| `networkLifecycle.pause` | `SFTP_NETWORK_PAUSE=1` in a dedicated process, plus `SFTP_NETWORK_REPORT`. A wall-clock process pause models resumption without suspending the machine. |
| `mysqlIdle` | `SFTP_SYNC_MYSQL_IDLE=1`. Wait the full transaction idle period. |
| `remoteFiles.publicOnly` | `SFTP_SYNC_PUBLIC_ONLY=1`. Separate disposable SFTP-only chroot. |
| `remoteFiles.performance` | `SFTP_SYNC_DIRECTORY_REPORT` set to a new JSON path. |
| `remoteMcp.openssh` | `SFTP_SYNC_TEXT_BENCH=full`. Keep `remote-text-measurements.json` from the lab. |
| `remoteTransfers.performance` | `SFTP_SYNC_TRANSFER_BENCH=full` and `SFTP_SYNC_TEST_WITHOUT_BACKUP` set to `0` and `1` in separate runs. Use the memory settings in the [transfer benchmark](../../acceptance/managedSshLab/README.md#manual-file-transfer-measurements). |
| `remoteArchiveSearch.performance` | `SFTP_ARCHIVE_SEARCH_REPORT` set to a fresh JSON path. Run search and archive separately using `-t 'skipped binary\|first two\|full result\|1,000'` and `-t 'finds one deleted'` with no smoke flag. |
| `sshTunnels.openssh` | `SFTP_SYNC_TUNNEL_REPORT` set to a new JSON path. |
| `backupMatrix.local`, `backupMatrix.documents` | `SFTP_BACKUP_MATRIX_WIRE` and `SFTP_BACKUP_MATRIX_DRAFT` set to distinct new JSON paths. |
| `generationMatrix.lifecycle`, `generationMatrix.locks`, `generationMatrix.switch` | `SFTP_GENERATION_REPORT` set to a new JSONL output path. |
| `manualProtection.ftp` | `SFTP_PROTECTION_REPORT` set to a new JSON path. Keeps command counts, synthetic mutation names and profile labels. |

Additional platform checks are in [Linux CLI and IPC](linux/README.md) and [Linux editor installation](linux-editor/README.md). macOS filesystem and editor evidence must come from macOS hardware. A universal archive is only one part of that check.

## Stop the lab

From the repository root after all editor, reader and endurance processes have exited, stop only this run's labelled fixtures.

```powershell
$env:SFTP_SYNC_TEST_LAB = Join-Path $test 'netlab/private'
node test/acceptance/managedSshLab/run.js down
if ($LASTEXITCODE) { throw 'Check this test environment for remaining listeners.' }
```

Check that the test processes and published listeners are gone. Review any retained working files and copy only sanitized evidence to the handoff. Dispose of personal test profiles and fixture secrets in accordance with the lab's storage policy. Do not include them in an issue, the VSIX or a report.
