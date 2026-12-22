@echo off
setlocal
pushd "%~dp0" || exit /b 1
if exist AgentLinker.exe goto launch
set "CSC=%SystemRoot%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" goto failed
"%CSC%" /nologo /codepage:65001 /target:winexe /optimize+ /win32icon:AgentLinker.ico /out:AgentLinker.exe /r:System.dll /r:System.Core.dll /r:System.Web.Extensions.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll AgentLinker.cs Link.cs
if errorlevel 1 goto failed
:launch
start "" "%CD%\AgentLinker.exe"
popd
exit /b 0
:failed
echo Extract the ZIP into a writable folder and check .NET Framework 4.8.
echo You can also use the terminal instructions in Agent Linker.
popd
pause
exit /b 1
