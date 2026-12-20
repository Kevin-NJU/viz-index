' Start the viz-index local service if needed, then open the entry page.
' ASCII only: non-ASCII comments break under the ANSI code page.
' Usage: wscript start-server.vbs [nobrowser]
Option Explicit

Dim sh, root, url, i, ok, noBrowser
Set sh = CreateObject("WScript.Shell")
root = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\") - 1)
sh.CurrentDirectory = root
url = "http://127.0.0.1:4320/"

noBrowser = False
If WScript.Arguments.Count > 0 Then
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
  MsgBox "Service did not start." & vbCrLf & "Run in this folder: node server\server.mjs", 48, "Viz Index"
End If

Function Probe(u)
  Dim o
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
  Probe = (o.Status = 200)
  Err.Clear
End Function
