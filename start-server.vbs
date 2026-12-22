' Start the viz-index local service if needed, then open the entry page.
' ASCII only: non-ASCII comments break under the ANSI code page.
' Usage: wscript start-server.vbs [nobrowser|dryrun]
Option Explicit

Dim sh, root, url, i, ok, noBrowser
Set sh = CreateObject("WScript.Shell")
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

noBrowser = False
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "dryrun" Then
    If InStr(1, WScript.FullName, "cscript", 1) > 0 Then WScript.Echo "service=" & Probe(url & "api/health")
    WScript.Quit 0
  End If
  If LCase(WScript.Arguments(0)) = "nobrowser" Then noBrowser = True
End If

If Not Probe(url & "api/health") Then
  sh.Run "node server\server.mjs", 0, False
  For i = 1 To 30
    WScript.Sleep 500
    If Probe(url & "api/health") Then Exit For
  Next
End If

ok = Probe(url & "api/health")
If ok Then
  If Not noBrowser Then
    On Error Resume Next
    sh.Run url, 1, False
    If Err.Number <> 0 Then
      Err.Clear
      MsgBox "Service is ready: " & url, 64, "Viz Index"
    End If
    On Error GoTo 0
  End If
Else
  If noBrowser Then WScript.Quit 1
  MsgBox "Service did not start." & vbCrLf & "Run in this folder: node server\server.mjs", 48, "Viz Index"
End If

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
  Probe = (InStr(1, body, "{""ok"":true,""service"":""viz-index""", 0) = 1)
End Function
