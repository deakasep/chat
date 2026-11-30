@echo off
:: Jalankan Asisten PC sebagai Administrator (akses penuh: sfc, DISM, service, install, dll.)
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
call "%~dp0start.bat"
