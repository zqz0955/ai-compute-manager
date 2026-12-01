@echo off
setlocal DisableDelayedExpansion
if "%~1"=="" goto usage
if not "%~3"=="" goto usage
if not "%~2"=="" goto site
node "%~dp0server.mjs" --config "%~1"
exit /b %ERRORLEVEL%

:site
node "%~dp0server.mjs" --config "%~1" --site "%~2"
exit /b %ERRORLEVEL%

:usage
echo Usage: start.cmd "C:\absolute\install\config.json" ["C:\absolute\site\site.json"] 1>&2
exit /b 2
