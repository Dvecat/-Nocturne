Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = appDir
py = "C:\Users\Admin\AppData\Local\Programs\Python\Python312\pythonw.exe"
If Not fso.FileExists(py) Then py = "pythonw"
shell.Run """" & py & """ """ & appDir & "\desktop\app_host.py"" --log", 0, False
