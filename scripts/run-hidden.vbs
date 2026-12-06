' Run a PowerShell script with no visible console window.
' Keep this file pure ASCII (VBScript reads it as ANSI).
Set sh = CreateObject("WScript.Shell")
ps = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File " & Chr(34) & WScript.Arguments(0) & Chr(34)
For i = 1 To WScript.Arguments.Count - 1
  ps = ps & " " & Chr(34) & WScript.Arguments(i) & Chr(34)
Next
sh.Run ps, 0, False
