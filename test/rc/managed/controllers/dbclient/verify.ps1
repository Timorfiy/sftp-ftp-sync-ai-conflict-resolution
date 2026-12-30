function Confirm-ClientDigest {
    param([string]$File, [string]$Expected)
    $value = (Get-FileHash -LiteralPath "downloads/$File").Hash.ToLowerInvariant()
    if ($value -ne $Expected) { throw "SHA-256 mismatch for $File" }
    return $value
}

function Read-EntryHash {
    param($Entry)
    $stream = $Entry.Open()
    try { return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant() }
    finally { $stream.Dispose() }
}

function Confirm-ClientAssets {
    param($Sources, $Assets, [string]$Commit)
    $app = Confirm-ClientDigest 'dbeaver.zip' 'e1042b54580d055ebfa45e838583f1ad7c93cb53dbb03a7ee482dbb5bf72ea12'
    $jdbc = Confirm-ClientDigest 'mysql.jar' 'cef70caf532833c9ab8f41f74773ce22c08bf503fad215c9c2ee1e9db87e759e'
    $oracle = Confirm-ClientDigest 'oracle-mysql.zip' '01a5a26cc5ef52a55301388cabf70e3f44f84de80ea162bf33a0b80f2e181e82'
    $compiler = Confirm-ClientDigest 'ecj.jar' '3f3b20eb897228435ed74d7f15de7a2ca637af3156a46e1000a61230bde70562'
    $null = Confirm-ClientDigest 'mysql-public.asc' 'a4bcd9f16a53cc763f87b9955dbcdced33c7aa90296b157eb6ceef0f156f4327'
    foreach ($name in $Sources.Keys) { $null = Confirm-ClientDigest "src/$name" $Sources[$name] }
    if ((Get-Content 'downloads/dbeaver.zip.sha256' -Raw).Trim() -ne $app) { throw 'DBeaver publisher checksum mismatch' }
    if ((Get-Content 'downloads/mysql.jar.sha256' -Raw).Trim() -ne $jdbc) { throw 'Maven Central Connector/J checksum mismatch' }
    if ((Get-Content 'downloads/ecj.jar.sha1' -Raw).Trim() -ne (Get-FileHash 'downloads/ecj.jar' -Algorithm SHA1).Hash) {
        throw 'Maven Central ECJ checksum mismatch'
    }

    $fingerprint = 'BCA43417C3B485DD128EC6D4B7B3B788A8D3785C'
    $bin = Join-Path $env:ProgramFiles 'Git/usr/bin'
    if (!(Test-Path -LiteralPath (Join-Path $bin 'gpgv.exe'))) {
        $bin = Split-Path -Parent (Get-Command 'gpgv.exe' -CommandType Application).Source
    }
    & (Join-Path $bin 'gpg.exe') --no-options --homedir ./gpg --batch --yes --dearmor --output ./gpg/mysql.gpg downloads/mysql-public.asc
    if ($LASTEXITCODE -ne 0) { throw 'Could not load the MySQL public key' }
    $sig = & (Join-Path $bin 'gpgv.exe') --homedir ./gpg --keyring ./gpg/mysql.gpg --status-fd 1 downloads/oracle-mysql.zip.asc downloads/oracle-mysql.zip
    if ($LASTEXITCODE -ne 0 -or !($sig -match "VALIDSIG $fingerprint ")) { throw 'Invalid Oracle signature' }
    $archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path 'downloads/oracle-mysql.zip'))
    try {
        $jar = @($archive.Entries | Where-Object Name -eq 'mysql-connector-j-26.10.0.jar')
        if ($jar.Count -ne 1 -or (Read-EntryHash $jar[0]) -ne $jdbc) { throw 'JAR differs from the signed Oracle ZIP' }
    } finally { $archive.Dispose() }

    if (!(Test-Path -LiteralPath 'dbeaver')) {
        [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path 'downloads/dbeaver.zip'), $PSScriptRoot)
    }
    $archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path 'downloads/dbeaver.zip'))
    $count = 0
    try {
        foreach ($entry in $archive.Entries) {
            if (!$entry.Name) { continue }
            if (!$entry.FullName.StartsWith('dbeaver/')) { throw 'Unexpected DBeaver ZIP layout' }
            $item = Get-Item -LiteralPath $entry.FullName -Force
            if ($item.Length -ne $entry.Length -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                (Get-FileHash -LiteralPath $item.FullName).Hash -ne (Read-EntryHash $entry)) {
                throw "Extracted file mismatch for $($entry.FullName)"
            }
            $count++
        }
        if ((Get-ChildItem 'dbeaver' -Recurse -File -Force | Measure-Object).Count -ne $count) {
            throw 'Unexpected file in DBeaver distribution'
        }
    } finally { $archive.Dispose() }
    $exe = Get-AuthenticodeSignature 'dbeaver/dbeaver.exe'
    if ($exe.Status -ne 'Valid' -or $exe.SignerCertificate.Subject -notmatch '^CN=DBeaver Corp,') { throw 'Invalid DBeaver signature' }
    $report = [ordered]@{
        verifiedAt = [DateTime]::UtcNow.ToString('o')
        dbeaver = [ordered]@{
            version='26.3.1'; sha256=$app; url=$Assets['dbeaver.zip']; verifiedFiles=$count
            signature=$exe.Status.ToString(); signer=$exe.SignerCertificate.Subject
            sourceCommit=$Commit; verifiedSourceFiles=$Sources.Count
        }
        mysqlConnectorJ = [ordered]@{
            version='26.10.0'; sha256=$jdbc; url=$Assets['mysql.jar']; matchesSignedArchive=$true
            oracleZipSHA256=$oracle; oracleSignature=$fingerprint
        }
        ecj = [ordered]@{version='3.47.0'; sha256=$compiler; url=$Assets['ecj.jar']}
    }
    $report | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8NoBOM -LiteralPath 'proof/identity.json'
    Write-Output "Verified DBeaver ($count files), its headless sources, Oracle Connector/J and Eclipse ECJ."
}
