On Error Resume Next
Set p = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2:Win32_Process.Handle='" & WScript.Arguments(0) & "'")
If Not p Is Nothing And Not IsNull(p.CommandLine) Then WScript.StdOut.Write p.CommandLine
