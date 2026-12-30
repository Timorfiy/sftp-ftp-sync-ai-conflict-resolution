#Requires -Version 7.2
# Run in a new "pwsh -NoProfile -File" process. The temporary HOME belongs
# solely to this invocation and is never applied to a working editor.
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9][a-z0-9-]{0,40}$')][string]$Stage,
    [switch]$Network,
    [string]$Media
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
Set-Location -LiteralPath $root
$build = Join-Path $root "_debug/builds/$Stage"
$source = Join-Path $build 'source'
$env:SSH_AUTH_SOCK = $env:SSH_AGENT_PID = $env:SSH_ASKPASS = $null
$env:VSCODE_IPC_HOOK_CLI = $env:SFTP_SYNC_AI_MCP_CONFIG = $null
$env:NODE_OPTIONS = $env:NODE_PATH = $null
Get-ChildItem Env: | Where-Object Name -Like 'SFTP_*' | ForEach-Object {
    [Environment]::SetEnvironmentVariable($_.Name,$null,'Process')
}
if ($Media) {
    $fixture = (Resolve-Path -LiteralPath $Media).Path
    if (!$fixture.StartsWith((Join-Path $root '_debug\'),[StringComparison]::OrdinalIgnoreCase) -or
        !(Test-Path -LiteralPath (Join-Path $fixture '../manifest.json'))) {
        throw 'Use an isolated generated corpus under _debug.'
    }
    $env:SFTP_TEST_BINARY_DIR = $fixture
}
& node test/rc/managed/snapshot.cjs $Stage
if ($LASTEXITCODE) { throw 'Source snapshot failed.' }
$profileDir = Join-Path $build 'home'
$testTemp = Join-Path $profileDir 'Temp'
$envBackup = @{}
$active = $false
$results = @()
try {
    if ($Network) {
        $env:SFTP_SYNC_TEST_LAB = Join-Path $build 'lab'
        $env:SFTP_SYNC_PUBLIC_ONLY = '1'
        $env:SFTP_GENERATION_REPORT = Join-Path $build 'generation.jsonl'
        $env:SFTP_PROTECTION_REPORT = Join-Path $build 'manual-file-commands.json'
        $env:SFTP_BACKUP_MATRIX_DRAFT = Join-Path $build 'backup-drafts.json'
        $env:SFTP_BACKUP_MATRIX_WIRE = Join-Path $build 'backup-wire.json'
        $env:SFTP_SYNC_TUNNEL_REPORT = Join-Path $build 'tunnels.json'
        if (!$env:OPENSSL_BIN -and (Test-Path 'C:\Program Files\Git\usr\bin\openssl.exe')) {
            $env:OPENSSL_BIN = 'C:\Program Files\Git\usr\bin\openssl.exe'
        }
        & node test/acceptance/managedSshLab/run.js up
        if ($LASTEXITCODE) { throw 'Isolated protocol fixtures unavailable.' }
        $active = $true
    }
    $variables = @{
        HOME=$profileDir
        USERPROFILE=$profileDir
        HOMEDRIVE=$profileDir.Substring(0,2)
        HOMEPATH=$profileDir.Substring(2)
        APPDATA=(Join-Path $profileDir 'Roaming')
        LOCALAPPDATA=(Join-Path $profileDir 'Local')
        TEMP=$testTemp
        TMP=$testTemp
        TMPDIR=$testTemp
        NPM_CONFIG_USERCONFIG=(Join-Path $profileDir '.npmrc')
        NPM_CONFIG_CACHE=(Join-Path $profileDir 'npm-cache')
        GIT_CONFIG_GLOBAL=(Join-Path $profileDir '.gitconfig')
        GIT_CONFIG_NOSYSTEM='1'
        GIT_TERMINAL_PROMPT='0'
    }
    foreach ($key in $variables.Keys) {
        $envBackup[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
        [Environment]::SetEnvironmentVariable($key,$variables[$key],'Process')
    }
    foreach ($folder in @($env:APPDATA,$env:LOCALAPPDATA,$testTemp,(Join-Path $profileDir '.ssh'))) {
        New-Item -ItemType Directory -Path $folder | Out-Null
    }
    Set-Location -LiteralPath $source
    $steps = @(
        'npm ci'
        'npm run lint'
        'node node_modules/typescript/bin/tsc --noEmit'
        'npm test -- --runInBand'
        'npm run test:acceptance:ftp'
        'npm run test:acceptance:sftp'
        'npm run package'
        'npm run package:inspect'
    )
    foreach ($step in $steps) {
        $parts = $step.Split(' ')
        $program = $parts[0]
        $arguments = $parts[1..($parts.Length-1)]
        $start = [DateTime]::UtcNow
        $log = Join-Path $build ('task'+($results.Count+1)+'.log')
        Write-Output ($start.ToString('o')+' '+$step)
        & $program @arguments *> $log
        $exitCode = $LASTEXITCODE
        $stop = [DateTime]::UtcNow
        $results += [ordered]@{
            command=$step
            exit=$exitCode
            started=$start.ToString('o')
            finished=$stop.ToString('o')
            seconds=($stop-$start).TotalSeconds
            log=(Split-Path $log -Leaf)
        }
        ConvertTo-Json -InputObject $results -Depth 4 | Set-Content -LiteralPath (Join-Path $build 'commands.json') -Encoding utf8NoBOM
        if ($exitCode -and $step -eq 'npm ci') { throw 'Dependency installation failed.' }
    }
    if ($results.Where({$_.exit -ne 0}).Count) { throw 'One or more checks failed. Inspect commands.json and the corresponding private logs.' }
    $candidate = Join-Path $source 'sftp-sync-ai-1.0.0.vsix'
    $archive = Join-Path $build 'sftp-sync-ai-1.0.0.vsix'
    Copy-Item -LiteralPath $candidate -Destination $archive
    $digest = (Get-FileHash -LiteralPath $candidate).Hash.ToLowerInvariant()
    if ((Get-FileHash -LiteralPath $archive).Hash -ne $digest) { throw 'Candidate copy differs.' }
    $digest | Set-Content -LiteralPath (Join-Path $build 'sha256.txt') -Encoding ascii
    Write-Output ($archive+' '+$digest+' '+(Get-Item -LiteralPath $archive).Length+' bytes')
}
finally {
    Set-Location -LiteralPath $root
    foreach ($key in $envBackup.Keys) {
        [Environment]::SetEnvironmentVariable($key,$envBackup[$key],'Process')
    }
    if ($active) {
        & node test/acceptance/managedSshLab/run.js down
        if ($LASTEXITCODE) { throw 'The dedicated build lab could not be stopped.' }
    }
}
