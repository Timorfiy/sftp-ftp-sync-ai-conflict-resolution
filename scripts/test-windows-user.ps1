# Hosted Windows jobs run elevated. Exercise the same pipe and file ACL
# assertions as a desktop editor, without changing the runner's security policy.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'This test account is only for a disposable GitHub-hosted VM.'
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
    $node = (Get-Command node.exe).Source
    $npm = Join-Path (Split-Path $node) 'node_modules/npm/bin/npm-cli.js'
    $test = Start-Process -FilePath $node -ArgumentList @('"' + $npm + '" test -- --runInBand') `
        -Credential $account -LoadUserProfile -WindowStyle Hidden -WorkingDirectory $root `
        -RedirectStandardOutput $out -RedirectStandardError $err -Wait -PassThru
    Get-Content -LiteralPath $out, $err
    if ($test.ExitCode -ne 0) { throw "Windows suite failed ($($test.ExitCode))." }
} finally {
    Remove-LocalUser -SID $user.SID
}
