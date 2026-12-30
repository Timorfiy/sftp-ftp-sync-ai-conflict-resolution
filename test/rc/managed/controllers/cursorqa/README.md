# Cursor T59 verification

Run from the prepared run directory on the test host with the private synthetic
SSH service up and a checked VSIX in builds/<stage>. Use a fresh stage name
for every different archive. Do not copy the generated profile into a report.

    node installed-cursor-ui.js rc cursor
    node cursorqa/verify.js <session>

The launcher prints the name of the JSON result file, including the .json
suffix. Use its stem for <session>. The main run takes roughly eight minutes,
including a five-minute unanswered approval. Verification compares the installed
archive digest with the archive still in builds/<stage>, checks the PNG files
and validates the behavior recorded through the editor, MCP and local counters.

For a two-window scope check, run the main command first. After it records
"requested dark-expire", promptly start the following in a second terminal and
start the observer in a third one. Use the same build and distinct session IDs.

    node installed-cursor-ui.js rc cursor --neighbor
    node cursorqa/scope.js <main-session> <neighbor-session>
    node cursorqa/verify.js <neighbor-session>

The neighbor skips only the five-minute wait. Each editor is on a different
private desktop, owns a different profile and has its own probe and stdio client.
The observer reads only these two workers' result files. It requires a pending
approval and one active synthetic SSH socket in the first window before and after
the second window's emergency stop. Its own result is in evidence/cursor-ui-scope-*.

Use --check for a desktop isolation preflight or --notice to repeat the five
denied calls and the policy notice only. A complete run also verifies the notice.

## Evidence and boundaries

The only shareable artifacts are the redacted JSON records under evidence and
their listed PNG files in profiles/<session>. Every image comes from PrintWindow
on the owned Cursor HWND, after process, desktop, profile and window-title checks.
Inspect the actual PNGs to assess clipping, selection contrast, and visibility of
critical text. UI Automation labels alone do not establish visual legibility.
The controller never switches the input desktop, captures the display, reads the
clipboard or sends global keystrokes.

The probe adds only a Node socket counter restricted to the synthetic SSH port,
and discovery of two built-in editor layout commands. It does not patch the
product. The positive control requires an explicit, fingerprint-checked login.
The SSH request contains a harmless synthetic printf. No Run Once is selected.
The recorded journal checks verify the checksummed record layout, lack of
send markers and absence of the test command. Connections on other ports and
traffic originating in unrelated processes are outside this counter.
