# Linux acceptance on Docker Desktop

Run the five adjacent CommonJS files from a Windows host. The host needs Node.js with its bundled npm and the local Docker Desktop `desktop-linux` context. The image `node:22-bookworm-slim` must already be present. The runner records its image ID and never pulls or changes images.

## Run a candidate

Use the build directory for one version of SFTP Sync AI 1.0.0, its previously recorded VSIX SHA-256, and an isolated scratch folder outside that build. The build directory must contain `snapshot.json`, `source/` and `sftp-sync-ai-1.0.0.vsix`. The stage name in the snapshot matches the directory name. Its `paths` object maps slash-separated relative paths to SHA-256. The tree hash covers the sorted paths, each followed by a zero byte, its hex digest and a newline.

Example from the repository root in PowerShell.

```powershell
$build = '_debug/builds/rc1'
$sha = (Get-Content (Join-Path $build 'sha256.txt') -Raw).Trim()
$scratch = '_debug/linuxqa'
node test/rc/managed/linux/run.cjs $build $sha $scratch
if ($LASTEXITCODE -ne 0) { throw 'Linux acceptance failed. See the run report.' }
```

Replace the example build and digest for each candidate. Keep the scratch folder out of Git and the VSIX. Allow several minutes. Use the printed run ID to find `proof/<run>/summary.json` under the scratch folder. To check a completed run again, call `node test/rc/managed/linux/collect.cjs <path-to-proof-directory-for-that-run>`.

## Isolation and checks

* The host reads only manifest-listed source files, verifies each digest, and stages the candidate separately. It fetches missing Linux x64 package archives from HTTPS registry.npmjs.org only, rejects redirects, and checks each lockfile integrity value. Shared npm caches and host dependencies are excluded.
* The runner uses a fresh non-root Linux container with no mounts, ports, Docker socket or external networking. Docker copies input files into the stopped container before it starts. Installation uses the isolated offline cache. Tests communicate over loopback, Unix sockets and stdio with synthetic fixtures.
* The suite runs lint, TypeScript, Jest, the FTP and SFTP acceptance scripts, a separate real MCP SDK pass with the original VSIX server and launcher, Unix permission and revocation checks, compilation, packaging and inspection. The host side of the Linux MCP tests uses project code with an editor fixture. Installed desktop applications, SecretStorage, macOS and live OpenSSH or MySQL require separate runs.
* Every installed extension file is compared with the submitted VSIX. The runner verifies the root license, the JavaScript license and runtime notices against the Linux rebuild. Runtime notices must also match regeneration from the clean dependencies. It reports differences in generated JavaScript because Webpack module identifiers depend on the relative location of dependencies. Other file differences fail the check.
* The controller verifies the container ID, name and label before removal. The summary records the absence of that run's container. Inspect `container.json`, `run.json`, `socket.json`, `highlights.json` and the individual suite counts for the evidence behind the summary. Repeated protocol checks overlap with the full Jest run. The report retains explicit skips.

The scratch directory keeps dependency archives, staged inputs and evidence for reproducibility. Only this README and `run.cjs`, `prepare.cjs`, `linux.cjs`, `sockets.cjs` and `collect.cjs` are needed to move the runner.
