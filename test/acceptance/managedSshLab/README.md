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
