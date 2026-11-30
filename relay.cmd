@echo off
setlocal
set "relay_result=1"
if not defined RELAY_NODE set "RELAY_NODE=%~dp0tools\node\node.exe"
if not exist "%RELAY_NODE%" (
  echo Set RELAY_NODE to the full path of your portable Node 26 node.exe.
  goto done
)
pushd "%~dp0"
if errorlevel 1 goto done
rem Relay accepts exactly no argument, start or stop, as relay.js does; anything else, including an explicit "" or START, fails before it can build or reach a live launcher.
if not [%2]==[] goto invalid
if [%1]==[] goto valid
if [%1]==[start] goto valid
if [%1]==[stop] goto valid
goto invalid
:valid
rem relay.js takes the profile lifetime bind before it builds, so only the owner of that bind rebuilds; any other start reopens the owner's window.
if exist "%~dp0dist\backend\relay.js" goto launch
if [%1]==[stop] goto launch
rem A cold checkout has no launcher to hold the bind yet, so it builds the first bundle here.
"%RELAY_NODE%" --import tsx "%~dp0scripts\build\backend.ts"
if errorlevel 1 (
  echo Relay could not build its backend. Run npm run build:backend and retain the error.
  goto restore
)
:launch
"%RELAY_NODE%" "%~dp0dist\backend\relay.js" %*
set "relay_result=%ERRORLEVEL%"
goto restore
:invalid
echo Relay accepts no argument, start or stop.
:restore
popd
:done
if not "%relay_result%"=="0" pause
exit /b %relay_result%
