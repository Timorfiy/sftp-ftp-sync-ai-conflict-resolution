function Invoke-ClientCompiler {
    param([string]$Module, [string[]]$Sources, [string]$Classpath)
    $argsFile = '-encoding UTF-8 -proc:none -25 -nowarn -d build/{0} -classpath "build/headless;{1}" {2}' -f $Module,$Classpath,($Sources -join ' ')
    $argsFile | Set-Content -LiteralPath 'build/compile.args' -Encoding utf8NoBOM
    & '.\dbeaver\jre\bin\java.exe' "-Duser.home=$env:HOME" "-Djava.io.tmpdir=$env:TEMP" '-XX:-UsePerfData' '-Xmx320m' '-jar' 'downloads/ecj.jar' '@build/compile.args'
    if ($LASTEXITCODE -ne 0) { throw "Compilation failed for $Module" }
}

function Build-ClientProbe {
    param([string[]]$Upstream)
    $classpath = (Get-ChildItem 'dbeaver/plugins' -File -Filter '*.jar' | ForEach-Object { 'dbeaver/plugins/' + $_.Name }) -join ';'
    New-Item -ItemType Directory -Force -Path 'build/headless/META-INF','build/probe/META-INF' | Out-Null
    Copy-Item 'downloads/src/MANIFEST.MF' 'build/headless/META-INF/MANIFEST.MF'
    Copy-Item 'downloads/src/plugin.xml' 'build/headless/plugin.xml'
    # Terminate the OSGi manifest with a blank line on every checkout.
    $manifest = (Get-Content 'src/MANIFEST.MF' -Raw).TrimEnd()
    ($manifest + "`r`n`r`n") | Set-Content 'build/probe/META-INF/MANIFEST.MF' -NoNewline -Encoding utf8NoBOM
    Copy-Item 'src/plugin.xml' 'build/probe/plugin.xml'
    Invoke-ClientCompiler 'headless' ($Upstream | ForEach-Object { "downloads/src/$_" }) $classpath
    Invoke-ClientCompiler 'probe' @('src/Probe.java') $classpath
}
