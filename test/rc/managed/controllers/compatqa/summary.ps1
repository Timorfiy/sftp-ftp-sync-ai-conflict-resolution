#Requires -Version 7.0
param([Parameter(Mandatory=$true)][ValidatePattern('^[0-9A-Fa-f]{64}$')][string]$Sha)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
$prefix=$Sha.Substring(0,12).ToLowerInvariant()
$rows=@()
foreach($id in @('offline','vscode','cursor')){
    $item=Get-ChildItem 'proof' -File -Filter "$id-$prefix-*.json"|Sort-Object Name -Descending|Select-Object -First 1
    if (!$item) {throw "Missing $id evidence"}
    $r=Get-Content $item.FullName -Raw|ConvertFrom-Json
    if ($r.result -ne 'PASS' -or $r.vsix -ne $Sha -or ($id -ne 'offline' -and !$r.closed)) {throw "Not passed: $id"}
    foreach($s in $r.stdio) {
        if ($s.responseSource -ne 'content[].text' -or $s.stderrBytes -ne 0) {throw "Incomplete text-only evidence: $id"}
        $rows += [ordered]@{
            editor=$r.id;release=$r.version;api=$r.api.version;hostNode=$r.api.node;runtime=$s.runtime;
            files=$r.launch.entries;commands=$r.advertisedCommands;tools=$s.tools.Count;topics=$s.topicCount;
            pages=($s.pages.pages|Measure-Object -Sum).Sum;sections=$s.toolDocs.Count;
            single=$s.responses.oneBlock;split=$s.responses.twoBlocks;discovery=$s.discovery;source=$item.Name;
            sourceSHA256=(Get-FileHash $item.FullName).Hash.ToLowerInvariant()
        }
    }
}
if ($rows.Count -ne 6) {throw 'Expected three contexts and two Node runtime versions'}
$owned=@(Get-Process|Where-Object { $_.Path -and $_.Path.StartsWith($PSScriptRoot+'\',[StringComparison]::OrdinalIgnoreCase) })
if ($owned.Count) {throw 'A process from this isolated distribution is still running'}
if(Get-ChildItem -LiteralPath 'profiles' -Recurse -Filter 'probe.json' -File -ErrorAction Stop) {throw 'Probe discovery file left behind'}
$result=[ordered]@{
    vsix=$Sha.ToLowerInvariant()
    checkedAt=[DateTime]::UtcNow.ToString('o')
    os=$r.os; release=$r.release; architecture=$r.arch
    runningAfterTests=$owned.Count; probeDiscoveryFiles=0
    controllerSHA256=(Get-FileHash 'compat.cjs').Hash.ToLowerInvariant()
    rows=$rows
}
$result|ConvertTo-Json -Depth 5|Set-Content -Encoding utf8NoBOM -LiteralPath "proof/summary-$prefix.json"
'Completed six isolated compatibility cases for '+$prefix
