@echo off
setlocal
rem Run from a Visual Studio x64 developer prompt.
where cl.exe >nul 2>&1 || (
  echo cl.exe not found. Use a Visual Studio x64 developer prompt.
  exit /b 2
)
set "tests=%~dp0"
set "main=%~dp0..\..\main"
set "out=%~dp0..\..\build\host_tests\telemetry-delivery"
if not exist "%out%\." (
  mkdir "%out%" || exit /b 1
)
pushd "%out%" || exit /b 1

cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_telemetry_delivery.c" "%main%\telemetry_delivery.c" "%main%\tx_queue.c" /Fe:test_telemetry_delivery.exe || goto :failed
.\test_telemetry_delivery.exe || goto :failed
popd
exit /b 0

:failed
set "result=%errorlevel%"
popd
exit /b %result%
