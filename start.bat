@echo off
chcp 65001 >nul
title Asisten PC (DeepSeek)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [!] Node.js belum terinstal.
  echo      Install dulu dari https://nodejs.org  ^(pilih versi LTS^)
  echo      atau jalankan:  winget install OpenJS.NodeJS.LTS
  echo.
  pause
  exit /b 1
)

node server\index.js
echo.
echo Server berhenti.
pause
