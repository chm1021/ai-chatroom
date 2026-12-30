@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\hub-ctl.ps1" -Action stop
timeout /t 2 /nobreak >nul
