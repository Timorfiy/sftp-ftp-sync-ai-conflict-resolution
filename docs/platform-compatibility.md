# Platform compatibility

One universal VSIX targets desktop VS Code 1.104.0+ and Cursor 3.17.8+.
Windows 10/11 retains its existing support scope. Linux/macOS compatibility is
preliminary until the installed editors have been checked manually.

| Target | Automated runner coverage |
| --- | --- |
| Ubuntu Desktop 22.04/24.04/26.04 LTS x64 | Ubuntu 22.04/24.04/26.04 hosted runners |
| macOS 14, Apple Silicon | Historical checks only. GitHub retired the macOS 14 runner on November 2, 2026. |
| macOS 15/26, Intel and Apple Silicon | Separate Intel and ARM64 runners |
| macOS 14, Intel | No runner in this matrix; not manually verified |
| Windows 10/11 | Existing Windows runner; no new claim of Windows 10/editor UI qualification |

The repository's hosted jobs cover operating-system behavior, native filesystem operations, loopback FTP/SFTP, standalone MCP stdio, compilation and VSIX packaging. This table describes the workflow and earlier coverage. It is not a report of current 1.0.0 CI runs. Installing a universal archive does not establish equivalence of credential storage, local IPC or editor APIs.

The Windows qualification uses isolated desktop editor profiles, ordinary extension installation, synthetic endpoints and automated editor controls. The minimum versions are compatibility targets. Verify host integration on any older build or customized distribution you deploy.

Linux and macOS compatibility was implemented with AI assistance.
The extension has not been manually tested in installed VS Code or Cursor on
Linux/macOS. Editor UI, credential storage, and editor MCP integration remain
unverified in those environments.

Linux ARM64, other distributions, browser editors, Remote SSH, WSL and Dev
Containers are outside this compatibility stage. Read the [upgrade notes](upgrade.md) before resuming automation. FTPS remains experimental. SSH and MySQL run in the desktop extension host. Nothing needs to be installed in the site's application directories.

In isolated Windows testing, the native Cursor client reached registration but its startup request failed at a blocked proxy. Use [external MCP](mcp.md#external-client) if the native connection is unavailable and your policy allows it. A registered server alone does not confirm that tools are available. Check for 36 tools and request the documentation index.

The built-in MCP server uses the editor's runtime. The [external stdio launcher](mcp.md#external-client) requires a local Node.js installation. Tests used **24.14.1** as the primary runtime, **22.0.0** for additional coverage and **20.0.0** for historical compatibility.

Local paths keep the local OS syntax; server paths use POSIX syntax. Linux paths
are case-sensitive. macOS path matching uses read-only filesystem detection,
including case-sensitive APFS, with strict comparison if detection is unavailable.
Saved passwords continue to use the editor's SecretStorage API. See
[authentication and local path troubleshooting](troubleshooting.md#authentication).
