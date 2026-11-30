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
rem Stop goes to the running launcher before any rebuild can change the bytes its workers load.
if [%1]==[stop] goto launch
set "relay_wait=0"
:acquire
rem The open write handle on relay.lock serializes probe, build and launch for this launcher's whole life; Windows releases it when the process exits.
set "relay_owned="
(call :owned %*) 9>>"%~dp0relay.lock"
if defined relay_owned goto restore
rem Another relay.cmd is building or running: reopen its window once it is up.
set "relay_result=3"
if not exist "%~dp0dist\backend\relay.js" goto wait
"%RELAY_NODE%" "%~dp0dist\backend\relay.js" reopen %*
set "relay_result=%ERRORLEVEL%"
if not "%relay_result%"=="3" goto restore
:wait
set /a relay_wait+=1
if %relay_wait% gtr 300 goto busy
"%RELAY_NODE%" -e "setTimeout(() => {}, 1000)"
goto acquire
:busy
echo Relay is still starting in another window.
set "relay_result=1"
goto restore
:owned
set "relay_owned=1"
if not exist "%~dp0dist\backend\relay.js" goto build
rem A live launcher reopens its window; 3 means none is running, so build and start.
"%RELAY_NODE%" "%~dp0dist\backend\relay.js" reopen %*
set "relay_result=%ERRORLEVEL%"
if not "%relay_result%"=="3" exit /b
set "relay_result=1"
:build
"%RELAY_NODE%" --import tsx "%~dp0scripts\build\backend.ts"
if errorlevel 1 (
  echo Relay could not build its backend. Run npm run build:backend and retain the error.
  exit /b
)
:launch
"%RELAY_NODE%" "%~dp0dist\backend\relay.js" %*
set "relay_result=%ERRORLEVEL%"
if defined relay_owned exit /b
goto restore
:invalid
echo Relay accepts no argument, start or stop.
:restore
popd
:done
if not "%relay_result%"=="0" pause
exit /b %relay_result%
