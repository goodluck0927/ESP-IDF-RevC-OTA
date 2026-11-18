@echo off
setlocal
rem W4 gateway_status_wire host evidence: strict MSVC C17 build, run the
rem harness (emitting the request + status fixtures), then re-verify
rem with the REAL backend builder and the LOCAL SHARED CONTRACT parser.
rem Run from a Visual Studio x64 developer prompt with node on PATH.
call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1 || exit /b 2
set "tests=%~dp0"
set "main=%~dp0..\..\main"
set "out=%~dp0..\..\build\host_tests\gateway-status-wire"
if not exist "%out%\." mkdir "%out%" || exit /b 1
pushd "%out%" || exit /b 1

cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_gateway_status_wire.c" "%main%\gateway_status_wire.c" /Fe:test_gateway_status_wire.exe || goto :failed
.\test_gateway_status_wire.exe requests.jsonl statuses.jsonl || goto :failed
node "%tests%verify_status.mjs" requests.jsonl statuses.jsonl || goto :failed
popd
exit /b 0

:failed
set "result=%errorlevel%"
popd
exit /b %result%
