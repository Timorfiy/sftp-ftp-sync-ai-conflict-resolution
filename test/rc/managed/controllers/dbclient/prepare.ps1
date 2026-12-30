#Requires -Version 7.2
param([switch]$Fetch, [switch]$VerifyOnly)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'The DBeaver acceptance controller needs Windows x64.'
}
if ($PSScriptRoot -match '[\\/]test[\\/]rc[\\/]managed[\\/]controllers([\\/]|$)') {
    throw 'Copy the controllers to a disposable run directory before preparing DBeaver.'
}

. (Join-Path $PSScriptRoot 'verify.ps1')
. (Join-Path $PSScriptRoot 'build.ps1')

# All public source and binary inputs are acquired only inside the working copy.
$commit = '52a24547d728bea1eb6848795e796ed872a526f1'
$plugin = "https://raw.githubusercontent.com/dbeaver/dbeaver/$commit/plugins/org.jkiss.dbeaver.headless"
$base = 'https://dbeaver.io/files/26.3.1'
$packageName = 'dbeaver-ce-26.3.1-windows-x86_64.zip'
$maven = 'https://repo.maven.apache.org/maven2'
$mysql = "$maven/com/mysql/mysql-connector-j/26.10.0/mysql-connector-j-26.10.0.jar"
$mysqlZip = 'https://cdn.mysql.com/Downloads/Connector-J/mysql-connector-j-26.10.0.zip'
$compiler = "$maven/org/eclipse/jdt/ecj/3.47.0/ecj-3.47.0.jar"
$sources = [ordered]@{
    'MANIFEST.MF'                    = '79f31f67b237958763a6187ae58081abae5cb63cbcabf3f51d532cf39f69a2e8'
    'plugin.xml'                     = '4d5e9361bcc8c21b06d221a10c5c11b5da6740a5643dba08648f11d8dc3bc9c4'
    'DBeaverHeadlessApplication.java' = 'a9ddec1cdbafa9d243fbf585892ae4fa6132279334c9fab2f7d261594361d5b2'
    'DBeaverTestActivator.java'       = 'ed524ddbbbdf8c35ee6b52c78bacfc6b90df1e76347481b5fba2a93cce799d09'
    'DBeaverTestPlatform.java'        = 'dfaf8854cfccf892a1b775c775670f2dab0e158102c48a52ca20baaf77e22a22'
    'DBeaverTestPlatformUI.java'      = 'ecd88c436b5d26b64d93f1dfdb03a8e4dee606722c644dbbfd78b65e9037bf13'
    'DBeaverTestWorkspace.java'       = 'eb6c62b4e7965c1965a6f018d1242619edad3b7daa62fef959c1e857d810de4c'
}
$assets = [ordered]@{
    'dbeaver.zip'          = "$base/$packageName"
    'dbeaver.zip.sha256'   = "$base/checksum/$packageName.sha256"
    'mysql.jar'            = $mysql
    'mysql.jar.sha256'     = "$mysql.sha256"
    'oracle-mysql.zip'     = $mysqlZip
    'oracle-mysql.zip.asc' = "$mysqlZip.asc"
    'mysql-public.asc'     = 'https://repo.mysql.com/RPM-GPG-KEY-mysql-2025'
    'ecj.jar'              = $compiler
    'ecj.jar.sha1'         = "$compiler.sha1"
}
foreach ($name in $sources.Keys) {
    $src = switch ($name) {
        'MANIFEST.MF' { 'META-INF/MANIFEST.MF' }
        'plugin.xml' { 'plugin.xml' }
        default { "src/org/jkiss/dbeaver/headless/$name" }
    }
    $assets["src/$name"] = "$plugin/$src"
}

$homeDir = Join-Path $PSScriptRoot 'home'
$appDir = Join-Path $homeDir 'appdata'
$tmpDir = Join-Path $PSScriptRoot 'tmp'
$localEnv = @{
    HOME=$homeDir; USERPROFILE=$homeDir; HOMEDRIVE=$homeDir.Substring(0,2); HOMEPATH=$homeDir.Substring(2)
    TEMP=$tmpDir; TMP=$tmpDir; LOCALAPPDATA=$appDir; APPDATA=$appDir
    GNUPGHOME=(Join-Path $PSScriptRoot 'gpg'); CURL_HOME=$homeDir
    JAVA_TOOL_OPTIONS=$null; _JAVA_OPTIONS=$null; JDK_JAVA_OPTIONS=$null; CLASSPATH=$null
    NODE_OPTIONS=$null; NODE_PATH=$null; SSH_AUTH_SOCK=$null; SSH_AGENT_PID=$null
}
$previous = @{}
function Set-ClientProcessVariable {
    param([string]$Name, $Value)
    if ($null -eq $Value) {
        [Environment]::SetEnvironmentVariable($Name,[NullString]::Value,'Process')
    } else {
        [Environment]::SetEnvironmentVariable($Name,$Value,'Process')
    }
}
Push-Location -LiteralPath $PSScriptRoot
try {
    foreach ($key in $localEnv.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
        Set-ClientProcessVariable $key $localEnv[$key]
    }
    New-Item -ItemType Directory -Force -Path 'downloads/src','home/appdata','tmp','proof','gpg' | Out-Null
    foreach ($name in $assets.Keys) {
        $target = "downloads/$name"
        if (!(Test-Path -LiteralPath $target -PathType Leaf)) {
            if (!$Fetch) { throw "Missing $target. Add -Fetch to acquire the pinned inputs." }
            & curl.exe -q -fsSL --proto '=https' --proto-redir '=https' --max-time 240 --retry 2 --remove-on-error -o $target $assets[$name]
            if ($LASTEXITCODE -ne 0) { throw "Could not obtain $name" }
        }
    }
    Confirm-ClientAssets $sources $assets $commit
    if (!$VerifyOnly) {
        Build-ClientProbe ($sources.Keys | Where-Object { $_.EndsWith('.java') })
        & node.exe check.cjs
        if ($LASTEXITCODE -ne 0) { throw 'DBeaver offline validation failed' }
    }
} finally {
    foreach ($key in $previous.Keys) {
        Set-ClientProcessVariable $key $previous[$key]
    }
    Pop-Location
}
