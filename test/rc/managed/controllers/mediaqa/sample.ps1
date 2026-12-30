param([Parameter(Mandatory=$true)][int]$HostPid)
$ErrorActionPreference='Stop'
if ($HostPid -le 0 -or $HostPid -ne [int]$env:SFTP_MEDIA_HOST) {throw 'Expected isolated Extension Host'}
$proc=[Diagnostics.Process]::GetProcessById($HostPid)
if ($proc.MainModule.FileName -ne $env:SFTP_MEDIA_EXE){throw 'Wrong executable'}
$start=$proc.StartTime
while (!$proc.HasExited){
 $proc.Refresh()
 if($proc.StartTime -ne $start){throw 'Unexpected process change'}
 $now=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
 [Console]::WriteLine("$now $($proc.WorkingSet64) $($proc.PeakWorkingSet64)")
 Start-Sleep -Milliseconds 20
}
