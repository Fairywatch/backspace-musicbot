@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Bot musique Backspace
if not exist node_modules (
  echo Installation des dependances...
  call npm install
)
call npm start
echo.
echo Le bot s'est arrete.
pause
