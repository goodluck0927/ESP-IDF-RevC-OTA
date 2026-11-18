@echo off
setlocal
rem Run from a Visual Studio x64 developer prompt with Node on PATH.
where cl.exe >nul 2>&1 || (
  echo cl.exe not found. Use a Visual Studio x64 developer prompt.
  exit /b 2
)
set "tests=%~dp0"
set "main=%~dp0..\main"
set "out=%~dp0..\build\host_tests\modbus-w2"
if not exist "%out%\." mkdir "%out%" || exit /b 1
pushd "%out%" || exit /b 1

node --test "%tests%..\..\..\tools\modbus-simulator\*.test.mjs" || goto :failed
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_modbus_m1.c" "%main%\modbus_rtu.c" "%main%\sensor_profile.c" /Fe:test_modbus_m1.exe || goto :failed
.\test_modbus_m1.exe || goto :failed
node "%tests%gen_modbus_interop.mjs" modbus_interop_frames.h || goto :failed
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" /I. "%tests%test_modbus_interop.c" "%main%\modbus_rtu.c" "%main%\sensor_profile.c" /Fe:test_modbus_interop.exe || goto :failed
.\test_modbus_interop.exe || goto :failed
popd
exit /b 0

:failed
set "result=%errorlevel%"
popd
exit /b %result%
