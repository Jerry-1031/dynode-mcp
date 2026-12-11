@echo off
setlocal
pushd "%~dp0"

if not exist "node_modules" goto clean_install
if exist "node_modules\.bin\tsc.cmd" goto build

echo Repairing the existing dependency install...
call npm.cmd install --no-audit --no-fund
if errorlevel 1 goto failed
goto build

:clean_install
echo Installing pinned dependencies...
call npm.cmd ci
if errorlevel 1 goto failed

:build
echo Building MCP server from src...
call npm.cmd run build
if errorlevel 1 goto failed

echo Removing development-only dependencies...
call npm.cmd prune --omit=dev
if errorlevel 1 goto failed

echo Build complete. dist is ready and only production dependencies remain.
popd
exit /b 0

:failed
set "BUILD_ERROR=%ERRORLEVEL%"
echo Build failed with exit code %BUILD_ERROR%.
popd
exit /b %BUILD_ERROR%
