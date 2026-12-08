@echo off
set "BRIDGE=%USERPROFILE%\.pixinsight-mcp\bridge"
if not exist "%BRIDGE%" mkdir "%BRIDGE%"
type nul > "%BRIDGE%\shutdown"
echo Shutdown signal sent to PixInsight MCP watcher.
if /I not "%~1"=="/q" pause
