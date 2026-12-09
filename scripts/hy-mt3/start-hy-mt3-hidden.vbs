' Runs start-hy-mt3.cmd (next to this file) without a console window. Put a shortcut to this file in
' shell:startup to start the local translation server at logon.
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
CreateObject("WScript.Shell").Run """" & dir & "\start-hy-mt3.cmd""", 0, False
