@echo off
setlocal
rem W4 telemetry_json host evidence: strict MSVC C17 build, run the C
rem harness (emitting the seven records), then verify every record with
rem the LOCAL SHARED CONTRACT parser (packages/contracts telemetry.ts).
rem Run from a Visual Studio x64 developer prompt with node on PATH.
call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1 || exit /b 2
set "tests=%~dp0"
set "main=%~dp0..\..\main"
set "out=%~dp0..\..\build\host_tests\telemetry-json"
if not exist "%out%\." mkdir "%out%" || exit /b 1
pushd "%out%" || exit /b 1

cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_telemetry_json.c" "%main%\telemetry_json.c" /Fe:test_telemetry_json.exe || goto :failed
.\test_telemetry_json.exe records.jsonl || goto :failed
node "%tests%verify_records.mjs" records.jsonl || goto :failed
popd
exit /b 0

:failed
set "result=%errorlevel%"
popd
exit /b %result%