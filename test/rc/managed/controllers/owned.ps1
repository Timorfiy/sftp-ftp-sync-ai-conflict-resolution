# Use a hidden window unless both threads are on the matching private desktop.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class OwnedWin {
  public delegate bool EnumProc(IntPtr hwnd,IntPtr parameter);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback,IntPtr parameter);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd,StringBuilder klass,int count);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll",SetLastError=true)] private static extern bool AttachThreadInput(uint threadA,uint threadB,bool attach);
  [DllImport("user32.dll")] private static extern bool PeekMessage(IntPtr msg, IntPtr hwnd, uint min,uint max,uint mode);
  [DllImport("user32.dll")] private static extern bool GetKeyboardState(byte[] state);
  [DllImport("user32.dll")] private static extern bool SetKeyboardState(byte[] state);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr key, IntPtr flags);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr key, IntPtr flags,uint options,uint timeout,out IntPtr result);
  [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint code, uint kind);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rc);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)]private static extern bool GetUserObjectInformationW(IntPtr handle,int index,StringBuilder buffer,int bytes,out int used);
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd,IntPtr after,int x,int y,int width,int height,uint flags);
  private static readonly string expected=Environment.GetEnvironmentVariable("SFTP_CURSOR_QA_DESKTOP");
  public static readonly bool PrivateDesktop=!String.IsNullOrEmpty(expected);
  private static bool Isolated(uint thread){
    if(expected==null||!System.Text.RegularExpressions.Regex.IsMatch(expected,"^SftpEditorTest_[a-f0-9]{32}$"))return false;
    var name=new StringBuilder(160);int used;
    return GetUserObjectInformationW(GetThreadDesktop(thread),2,name,name.Capacity*2,out used)&&name.ToString()==expected;
  }
  private static bool Allowed(IntPtr hwnd,uint thread) {
    return PrivateDesktop ? Isolated(thread) && Isolated(GetCurrentThreadId()) : !IsWindowVisible(hwnd);
  }
  public static bool Visible(IntPtr hwnd){return IsWindowVisible(hwnd);}
  public static void Render(IntPtr hwnd,int pid,int width,int height){
    if(!PrivateDesktop)throw new Exception("not owned");
    Verify(hwnd,pid);
    // The test desktop has its own rendering surface. It never receives global input.
    if(width<940||width>1800||height<600||height>1050)throw new Exception("size");
    if(!SetWindowPos(hwnd,IntPtr.Zero,20,20,width,height,0x04|0x10|0x40))throw new Exception("resize");
    Verify(hwnd,pid);
  }
  [DllImport("shell32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern IntPtr CommandLineToArgvW(string command,out int count);
  [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr arg);
  public struct Rect { public int Left,Top,Right,Bottom; }
  public static string[] Args(string command) {
    int count;
    IntPtr result=CommandLineToArgvW(command,out count);
    if(result==IntPtr.Zero) throw new Exception("command");
    try {
      string[] list=new string[count];
      for(int i=0;i<count;i++) list[i]=Marshal.PtrToStringUni(Marshal.ReadIntPtr(result,i*IntPtr.Size));
      return list;
    }finally{ LocalFree(result); }
  }
  public static uint Verify(IntPtr hwnd,int pid) {
    uint owner;
    uint tid=GetWindowThreadProcessId(hwnd,out owner);
    if(tid!=0&&owner==pid&&Allowed(hwnd,tid))return tid;
    throw new Exception("not owned");
  }
  public static IntPtr[] Find(int pid) {
    var items=new List<IntPtr>();
    EnumWindows((h,i)=>{
      uint p; uint t=GetWindowThreadProcessId(h,out p);
      if(p!=pid || t==0 || !Allowed(h,t))return true;
      StringBuilder s=new StringBuilder(240);
      GetClassName(h,s,s.Capacity);
      if(s.ToString()=="Chrome_WidgetWin_1") items.Add(h);
      return true;
    },IntPtr.Zero);return items.ToArray();
  }
  // No global input or foreground manipulation. Queue state belongs to this
  // helper and the hidden test window only; detach even when the editor exits.
  public static void Key(IntPtr hwnd,int pid,int key,bool control) {

    uint tid=Verify(hwnd,pid),local=GetCurrentThreadId();
    IntPtr prior=GetForegroundWindow(), ignored;
    // This is a local notification to the hidden renderer. It does not call
    // SetFocus, activate a top-level window, or synthesize global input.
    SendMessageTimeout(hwnd,6,(IntPtr)1,IntPtr.Zero,2,500,out ignored);
    SendMessageTimeout(hwnd,7,IntPtr.Zero,IntPtr.Zero,2,500,out ignored);
    System.Threading.Thread.Sleep(60);
    if(GetForegroundWindow()!=prior) throw new Exception("changing foreground");
    IntPtr msg=Marshal.AllocHGlobal(128);
    try { PeekMessage(msg,IntPtr.Zero,0,0,0); } finally { Marshal.FreeHGlobal(msg); }
    if(!AttachThreadInput(local,tid,true))throw new Exception("queue");
    byte[] original=new byte[256];bool have=false;
    try {
      if(!(have=GetKeyboardState(original)))throw new Exception("keyboard");
      byte[] ctrl=new byte[256];
      if(control)ctrl[0x11]=ctrl[0xA2]=128;
      long scan=((long)MapVirtualKey((uint)key,0)<<16)|1;
      if(key>=0x21&&key<=0x2e)scan|=0x01000000;
      if(!SetKeyboardState(ctrl))throw new Exception("keyboard");
      if(control) {
        if(!PostMessage(hwnd,0x100,(IntPtr)0x11,(IntPtr)0x001d0001))throw new Exception("ctrl");
        System.Threading.Thread.Sleep(35);
        if(!SetKeyboardState(ctrl))throw new Exception("keyboard");
      }
      Verify(hwnd,pid);
      if(!PostMessage(hwnd,0x100,(IntPtr)key,(IntPtr)scan))throw new Exception("down");
      System.Threading.Thread.Sleep(control?140:50);
      if(!PostMessage(hwnd,0x101,(IntPtr)key,(IntPtr)(0xc0000000L+scan)))throw new Exception("up");
      if(control&&!PostMessage(hwnd,0x101,(IntPtr)0x11,unchecked((IntPtr)0xc01d0001L)))throw new Exception("ctrl");
      System.Threading.Thread.Sleep(65);
    }finally{ if(have)SetKeyboardState(original); AttachThreadInput(local,tid,false); }
  }
}
'@
[void][OwnedWin]::SetProcessDPIAware()
$target=[int]$env:OWNED_EDITOR_PID
$owner=[int]$env:OWNED_CONTROLLER_PID
$base=[IO.Path]::GetFullPath($env:SFTP_RC_ROOT)
$profiles=Join-Path $PSScriptRoot 'profiles'
$creation=$null
$knownKeys=@{'ctrl+s'=83;'ctrl+a'=65;'down'=40;'up'=38;'left'=37;'right'=39;'enter'=13;'escape'=27;'esc'=27;'space'=32;'tab'=9;'home'=36;'end'=35;'arrowup'=38;'arrowdown'=40;'backspace'=8}
function Assert-OwnedProfile {
  if($target -le 0 -or $owner -le 0 -or [IO.Path]::GetDirectoryName($base) -ne $profiles -or [IO.Path]::GetFileName($base) -notmatch '^[a-zA-Z0-9._-]+$'){throw 'wrong_profile'}
  foreach($dir in @($profiles,$base,"$base\data","$base\workspace","$base\extensions")){
    $item=Get-Item -LiteralPath $dir -Force
    if(-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'aliased_profile'}
  }
  $p=Get-CimInstance Win32_Process -Filter "Name='Cursor.exe' AND ProcessId=$target"
  if(-not $p -or $p.ParentProcessId -ne $owner -or $p.ExecutablePath -ne $env:OWNED_EDITOR_EXE){throw 'wrong_process'}
  if($script:creation -and $p.CreationDate -ne $script:creation){throw 'changed_process'}
  if(!$script:creation){
    if((Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId -ne $owner){throw 'wrong_controller'}
    $script:creation=$p.CreationDate
  }
  $argv=[OwnedWin]::Args($p.CommandLine)
  if($argv -notcontains '--force-renderer-accessibility' -or $argv -notcontains "$base\workspace"){throw 'wrong_launch'}
  foreach($flag in @('--user-data-dir','--extensions-dir')){
    $indices=@(for($i=0;$i -lt $argv.Length;$i++){if($argv[$i] -eq $flag -or $argv[$i].StartsWith($flag+'=')){$i}})
    if($indices.Length -ne 1){throw 'ambiguous_directory'}
    $i=$indices[0]
    $expected=if($flag -eq '--user-data-dir'){"$base\data"}else{"$base\extensions"}
    $actual=if($argv[$i] -eq $flag){$argv[$i+1]}else{$argv[$i].Substring($flag.Length+1)}
    if($actual -ne $expected){throw 'wrong_directory'}
  }
}

function Get-OwnedUI {
  Assert-OwnedProfile
  $matched=@()
  foreach($handle in [OwnedWin]::Find($target)){
    $element=[Windows.Automation.AutomationElement]::FromHandle($handle)
    if($element.Current.Name -eq $env:OWNED_WINDOW_TITLE){$matched+=@{handle=$handle;root=$element}}
  }
  if($matched.Length -eq 0){throw 'window_not_ready'}
  if($matched.Length -ne 1){throw 'ambiguous_window'}
  $win=$matched[0]
  [void][OwnedWin]::Verify($win.handle,$target)
  if([OwnedWin]::PrivateDesktop -and ![OwnedWin]::Visible($win.handle)){
    [OwnedWin]::Render($win.handle,$target,1330,820)
    Start-Sleep -Milliseconds 480
  }
  $items=$win.root.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
  $rows=[Collections.Generic.List[object]]::new()
  foreach($element in $items){
    try {
      $a=$element.Current
      $rect=$a.BoundingRectangle
      if($a.IsOffscreen -or $rect.Width -le 0 -or $rect.Height -le 0 -or $rect.IsEmpty){continue}
      $type=$a.ControlType.ProgrammaticName
      $secret=$a.IsPassword
      $name=if($secret){'[protected input]'}elseif($type -eq 'ControlType.Edit'){'[input]'}else{$a.Name}
      if($name.Length -gt 300){$name=$name.Substring(0,300)}
      if(!$name -and $type -notmatch 'Edit|List|ComboBox|Password|TreeItem'){continue}
      $row=@{ type=$type;name=$name;role=$a.FrameworkId;className=$a.ClassName;
        focused=$a.HasKeyboardFocus;protected=[bool]$secret;enabled=$a.IsEnabled;offscreen=$a.IsOffscreen;
        x=[int]$rect.Left;y=[int]$rect.Top;w=[int]$rect.Width;h=[int]$rect.Height }
      $rows.Add(@{element=$element;row=$row})
    }catch [System.Windows.Automation.ElementNotAvailableException]{}
  }
  $win.rows=$rows
  return $win
}

function Invoke-OwnedButton($win,[string]$name) {
  $matchesFound=@($win.rows|Where-Object {$_.row.type -eq 'ControlType.Button' -and $_.row.enabled -and
    $_.row.name -ceq $name})
  if($matchesFound.Length -ne 1){throw 'button_missing_or_ambiguous'}
  [void][OwnedWin]::Verify($win.handle,$target)
  $matchesFound[0].element.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  return @{clicked=$true}
}
function Invoke-OwnedPick($win,[string]$label,[bool]$partial){
  if(!$label){throw 'empty_choice'}
  $items=@($win.rows|Where-Object {$_.row.type -eq 'ControlType.ListItem' -and $_.row.enabled -and
    $_.row.className -match '^monaco-list-row( |$)' -and ($_.row.name -ceq $label -or
      $_.row.name.StartsWith($label+', ') -or ($partial -and $_.row.name.Contains($label)))})
  if($items.Length -ne 1){throw 'choice_missing_or_ambiguous'}
  [void][OwnedWin]::Verify($win.handle,$target)
  $items[0].element.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  return @{picked=$true}
}
function Set-OwnedInput($win,$request){
  if([string]$request.value -match '\p{Cc}' -or ([string]$request.value).Length -gt 4096){throw 'invalid_input'}
  $edits=@($win.rows|Where-Object {$_.row.type -eq 'ControlType.Edit' -and $_.row.enabled -and
    $_.row.className -match '^input( |$)'})
  if($edits.Length -ne 1){throw 'quick_input_missing_or_ambiguous'}
  $inputElement=$edits[0].element
  if($inputElement.Current.IsPassword -ne [bool]$request.secret){throw 'input_kind_mismatch'}
  if(!$inputElement.Current.HasKeyboardFocus){throw 'quick_input_not_focused'}
  if($request.expected -and -not ($win.rows|Where-Object {$_.row.type -eq 'ControlType.Text' -and $_.row.name.Contains([string]$request.expected)})){throw 'unexpected_prompt'}
  [void][OwnedWin]::Verify($win.handle,$target)
  $pattern=$inputElement.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
  if($pattern.Current.IsReadOnly){throw 'read_only'}
  $pattern.SetValue([string]$request.value)
  Start-Sleep -Milliseconds 260
  if(!$request.secret -and $pattern.Current.Value -cne [string]$request.value){throw 'value_not_applied'}
  if($request.submit){[OwnedWin]::Key($win.handle,$target,13,$false)}
  return @{entered=$true;queued=[bool]$request.submit}
}

function Save-OwnedImage($win,[string]$name) {
  if($name -notmatch '^[a-zA-Z0-9._-]{1,90}$' -or $name.Contains('..')){throw 'invalid_output_name'}
  if($win.rows|Where-Object {$_.row.protected}){throw 'sensitive_input_visible'}
  if(!$name.EndsWith('.png')){$name+='.png'}
  $file=Join-Path $base $name
  if(Test-Path -LiteralPath $file){throw 'output_exists'}
  [void][OwnedWin]::Verify($win.handle,$target)
  $rc=[OwnedWin+Rect]::new()
  if(![OwnedWin]::GetWindowRect($win.handle,[ref]$rc)){throw 'no_rect'}
  $width=$rc.Right-$rc.Left
  $height=$rc.Bottom-$rc.Top
  if($width -lt 200 -or $height -lt 200 -or $width*$height -gt 24000000){throw 'invalid_dimensions'}
  $bitmap=[Drawing.Bitmap]::new($width,$height,[Drawing.Imaging.PixelFormat]::Format24bppRgb)
  try {
    $gfx=[Drawing.Graphics]::FromImage($bitmap)
    try {
      $dc=$gfx.GetHdc()
      try{ $ok=[OwnedWin]::PrintWindow($win.handle,$dc,2) }
      finally{ $gfx.ReleaseHdc($dc) }
    }finally{ $gfx.Dispose() }
    if(!$ok){throw 'print_failed'}
    $colors=[Collections.Generic.HashSet[int]]::new()
    for($i=12;$i -lt $width;$i+=12){for($j=12;$j -lt $height;$j+=12){[void]$colors.Add($bitmap.GetPixel($i,$j).ToArgb())}}
    if($colors.Count -lt 8){throw 'no_rendered_image'}
    $stream=[IO.File]::Open($file,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try{$bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)}finally{$stream.Dispose()}
    return @{captured=$true;file=$name;width=$width;height=$height;colors=$colors.Count}
  }finally{ $bitmap.Dispose() }
}

function Invoke-OwnedRequest($request){
  $win=Get-OwnedUI
  switch($request.action){
    'inspect' {return ,@($win.rows|ForEach-Object {$_.row})}
    'narrow' {[OwnedWin]::Render($win.handle,$target,986,720);return @{narrow=$true}}
    'normal' {[OwnedWin]::Render($win.handle,$target,1330,820);return @{narrow=$false}}
    'click' {return Invoke-OwnedButton $win $request.value}
    'pick' {return Invoke-OwnedPick $win $request.value $request.partial}
    'enter' {return Set-OwnedInput $win $request}
    'screenshot' {return Save-OwnedImage $win $request.value}
    'key' {
      $name=[string]$request.value
      if(!$knownKeys.ContainsKey($name)){throw 'unsupported_key'}
      [OwnedWin]::Key($win.handle,$target,$knownKeys[$name],$name -match '^ctrl')
      return @{queued=$true}
    }
    default {throw 'unknown_action'}
  }
}

while($null -ne ($line=[Console]::ReadLine())){
  $request=$null
  try {
    if($line.Length -gt 32768){throw 'request_too_large'}
    $request=ConvertFrom-Json -InputObject $line
    $result=Invoke-OwnedRequest $request
    $reply=@{id=$request.id;result=$result}
  }catch{
    $reason=$_.Exception.Message
    if($_.Exception.InnerException.Message -in @('down','up','keyboard','queue','ctrl','not owned','changing foreground')){$reason=$_.Exception.InnerException.Message.Replace(' ','_')}
    if($reason -notmatch '^[a-z_]{3,48}$'){ $reason='ui_error_at_'+$_.InvocationInfo.ScriptLineNumber }
    $reply=@{id=$request.id;error=$reason}
  }
  $line=$null;$request=$null
  [Console]::WriteLine((ConvertTo-Json -Compress -Depth 7 -InputObject $reply))
  [Console]::Out.Flush()
}
