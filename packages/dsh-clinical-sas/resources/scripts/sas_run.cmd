@echo off
rem ---------------------------------------------------------------------------
rem  sas_run.cmd - run SAS 9.4 batch jobs safely inside the DSH file sandbox.
rem
rem  Usage:  scripts\sas_run.cmd <file.sas> [u8-config-file]
rem
rem  Why not a raw one-liner:
rem    * default site config puts SASUSER in Documents\My SAS Files, which the
rem      sandbox cannot write -> SASXKINI PHASE 3 fails (exit 111/112) and no
rem      .log file is produced at all;
rem    * in cmd, "job & echo %ERRORLEVEL%" expands the variable at parse time,
rem      so it prints a stale 0 and a failure looks like SAS_EXIT=0;
rem    * -batch -noterminal keeps the GUI subsystem from popping a modal window
rem      and hanging forever.
rem  This script pins -work/-sasuser next to the .sas file (inside the
rem  workspace) and reads the real exit code on its own line.
rem ---------------------------------------------------------------------------
setlocal EnableExtensions
set "EXE=C:\Program Files\SASHome\SASFoundation\9.4\sas.exe"

if "%~1"=="" goto :usage
if not exist "%~f1" (
  echo ERROR: SAS file not found: %~f1
  exit /b 2
)
if not exist "%EXE%" (
  echo ERROR: sas.exe not found: %EXE%
  exit /b 127
)

set "SRC=%~f1"
set "CFG=%~2"
set "BASE=%~dpn1"
set "LOG=%BASE%.log"
set "LST=%BASE%.lst"
set "WORK=%~dp1saswork"
set "SASUSER=%~dp1sasuser"

if not exist "%WORK%" mkdir "%WORK%" >nul 2>&1
if not exist "%SASUSER%" mkdir "%SASUSER%" >nul 2>&1
if exist "%LOG%" del /q "%LOG%" >nul 2>&1
if exist "%LST%" del /q "%LST%" >nul 2>&1

if not "%CFG%"=="" goto :withcfg

"%EXE%" -batch -nosplash -noterminal -sysin "%SRC%" -log "%LOG%" -print "%LST%" -work "%WORK%" -sasuser "%SASUSER%"
goto :after

:withcfg
if not exist "%CFG%" (
  echo ERROR: config not found: %CFG%
  exit /b 2
)
"%EXE%" -batch -nosplash -noterminal -CONFIG "%CFG%" -sysin "%SRC%" -log "%LOG%" -print "%LST%" -work "%WORK%" -sasuser "%SASUSER%"
goto :after

:after
set "CODE=%ERRORLEVEL%"
echo SAS_EXIT=%CODE%

if not exist "%LOG%" (
  echo NO_LOG: SAS died before opening the log - kernel init failure.
  echo         Make sure -sasuser/-work point inside the workspace and are writable.
  exit /b %CODE%
)

set "ERR=0"
for /f "usebackq delims=" %%n in (`findstr /b /c:"ERROR" "%LOG%" ^| find /c /v ""`) do set "ERR=%%n"
set "WARN=0"
for /f "usebackq delims=" %%n in (`findstr /b /c:"WARNING" "%LOG%" ^| find /c /v ""`) do set "WARN=%%n"
echo ERROR_LINES=%ERR%  WARNING_LINES=%WARN%
if not "%ERR%"=="0" echo NOTE: log may be GBK euc-cn or UTF-8 - decode before reading Chinese text.
exit /b %CODE%

:usage
echo Usage: %~nx0 ^<file.sas^> [u8-config-file]
echo Example: scripts\sas_run.cmd work\job.sas
echo          scripts\sas_run.cmd adqs.sas "C:\Program Files\SASHome\SASFoundation\9.4\nls\u8\sasv9.cfg"
exit /b 2