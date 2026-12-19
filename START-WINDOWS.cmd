@echo off
cd /d "%~dp0"
echo Starting OpsPulse. Open http://localhost:8080 in your browser.
call npm.cmd start
pause
