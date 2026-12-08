@echo off
set "BRIDGE=%USERPROFILE%\.pixinsight-mcp\bridge"
if exist "%BRIDGE%\pause" del /f /q "%BRIDGE%\pause"
echo PixInsight MCP watcher resumed.
if /I not "%~1"=="/q" pause
