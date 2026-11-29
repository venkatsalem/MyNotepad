@echo off
REM Register "Edit with mynotepad" in the right-click context menu (current user only — no admin needed).
REM Run this from the project root. Re-run after the exe location changes (e.g., after publish).

setlocal

set "EXE="
if exist "%~dp0release\MyNotepad-win32-x64\MyNotepad.exe" set "EXE=%~dp0release\MyNotepad-win32-x64\MyNotepad.exe"
if not defined EXE if exist "%~dp0MyNotepad.exe" set "EXE=%~dp0MyNotepad.exe"
if not defined EXE if exist "%~dp0mynotepad.exe" set "EXE=%~dp0mynotepad.exe"
if not defined EXE if exist "%~dp0bin\Release\net8.0-windows\win-x64\publish\mynotepad.exe" set "EXE=%~dp0bin\Release\net8.0-windows\win-x64\publish\mynotepad.exe"
if not defined EXE if exist "%~dp0bin\Release\net8.0-windows\win-x64\mynotepad.exe" set "EXE=%~dp0bin\Release\net8.0-windows\win-x64\mynotepad.exe"
if not defined EXE if exist "%~dp0bin\Debug\net8.0-windows\win-x64\mynotepad.exe" set "EXE=%~dp0bin\Debug\net8.0-windows\win-x64\mynotepad.exe"

if not defined EXE (
    echo [ERROR] Could not find mynotepad.exe. Build the project first, or place register.bat next to mynotepad.exe.
    exit /b 1
)

echo Registering: %EXE%

REM Files of any extension — "Edit with mynotepad" verb.
reg add "HKCU\Software\Classes\*\shell\Edit with mynotepad" /ve /d "Edit with mynotepad" /f >nul
reg add "HKCU\Software\Classes\*\shell\Edit with mynotepad" /v "Icon" /d "\"%EXE%\",0" /f >nul
reg add "HKCU\Software\Classes\*\shell\Edit with mynotepad\command" /ve /d "\"%EXE%\" \"%%1\"" /f >nul

REM Directory background — "Open mynotepad here" (opens a new tab; folder arg ignored by app).
reg add "HKCU\Software\Classes\Directory\Background\shell\Open mynotepad here" /ve /d "Open mynotepad here" /f >nul
reg add "HKCU\Software\Classes\Directory\Background\shell\Open mynotepad here" /v "Icon" /d "\"%EXE%\",0" /f >nul
reg add "HKCU\Software\Classes\Directory\Background\shell\Open mynotepad here\command" /ve /d "\"%EXE%\"" /f >nul

echo Done. Right-click any file and look for "Edit with mynotepad".
endlocal
