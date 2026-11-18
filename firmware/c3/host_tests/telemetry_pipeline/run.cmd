@echo off
setlocal
rem Run from a Visual Studio x64 developer prompt.
set "tests=%~dp0"
set "main=%~dp0..\..\main"
set "out=%~dp0..\..\build\host_tests\telemetry-pipeline"
if not exist "%out%\." mkdir "%out%" || exit /b 1
pushd "%out%" || exit /b 1
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_telemetry_pipeline.c" "%main%\telemetry_pipeline.c" "%main%\telemetry_capture.c" "%main%\telemetry_delivery.c" "%main%\telemetry_json.c" "%main%\tx_queue.c" /Fe:test_telemetry_pipeline.exe || exit /b 1
.\test_telemetry_pipeline.exe
exit /b %errorlevel%
