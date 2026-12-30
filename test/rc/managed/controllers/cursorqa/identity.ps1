$ErrorActionPreference='Stop'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DesktopIdentity {
  [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("kernel32.dll")]private static extern uint GetCurrentThreadId();
  [DllImport("user32.dll",CharSet=CharSet.Unicode)]private static extern bool GetUserObjectInformationW(IntPtr handle,int index,StringBuilder buffer,int bytes,out int used);
  public static bool Matches(string expected) {
    var name=new StringBuilder(160);int used;
    return GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()),2,name,name.Capacity*2,out used)&&name.ToString()==expected;
  }
}
'@
if($env:SFTP_CURSOR_QA_DESKTOP -notmatch '^SftpEditorTest_[a-f0-9]{32}$' -or
   ![DesktopIdentity]::Matches($env:SFTP_CURSOR_QA_DESKTOP)){exit 1}
exit 0
