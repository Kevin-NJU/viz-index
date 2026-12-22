' Ensure the viz-index service is running, then open the entry page as an app window.
' ASCII only: non-ASCII comments break under the ANSI code page.
' Usage: wscript start-app.vbs [nobrowser|dryrun]
Option Explicit

Dim sh, fso, root, url, i, ok, mode, browser, cmd, profile
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\") - 1)
sh.CurrentDirectory = root
Dim env, port, portPattern
Set env = sh.Environment("PROCESS")
port = env("VIZ_PORT")
If port = "" Then port = env("PORT")
If port = "" Then port = "4320"
Set portPattern = New RegExp
portPattern.Pattern = "^[1-9][0-9]{0,4}$"
If Not portPattern.Test(port) Then WScript.Quit 2
If CLng(port) > 65535 Then WScript.Quit 2
url = "http://127.0.0.1:" & port & "/"
profile = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\VizIndexApp"

mode = ""
If WScript.Arguments.Count > 0 Then mode = LCase(WScript.Arguments(0))

' dryrun is diagnostics only: it does not start the service and does not open a browser,
' and it prints only under cscript (under wscript every Echo would be a message box)
If mode = "dryrun" Then
  ok = Probe(url & "api/health")
  browser = FindBrowser()
  If browser <> "" Then
    cmd = """" & browser & """ --app=" & url & " --window-size=1320,900 --user-data-dir=""" & profile & """"
  Else
    cmd = url
  End If
  If InStr(1, LCase(WScript.FullName), "cscript", 1) > 0 Then
    WScript.Echo "service=" & ok
    WScript.Echo "browser=" & browser
    WScript.Echo "cmd=" & cmd
  End If
  WScript.Quit 0
End If

If Not Probe(url & "api/health") Then
  sh.Run "node server\server.mjs", 0, False
  For i = 1 To 30
    WScript.Sleep 500
    If Probe(url & "api/health") Then Exit For
  Next
End If

ok = Probe(url & "api/health")

browser = FindBrowser()
If browser <> "" Then
  cmd = """" & browser & """ --app=" & url & " --window-size=1320,900 --user-data-dir=""" & profile & """"
Else
  cmd = url
End If

If ok Then
  If mode <> "nobrowser" Then
    On Error Resume Next
    sh.Run cmd, 1, False
    If Err.Number <> 0 Then
      Err.Clear
      MsgBox "Service is ready: " & url, 64, "Viz Index"
    End If
    On Error GoTo 0
  End If
Else
  If mode = "nobrowser" Then WScript.Quit 1
  MsgBox "Service did not start." & vbCrLf & "Run in this folder: node server\server.mjs", 48, "Viz Index"
End If

Function FindBrowser()
  Dim p, cands(5), k, regPaths(1)
  cands(0) = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Google\Chrome\Application\chrome.exe"
  cands(1) = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Google\Chrome\Application\chrome.exe"
  cands(2) = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Google\Chrome\Application\chrome.exe"
  cands(3) = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe"
  cands(4) = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Microsoft\Edge\Application\msedge.exe"
  cands(5) = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Microsoft\Edge\Application\msedge.exe"
  FindBrowser = ""
  For Each p In cands
    If p <> "" Then
      If fso.FileExists(p) Then
        FindBrowser = p
        Exit Function
      End If
    End If
  Next
  regPaths(0) = "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe\"
  regPaths(1) = "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe\"
  For Each k In regPaths
    p = RegDefault(k)
    If p <> "" Then
      If fso.FileExists(p) Then
        FindBrowser = p
        Exit Function
      End If
    End If
  Next
End Function

Function RegDefault(keyPath)
  Dim v
  On Error Resume Next
  v = sh.RegRead(keyPath)
  If Err.Number <> 0 Then
    Err.Clear
    v = ""
  End If
  On Error GoTo 0
  RegDefault = CStr(v)
End Function

' Liveness check: it must be this project's service (response carries the service marker);
' any other 200 on that port does not count.
Function Probe(u)
  Dim o, body
  On Error Resume Next
  Set o = CreateObject("WinHttp.WinHttpRequest.5.1")
  If Err.Number <> 0 Then
    Err.Clear
    Set o = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  End If
  If Err.Number <> 0 Then
    Err.Clear
    Probe = False
    Exit Function
  End If
  o.setTimeouts 1500, 1500, 1500, 1500
  o.Open "GET", u, False
  o.send
  If Err.Number <> 0 Then
    Err.Clear
    Probe = False
    Exit Function
  End If
  body = ""
  If o.Status = 200 Then body = CStr(o.responseText)
  Err.Clear
  On Error GoTo 0
  ' Must match this project's health response prefix exactly (binary compare, must start at position 1);
  ' a bare project name, a different case, or a nested field with the same name does not count.
  Probe = (InStr(1, body, "{""ok"":true,""service"":""viz-index""", 0) = 1)
End Function
