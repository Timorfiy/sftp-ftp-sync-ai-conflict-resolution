# DBeaver Community for the managed tunnel tests

This Windows x64 controller starts a separate DBeaver CE process with its official headless test module, MySQL provider and JDBC session. It checks SQL results across AI access revocation and tunnel shutdown. It does not test the desktop GUI. The extension and its VSIX do not require these tools.

## Prepare a disposable run

Use PowerShell 7.2+, Node.js, a recent curl.exe and Git for Windows with GnuPG, or gpg.exe and gpgv.exe together on PATH. The official DBeaver ZIP provides Java 25. Never run the GUI launcher against a regular user profile.

Copy the controller tree into the isolated run directory first. Keep `dbclient` next to `netlab`, `installed-db.js` and `installed-duration.js`. For example, from the repository root, after staging the controllers under `_debug/qa-example`, run

```powershell
pwsh -NoLogo -NoProfile -File .\_debug\qa-example\dbclient\prepare.ps1 -Fetch
```

The first run downloads pinned inputs into this copy, verifies them, extracts the application, builds the headless module and the local probe, and performs two parallel offline starts. Omit `-Fetch` to reuse verified local downloads. Add `-VerifyOnly` to stop after verification and extraction. A checksum mismatch fails the run. Use a fresh run directory if an input is damaged. The source checkout contains no downloaded code or binaries. Keep downloads, compiled files, DBeaver data and test profiles outside source control and the VSIX.

The identity report is `proof/identity.json`. The two-start check writes `proof/offline.json`. Direct invocation of `node client.cjs` always selects the offline path. It loads the real MySQL driver, puts a throwaway marker into the transient connection settings and checks that the marker was absent from the profile after a normal exit. Neither of these offline checks loads the lab configuration or connects to a database.

## Inputs and verification

* [DBeaver CE 26.3.1 x64](https://dbeaver.io/files/26.3.1/dbeaver-ce-26.3.1-windows-x86_64.zip) is checked against its [published checksum](https://dbeaver.io/files/26.3.1/checksum/dbeaver-ce-26.3.1-windows-x86_64.zip.sha256) and a pinned SHA-256. Every installed file is compared with the ZIP. The DBeaver launcher must have valid DBeaver Corp Authenticode.
* The [headless module](https://github.com/dbeaver/dbeaver/tree/52a24547d728bea1eb6848795e796ed872a526f1/plugins/org.jkiss.dbeaver.headless) comes from the same release commit. Each of its five Java files and two plugin descriptors has a separate SHA-256 pin. [Eclipse ECJ 3.47.0](https://repo.maven.apache.org/maven2/org/eclipse/jdt/ecj/3.47.0/) is used only at build time. Its SHA-256 is pinned, and the published Maven SHA-1 is also checked.
* [MySQL Connector/J 26.10.0](https://repo.maven.apache.org/maven2/com/mysql/mysql-connector-j/26.10.0/) must match both its Maven SHA-256 and the JAR in the [Oracle distribution](https://cdn.mysql.com/Downloads/Connector-J/mysql-connector-j-26.10.0.zip). The distribution signature must validate with the pinned [MySQL Release Engineering key](https://repo.mysql.com/RPM-GPG-KEY-mysql-2025) and fingerprint `BCA43417C3B485DD128EC6D4B7B3B788A8D3785C`. GnuPG uses a local keyring inside this run.

## Online contract

Only the installed-editor scenarios should call `openThroughTunnel(port)`, after the operator starts the personal tunnel in SFTP Sync AI. The controller does not start a tunnel. It accepts a numeric port from 1024 to 65535. A process-local hosts file maps the lab certificate name `mysql.test` exclusively to 127.0.0.1. The connection uses the synthetic `reader` account in `synclab`, a lab-only trust store, TLS identity verification, and no automatic reconnection. The CA and password reach DBeaver through the private stdin pipe. Never put them into arguments or logs.

The promise resolves after checking the TLS cipher, database, connection ID and a result of 42. The returned object exposes `connectionId`, `history`, `select()`, `beginSleep()`, `expectInterrupted()`, `expectClosed()`, `quit()` and `terminate()`. A repeated select verifies the same session. After `beginSleep()` the caller independently confirms that MySQL is running the query before stopping the managed tunnel. The interruption check expects a connection SQLState within 12 seconds. Use `expectClosed()` for an idle tunnel shutdown. Always call `terminate()` in the scenario's cleanup.
