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
rem Every start's first action is the launcher taking the profile lifetime bind; only its owner builds, and any other start reopens the owner's window.
if exist "%~dp0dist\backend\relay.js" goto launch
rem No bundle yet: the launcher runs from source, takes the bind, builds the bundle under it and starts the bundled backend.
"%RELAY_NODE%" --import tsx "%~dp0scripts\build\backend.ts" launch %*
set "relay_result=%ERRORLEVEL%"
goto restore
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
