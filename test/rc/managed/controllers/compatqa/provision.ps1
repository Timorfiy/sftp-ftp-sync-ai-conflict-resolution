#Requires -Version 7.0
param([switch]$Fetch)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
New-Item -ItemType Directory -Force -Path 'downloads','profiles','proof','tmp'|Out-Null
$python = (Get-Command python.exe -ErrorAction SilentlyContinue).Source
$env:TEMP = $env:TMP = Join-Path $PSScriptRoot 'tmp'
$env:HOME = $env:USERPROFILE = $env:APPDATA = $env:LOCALAPPDATA = $env:TEMP

function Get-OfficialPackage {
    param([string]$Source,[string]$Target,[string]$Headers)
    if (Test-Path -LiteralPath $Target -PathType Leaf) { return }
    if (!$Fetch) { throw "Missing $Target. Use -Fetch to acquire the official package." }
    $params = @('-fsSL','--proto','=https','--proto-redir','=https','--retry','2')
    if ($Headers) { $params += @('-D',$Headers) }
    & curl.exe @params $Source '-o' $Target
    if ($LASTEXITCODE -ne 0) { throw "Download failed for $Target" }
}
function Confirm-Digest {
    param([string]$File,[string]$Expected)
    $value = (Get-FileHash -LiteralPath $File).Hash.ToLowerInvariant()
    if ($value -ne $Expected) { throw "SHA-256 mismatch for $File" }
    return $value
}
function Confirm-Publisher {
    param([string]$File,[string]$Match)
    $auth = Get-AuthenticodeSignature -LiteralPath $File
    if ($auth.Status -ne 'Valid' -or $auth.SignerCertificate.Subject -notmatch $Match) {
        throw "Unexpected publisher signature for $File"
    }
    return [ordered]@{
        status=$auth.Status.ToString()
        subject=$auth.SignerCertificate.Subject
        sha256=(Get-FileHash -LiteralPath $File).Hash.ToLowerInvariant()
    }
}
$vsUrl = 'https://update.code.visualstudio.com/1.104.0/win32-x64-archive/stable'
$curUrl = 'https://downloads.cursor.com/production/2fdd31c9f33f7fbe501f2d57772dc5bf64b63621/win32/x64/user-setup/CursorUserSetup-x64-3.17.8.exe'
$setup = 'downloads/CursorUserSetup-x64-3.17.8.exe'
Get-OfficialPackage $vsUrl 'downloads/vscode.zip' 'downloads/vscode.headers'
$vhash = Confirm-Digest 'downloads/vscode.zip' 'aca8bcde18eacce817f0a5123ed599bafbc0e7a1a8fd5ff6ce21e5d08b178576'
if (!(Select-String -Path 'downloads/vscode.headers' -Pattern "^X-SHA256: $vhash$")) { throw 'Response hash missing' }
if (!(Test-Path -LiteralPath 'vscode')) {
    [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path 'downloads/vscode.zip'), (Join-Path $PSScriptRoot 'vscode'))
}
$vsign = Confirm-Publisher 'vscode/Code.exe' '^CN=Microsoft Corporation,'
if ($vsign.sha256 -ne 'a1a616d807909cb836f3ac920c5ccdae3c5bd7c4cc955480c9ce70da2614da08') {throw 'VS Code executable differs'}
Get-OfficialPackage $curUrl $setup 'downloads/cursor.headers'
$csign = Confirm-Publisher $setup '^CN="Anysphere, Inc\.",'
if ($csign.sha256 -ne 'a5d34fc5db7a83f4951635184c3b1977c414be99a040956e8ba5c64d03f9624c') { throw 'Wrong Cursor distribution' }
if (!(Test-Path -LiteralPath 'cursor')) {
    if (!$python) { throw 'Use an existing Authenticode-signed Python 3 interpreter for offline extraction' }
    $null=Confirm-Publisher $python '^CN=Python Software Foundation,'
    & $python -I -B 'extract-cursor.py'
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract Cursor' }
}
$cexe = Confirm-Publisher 'cursor/Cursor.exe' '^CN="Anysphere, Inc\.",'
$proof = Get-Content 'proof/cursor-extraction.json' -Raw |ConvertFrom-Json
if ($proof.verifiedFileHashes -ne 16867 -or $proof.cursorExeSHA256 -ne $cexe.sha256 -or $cexe.sha256 -ne '60eee1d66d6fe5b00df6a10040ce8d81476e50a14082fd5cd7a3bda3ad0894e2') {
    throw 'Cursor extraction is incomplete'
}
$code = Get-Content 'vscode/resources/app/product.json' -Raw |ConvertFrom-Json
$cursor = Get-Content 'cursor/resources/app/product.json' -Raw |ConvertFrom-Json
if($cursor.version -ne '3.17.8' -or $code.version -ne '1.104.0') { throw 'Editor versions differ' }
$evidence = [ordered]@{
    verifiedAt=[DateTime]::UtcNow.ToString('o')
    vscode=[ordered]@{url=$vsUrl;archiveSHA256=$vhash;version=$code.version;commit=$code.commit;exe=$vsign}
    cursor=[ordered]@{url=$curUrl;setup=$csign;version=$cursor.version;commit=$cursor.commit;exe=$cexe;verifiedFiles=$proof.verifiedFileHashes}
    node=@()
}
foreach ($version in @('20.0.0','22.0.0')) {
    $url = "https://nodejs.org/dist/v$version"
    $dir = "downloads/node-$version"
    New-Item -ItemType Directory -Force -Path $dir |Out-Null
    Get-OfficialPackage "$url/SHASUMS256.txt" "$dir/SHASUMS256.txt"
    $hash=((Get-Content "$dir/SHASUMS256.txt"|Where-Object {$_ -match ' win-x64/node.exe$'}) -split ' ')[0]
    Get-OfficialPackage "$url/win-x64/node.exe" "$dir/node.exe"
    $null=Confirm-Digest "$dir/node.exe" $hash
    $nsign=Confirm-Publisher "$dir/node.exe" '^CN=OpenJS Foundation,'
    $evidence.node+=@([ordered]@{url="$url/win-x64/node.exe";version=$version;exe=$nsign})
}
$evidence|ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8NoBOM -LiteralPath 'proof/identity.json'
'Verified both signed editors and both Node runtimes'
