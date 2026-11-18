@echo off
setlocal
rem W6 bus diagnostics host evidence: strict MSVC C17 build of the REAL
rem acquisition composition and fake UART. No Windows serial port is opened.
call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1 || exit /b 2
set "tests=%~dp0"
set "main=%~dp0..\..\main"
set "out=%~dp0..\..\build\host_tests\bus-task"
if not exist "%out%\." mkdir "%out%" || exit /b 1
pushd "%out%" || exit /b 1

cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" ^
    "%tests%test_bus_task.c" "%main%\bus_task.c" "%main%\bus_uart.c" ^
    "%main%\bus_schedule.c" "%main%\bus_admission.c" "%main%\modbus_rtu.c" ^
    "%main%\sensor_profile.c" /Fe:test_bus_task.exe || goto :failed
.\test_bus_task.exe || goto :failed
popd
exit /b 0

:failed
set "result=%errorlevel%"
popd
exit /b %result%
