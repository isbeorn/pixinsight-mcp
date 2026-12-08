@echo off
set "BRIDGE=%USERPROFILE%\.pixinsight-mcp\bridge"
if not exist "%BRIDGE%" mkdir "%BRIDGE%"
type nul > "%BRIDGE%\pause"
echo PixInsight MCP watcher paused (%BRIDGE%\pause created).
if /I not "%~1"=="/q" pause
