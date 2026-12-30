@echo off
cd /d "%~dp0"
title GST Desk server
rem Uses "node" from the PATH, or the default Node.js install folder.
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 set "NODE=%ProgramFiles%\nodejs\node.exe"
rem Open the app in the default browser once the server has had a moment to start.
start "" /b cmd /c "timeout /t 3 /nobreak >nul & start "" http://localhost:3000/gst-desk.html"
echo.
echo   GST Desk is starting at http://localhost:3000/gst-desk.html
echo   Keep this window open. Close it (or press Ctrl+C) to stop the server.
echo.
%NODE% server.js
echo.
echo   The server has stopped.
pause
