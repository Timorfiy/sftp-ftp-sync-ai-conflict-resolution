param(
 [Parameter(Mandatory=$true)][ValidatePattern('^[a-zA-Z0-9._-]{1,60}$')][string]$Stage,
 [Parameter(Mandatory=$true)][guid]$Session,
 [ValidateSet('check','notice','verify','neighbor','multi','hooks','trust','disabled')][string]$Mode='verify'
)
$ErrorActionPreference='Stop'
$root=(Get-Item -LiteralPath $PSScriptRoot).Parent.FullName
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$worker=if($Mode -in @('multi','hooks','trust','disabled')){'installed-roots-worker.js'}else{'installed-cursor-ui-worker.js'}
$script=Join-Path $root $worker
if($Stage.Contains('..') -or !$node -or !(Test-Path -LiteralPath $script -PathType Leaf)){throw 'Invalid local fixture request.'}
$desktop='SftpEditorTest_'+$Session.ToString('N')
$env:SFTP_CURSOR_QA_DESKTOP=$desktop
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;

public static class IsolatedEditorDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct Startup {
    public int cb;
    public string reserved,desktop,title;
    public uint x,y,width,height,columns,lines,fill,flags;
    public short show,cbReserved;
    public IntPtr pReserved,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct Process {public IntPtr process,thread; public uint pid,tid;}
  [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  private static extern IntPtr CreateDesktopW(string name,IntPtr device,IntPtr mode,uint flags,uint access,IntPtr security);
  [DllImport("user32.dll")]private static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  private static extern bool CreateProcessW(string exe,StringBuilder args,IntPtr processAttr,IntPtr threadAttr,
      bool inherit,uint flags,IntPtr env,string cwd,ref Startup si,out Process child);
  [DllImport("kernel32.dll")]private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")]private static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("kernel32.dll")]private static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
  public static int Run(string name,string node,string file,string root,string stage,string session,string mode) {
    // Read/create/enumerate/write window objects. No desktop switching, hooks,
    // shell integration or broad access to other desktops.
    IntPtr desktop=CreateDesktopW(name,IntPtr.Zero,IntPtr.Zero,0,0xC3,IntPtr.Zero);
    if(desktop==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      var si=new Startup{cb=Marshal.SizeOf(typeof(Startup)),desktop=name,flags=0x81,show=0};
      var commandLine=new StringBuilder("\""+node+"\" \""+file+"\" "+stage+" cursor "+session+" "+mode);
      Process child;
      if(!CreateProcessW(node,commandLine,IntPtr.Zero,IntPtr.Zero,false,0x08000000,IntPtr.Zero,root,ref si,out child))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        WaitForSingleObject(child.process,0xffffffff);
        uint code; return GetExitCodeProcess(child.process,out code)?(int)code:1;
      }finally{CloseHandle(child.thread);CloseHandle(child.process);}
    }finally{CloseDesktop(desktop);}
  }
}
'@
exit [IsolatedEditorDesktop]::Run($desktop,$node,$script,$root,$Stage,$Session.ToString('D'),$Mode)
