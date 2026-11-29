' Runs start-intercept.bat with no console window (used by tools\watchdog.ps1).
Dim objShell, scriptDir
Set objShell = CreateObject("WScript.Shell")
scriptDir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
objShell.Run """" & scriptDir & "start-intercept.bat""", 0, False
