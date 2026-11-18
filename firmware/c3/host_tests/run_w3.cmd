@echo off
setlocal
rem Run from a Visual Studio x64 developer prompt.
where cl.exe >nul 2>&1 || (
  echo cl.exe not found. Use a Visual Studio x64 developer prompt.
  exit /b 2
)
set "tests=%~dp0"
set "main=%~dp0..\main"
set "out=%~dp0..\build\host_tests\w3"
if not exist "%out%\." (
  mkdir "%out%" || exit /b 1
)
pushd "%out%" || exit /b 1

cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_bus_schedule.c" "%main%\bus_schedule.c" /Fe:test_bus_schedule.exe || goto :failed
.\test_bus_schedule.exe || goto :failed
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_tx_queue.c" "%main%\tx_queue.c" /Fe:test_tx_queue.exe || goto :failed
.\test_tx_queue.exe || goto :failed
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_bus_admission.c" "%main%\bus_admission.c" "%main%\bus_schedule.c" /Fe:test_bus_admission.exe || goto :failed
.\test_bus_admission.exe || goto :failed
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%bus_uart\test_bus_uart.c" "%main%\bus_uart.c" "%main%\modbus_rtu.c" /Fe:test_bus_uart.exe || goto :failed
.\test_bus_uart.exe || goto :failed
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%bus_task\test_bus_task.c" "%main%\bus_task.c" "%main%\bus_uart.c" "%main%\modbus_rtu.c" "%main%\sensor_profile.c" "%main%\bus_schedule.c" "%main%\bus_admission.c" /Fe:test_bus_task.exe || goto :failed
.\test_bus_task.exe || goto :failed
popd
exit /b 0

:failed
set "result=%errorlevel%"
popd
exit /b %result%
