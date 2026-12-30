# Windows editor acceptance

Run the prepared copy on an isolated Windows test host. The scripts need the
repository, project dependencies, regular desktop installations of VS Code and
Cursor, Node.js, Windows PowerShell, UI Automation and a local filesystem.
The PowerShell steps build small local Win32 helpers in memory. Desktop creation
and access to the child application's own window must be available for the
Cursor visual and trust suites.

## Prepare a fresh run

Start at the repository root. Supply the actual VSIX path and its independently
recorded SHA-256. The optional fourth argument is the baseline 0.10.0 VSIX path.
These five suites use the candidate only.

    node test/rc/managed/prepare.cjs qa-example <path-to-1.0.0.vsix> <SHA256>

Use the same run name for the media preparation described in
test/rc/managed/media/README.md. That step is needed only for T23. Change to
the new run directory before invoking controllers.

    Set-Location -LiteralPath '_debug/qa-example'

Preparation places the candidate at builds/rc/sftp-sync-ai-1.0.0.vsix.
Keep the controllers together at this depth. The runner resolves sibling
modules, the separate QA probe and the repository's loopback fixtures relative
to its own files. Do not run these scripts from the source directory.

## Scenarios

| Command from the prepared directory | What it checks | Additional setup |
| --- | --- | --- |
| node installed-roots-suite.js rc | Workspace Trust, Local hooks, access settings, multiple folders, stale URIs and host restarts in both editors | None. The runner starts private loopback FTP fixtures. |
| node installed-switch-windows.js rc | Two independent VS Code windows writing to one test endpoint, then stopping separately | None. The test FTP fixture deliberately holds its replies. |
| node installed-cursor-ui.js rc cursor | Themes, keyboard, narrow sidebar, consent, expiry, cancellation and revocation | Private synthetic bench and the Windows desktop isolation preflight |
| node installed-vscode-ui.js rc vscode | Project selection, keyboard focus, separate Local and Remote menus, notification counts, approval and revocation | Synthetic stage4 SSH service. The runner creates a private loopback FTP fixture for Local. |
| node installed-manual.js rc vscode | Scenario B with a PDF, images, Windows-1251, downloads and keyboard review | Private synthetic bench |
| node installed-manual-media.js rc vscode corpus1 | Eleven file types, replacements, backup digests, in-flight cancellation, memory and MCP restrictions | Private synthetic bench and the generated corpus |

The bench is the test environment configured by the adjacent netlab helpers.
It must use the generated lab credentials and a loopback endpoint. Never point
it at a live server. The first two suites need no running SSH or database
service. For Cursor isolation preflight, use the following command.

    node installed-cursor-ui.js rc cursor --check

Read cursorqa/README.md for the two-window emergency scope check,
rootsqa/README.md for the four trust and folder scenarios and
mediaqa/README.md for T23 verification. A separate QA extension observes the
editor through the supported API. It is installed only with temporary
user-data, extension, home and workspace directories.

The VS Code interface test uses two fresh profiles and a unique PHP file in
stage4. The seed profile publishes through the installed extension. In the
second window, a passive observer counts workbench toasts, quick inputs and
dialogs during specific operations. Successful manual transfers with
notifications on and off serve as controls. The test compares page reads,
background saves and watcher events with Activity records and confirmed
file contents. It checks keyboard selection, accessible labels and the
rendered bounds of the project name prefix, access state and document status.
Inspect the captured menus and error action alongside these measurements.

## Isolation and results

The shared harness owns editor processes and their local automation sessions.
The hidden Cursor route accepts windows matching the child process, profile,
launch arguments and exact title. The private desktop route additionally checks
the session UUID and both window and controller desktops. Only that route can
render and resize the test window. It never switches the input desktop or uses
the system clipboard. Protected input is supplied privately to the matching
password field.

Each controller prints its run identifier. Results are in evidence except for
the two-window FTP control, which uses filelab/switch-windows-<id>.json.
Keep profiles, fixture secrets, temporary test clients and dependency folders
private. Use only the redacted reports and the screenshots named by those
reports for acceptance evidence. Review the images visually before sharing.
