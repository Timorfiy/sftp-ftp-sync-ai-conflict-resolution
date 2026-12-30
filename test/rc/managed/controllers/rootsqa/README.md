# Installed editor tests for T16 and T57

Run from the prepared run directory on the isolated Windows test host. The stage must already contain a local universal candidate under builds/<stage>. The runner creates its own FTP fixtures on ephemeral loopback ports. No network service needs to be started.

    node installed-roots-suite.js rc

The suite runs one scenario at a time, in separate concurrent VS Code and Cursor profiles. The first output line names the aggregate JSON in evidence. The child report names follow as each scenario finishes. The suite validates eight reports, the VSIX SHA-256, editor state, host changes, transfer counts, commands and every listed PNG digest. A failed or partial run sets a nonzero exit code. For a single case, the last two arguments specify the editor (vscode or cursor) and scenario (disabled, trust, hooks or multi).

    node installed-roots.js rc cursor multi

To recheck selected evidence, append --verify and eight exact report names without .json to the suite command. It accepts one run of each scenario per editor, all from the same package and stage. Never mix results from different archives.

## What was observed

* **disabled** disables Workspace Trust in the disposable **User** profile only. The test records the actual isTrusted API value and effective trust setting independently. Saving, a watcher event and programmatic Upload File and Connect Project calls must open no connections and start no local hook.
* **trust** first declines the workspace trust prompt. It uses the editor's visible Workspace Trust page for Trust, Don't Trust and Trust again. Cursor may also show Trust Folder & Continue. No trust store is written by the test. The external MCP **User** and workspace settings are changed independently via the public editor configuration API. A project-only true must grant nothing. Disabling the setting in either place must close external access for the existing stdio client. The programmatic Grant action is first cancelled, and only the later explicit confirmation can activate access. After loss and return of trust, the old session must remain unusable.
* **hooks** enables Full Access for SSH in the isolated editor. File access is authorized separately. The installed extension runs an approved synthetic local hook that writes a one-letter marker to the test profile. The test checks reuse, a changed script, a changed hook command and a script changed while the consent dialog is open. The System SSH confirmation shows two different options. Both are dismissed with Cancel before execution. No SSH process or connection is requested from a transport. This does not test the separate server-side approval of SSH programs.
* **multi** uses the actual updateWorkspaceFolders API. It adds two roots, reorders them, corrupts and repairs a configuration outside the editor, changes another connection's port, removes a non-primary and then the primary folder, explicitly restarts the Extension Host and finally declines trust for a new folder. It compares the tree, direct URI commands, diagnostic counts, arbitrary saved file bytes on independent FTP fixtures, watcher events, the persistent external MCP client and a root-pinned client. The editor window and the Extension Host have separate process IDs.

Both tested editors expose the Workspace Trust API. The unavailable-API path is a separate unit test. The profile and probe contain confidential test credentials. Share only the summary, the referenced redacted child JSON files and the PNGs listed by each report, under profiles/<session>.
