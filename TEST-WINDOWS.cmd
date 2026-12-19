@echo off
cd /d "%~dp0"
call npm.cmd run check
if errorlevel 1 goto end
call npm.cmd test
:end
pause
