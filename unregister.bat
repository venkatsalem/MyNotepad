@echo off
REM Remove "Edit with mynotepad" and "Open mynotepad here" from the right-click context menu (current user only).

reg delete "HKCU\Software\Classes\*\shell\Edit with mynotepad" /f >nul 2>&1
reg delete "HKCU\Software\Classes\Directory\Background\shell\Open mynotepad here" /f >nul 2>&1

echo Removed mynotepad context menu entries.
