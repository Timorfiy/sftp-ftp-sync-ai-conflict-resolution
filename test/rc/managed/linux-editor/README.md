# Isolated Linux desktop acceptance

This controller tests an existing universal SFTP Sync AI 1.0.0 VSIX against Microsoft VS Code Desktop 1.104.0 for Linux x64. Keep these files together in the repository. The controller reuses the repository's RC archive helpers, VSIX probe shell, workbench controls and text-only MCP response decoder.

## Requirements and invocation

Use the project dependencies installed with `npm ci`, a recent Node.js host with npm, and the local Docker Desktop `desktop-linux` context with `node:22-bookworm-slim` already present. The image ID is recorded for each job. The controller does not pull or alter the image. Choose a separate scratch directory outside the source and build directories.

From the repository root in PowerShell, substitute the exact archive and previously recorded SHA-256 for the candidate.

```powershell
$vsix = '_debug/builds/rc1/sftp-sync-ai-1.0.0.vsix'
$sha = (Get-Content '_debug/builds/rc1/sha256.txt' -Raw).Trim()
$scratch = '_debug/linux-editor'
node test/rc/managed/linux-editor/run.cjs $vsix $sha $scratch --fetch
$LASTEXITCODE
```

Use `--fetch` for the first run. Omit it to require the verified cache. Missing or corrupt inputs fail the run. Use a fresh scratch directory when refreshing Debian indexes.

| Exit | Meaning |
|---|---|
| 0 | Desktop activation, live MCP discovery and the two-session SecretStorage probe completed. |
| 1 | Setup or an assertion failed. Inspect the reported phase. |
| 2 | Electron could not initialize its sandbox. Check the completed stages in editor.json. The desktop activation, VS Code SecretStorage and live MCP registration remain **unverified**. |

## What the stages verify

1. The controller obtains the [Microsoft archive](https://update.code.visualstudio.com/1.104.0/linux-x64/stable) and checks its SHA-256, size and release header. The host can fetch the [Debian bookworm main index](https://deb.debian.org/debian/dists/bookworm/) and matching package archives. APT authenticates the local copy of the signed index with the Debian keyring from the base image. Each selected archive must match the signed index. Package extraction uses dpkg-deb and runs no maintainer scripts.
2. Jobs use disposable non-root containers with no published ports, network interfaces other than loopback, host mounts, Docker socket or added capabilities. Privilege elevation is disabled. Libraries and the test desktop live in the container's temporary home. Xvfb requires the official Debian xkbcomp binary at an absolute path. Only that ordinary executable is copied to `/usr/bin` in the stopped container's writable layer. It is checked against the verified package before Xvfb starts.
3. The [desktop CLI](https://code.visualstudio.com/docs/configure/command-line) installs the submitted VSIX and a separate test extension into an empty profile. It lists installed extensions. The controller compares every installed product file with the archive, allowing only editor installation metadata in the manifest. The official MCP SDK runs the installed launcher with Node and again through the editor's Electron executable in Node mode. It checks the tool list, every documentation topic and page against the installed files, and the empty-registry refusal. Provider contributions and command counts from the manifest are recorded separately from live editor observations.
4. The test starts [Xvfb](https://code.visualstudio.com/api/working-with-extensions/continuous-integration), a private D-Bus session and a temporary [Secret Service keyring](https://code.visualstudio.com/docs/configure/settings-sync). A synthetic value is stored, retrieved and removed with secret-tool. This confirms the OS service independently of VS Code. The desktop is launched with audio muted and its existing sandbox protections. A successful workbench run checks workspace trust, product activation, commands, MCP tools, help and restoration and removal of a synthetic SecretStorage entry after a restart.
5. Each job is checked by name, ID and label before removal. Find the printed result under `proof/<run>/editor.json` and isolation metadata under `proof/<run>/container.json`. Dependency resolution has its own `packages.json`. Keep the scratch directory and all downloaded or generated files outside the product and source control.

The [Linux sandbox requirements](https://code.visualstudio.com/docs/setup/portable) can prevent Electron from starting in a restricted container. The controller retains the block and the earlier evidence. Do not weaken the host or container security policy to obtain a passing result. This check is separate from tests of the extension on an installed Linux desktop with a normal user session.
