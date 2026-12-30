# Installed T23 run

The B controller is installed-manual.js. This separate controller uses a
different profile and remote directory prefix. Generate the local corpus using
test/rc/managed/media/README.md under the project root. Put both the virtual
environment and the generated corpus in this run's mediaqa directory. Then run
the commands below from the prepared run directory.

    node installed-manual-media.js rc vscode corpus1
    node mediaqa/verify.js <session>
    node mediaqa/delete-check.js rc corpus1

The first command prints a manual-media-* session name. The JSON file with that
name lives in evidence. The controller runs the verifier after closing the
profile. The second command rechecks it offline. The delete check writes a
separate report under mediaqa/binary-delete-*.
Its inputs include JPEG, PDF and WOFF2 from the corpus. It uses the two existing
loopback integration fixtures and the selected build's dist/mcp-server.js.

The installed test publishes the seed PDF through a Local VSIX, then works in an
empty Remote workspace. Use only the private OpenSSH bench defined by this
harness. Independent reads of test SHA-256 values use the fixture's sha256sum.
Writes go through the checked extension. The drag uses the actual VS Code tree
and a real renderer FileList sent by CDP, without acting on the Windows desktop.
The runner accepts only its own file dialogs. A mid-download cancellation waits
for a partially written staging file, then selects the progress notification's
Cancel button. The original local file must survive unchanged.

Working Set and Peak Working Set are OS measurements of the dedicated Extension
Host. The poller requests a 20 ms delay and records observed maximum sample gaps.
A sampled maximum is a lower bound. The lifetime peak includes startup. These are
not measurements of the renderer or server. Neither value should be substituted
for retained memory after a long run.

The offline verifier checks recorded server digests, downloaded and archived
bytes, journal counts, cancellations and digests of the listed screenshots.
Only the JSON receipt and its listed PNGs are suitable for inclusion in the
report. Test profiles, credentials and dependency directories stay private.
