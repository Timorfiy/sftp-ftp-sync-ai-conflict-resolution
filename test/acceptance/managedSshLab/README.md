# Local OpenSSH and MySQL acceptance lab

Use a local Linux Docker Engine, OpenSSL and an installed project dependency tree.
Windows uses the local Docker Desktop `desktop-linux` context. Linux and macOS use
`default`. The scripts reject TCP and remote SSH Docker contexts. On Windows,
if OpenSSL is not in PATH, set `OPENSSL_BIN` to the OpenSSL executable supplied
with Git for Windows.

From the repository root in PowerShell, with the local engine already running:

```powershell
$env:SSH_AUTH_SOCK = $null
$env:SSH_AGENT_PID = $null
$env:SFTP_SYNC_TEST_LAB = Join-Path ([IO.Path]::GetTempPath()) ("synclab-" + [guid]::NewGuid())
node test/acceptance/managedSshLab/run.js up
node node_modules/jest/bin/jest.js --runInBand --detectOpenHandles --runTestsByPath test/acceptance/managedSsh.openssh.spec.js test/acceptance/managedSsh.spec.js
node test/acceptance/managedSshLab/run.js down
```

Choose a **new** directory. Keep it private and outside version control.
The scripts generate disposable keys, a CA, passwords, a limited Linux login
and distinct MySQL accounts. The default `reader` has direct SELECT only.
`mixed` has an activatable write role. `callable` has access to a definer
procedure. Use `disposable` for DDL and `synclab` for transactional tests.
A separate TLS-only `cli_reader` is available only through the server fixture's
private CLI option file. It is not an adapter credential. The test executable
`/opt/ssa-audit` records a single line per invocation in a private UUID file
without retaining arguments. Recreate an older lab before running these tests.
A lab certificate lasts four days. Do not copy fixture credentials into
reports or install them in a regular editor profile.

Only the relay listens on the host's IPv4 loopback interface. Its destinations
are fixed. SSH and MySQL have no default network route. The database is
accessible inside SSH as `mysql.test:3306`. The alias `wrong.test` points
to the same server and must fail TLS name validation. The lab includes a
second SSH host without a database CLI. Test launchers can use `loadLab()`
for verified SSH settings and synthetic database options. Never print its
return value.

Run `down` even after failed tests. It removes only the named, labelled
containers, networks and lab image tags. Dispose of the private directory
after reviewing results. Keep only the redacted measurements. A run without
`SFTP_SYNC_TEST_LAB` skips the OpenSSH integration suite and does not qualify
as a real-server run.

## Manual file transfer measurements

Before `down`, keep the editor and server isolated and run the functional and
timed cases separately. The test drives the product SFTP writer, destination
checks, storage and transfer controller with modeled editor dialogs. It does
not qualify as an installed-editor or MCP run.

```powershell
node node_modules/jest/bin/jest.js --runInBand --detectOpenHandles --runTestsByPath test/acceptance/remoteTransfers.openssh.spec.js test/acceptance/remoteTransfers.spec.js
$env:SFTP_SYNC_TRANSFER_BENCH = 'full'
foreach ($condition in @('0', '1')) {
  $env:SFTP_SYNC_TEST_WITHOUT_BACKUP = $condition
  node --expose-gc --max-old-space-size=512 node_modules/jest/bin/jest.js --runInBand --runTestsByPath test/acceptance/remoteTransfers.performance.spec.js
}
$env:SFTP_SYNC_TRANSFER_BENCH = $null
$env:SFTP_SYNC_TEST_WITHOUT_BACKUP = $null
```

The two `transfer-measurements-*.json` files in the private lab directory cover
20 replacements and 20 downloads per size, with a warm SSH connection and no
artificial delay. Source files are generated in fixed chunks. After each
replacement the test checks the live SHA-256, the old copy when required and
the downloaded bytes. Those independent checks are outside the timed interval.
`firstProgressMs` measures time to the first payload progress callback.
`requests` counts public SFTP operations seen by the extension's adapter.
`rxBytes` and `txBytes` measure the encrypted TCP connection. Memory values
refer to the whole test process, including Jest. The retained memory check
uses the predeclared 128 MiB post-warmup budget. Use `smoke` instead of
`full` for one repetition per size during development.
