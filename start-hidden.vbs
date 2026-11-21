' Runs start-server.bat with no console window. A shortcut to this file in the
' Windows Startup folder starts the proxy at login.
Dim objShell, scriptDir
Set objShell = CreateObject("WScript.Shell")
scriptDir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
objShell.Run """" & scriptDir & "start-server.bat""", 0, False
