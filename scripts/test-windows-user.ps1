# Hosted Windows jobs run elevated. Exercise the same pipe and file ACL
# assertions as a desktop editor, without changing the runner's security policy.
param([switch]$RunTests)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'This test account is only for a disposable GitHub-hosted VM.'
}
if ($RunTests) {
    $who = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ([Security.Principal.WindowsPrincipal]::new($who).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Expected a standard Windows user.'
    }
    # Start-Process inherits the elevated runner's environment. Resolve the
    # loaded profile by SID instead of granting access to the runner's files.
    $profileKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + $who.User.Value
    $env:USERPROFILE = Get-ItemPropertyValue -LiteralPath $profileKey -Name ProfileImagePath
    $env:HOME = $env:USERPROFILE
    $env:APPDATA = Join-Path $env:USERPROFILE 'AppData/Roaming'
    $env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData/Local'
    $env:TEMP = $env:TMP = Join-Path $env:LOCALAPPDATA 'Temp'
    New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
    # Fail before the long transfer suites on a host without private exchange storage.
    node node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/mcp/__tests__/externalConnection-test.ts
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    npm test -- --runInBand
    exit $LASTEXITCODE
}
$name = 'editor' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$password = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password -AccountExpires (Get-Date).AddHours(1)
try {
    if (-not (Get-LocalGroupMember -SID 'S-1-5-32-545' | Where-Object SID -eq $user.SID)) {
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    }
    $account = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $root = $env:GITHUB_WORKSPACE
    icacls.exe $root /grant ('*' + $user.SID.Value + ':(OI)(CI)M') | Out-Null
    if ($LASTEXITCODE) { throw 'Could not prepare the disposable checkout.' }
    $out = Join-Path $env:RUNNER_TEMP 'test-stdout.txt'
    $err = Join-Path $env:RUNNER_TEMP 'test-stderr.txt'
    $test = Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') `
        -ArgumentList @('-NoProfile', '-NonInteractive', '-File', ('"' + $PSCommandPath + '"'), '-RunTests') `
        -Credential $account -LoadUserProfile -WindowStyle Hidden -WorkingDirectory $root `
        -RedirectStandardOutput $out -RedirectStandardError $err -Wait -PassThru
    Get-Content -LiteralPath $out, $err
    if ($test.ExitCode -ne 0) { throw "Windows suite failed ($($test.ExitCode))." }
} finally {
    Remove-LocalUser -SID $user.SID
}
