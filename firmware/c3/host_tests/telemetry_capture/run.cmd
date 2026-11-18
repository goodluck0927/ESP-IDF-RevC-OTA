@echo off
setlocal
rem W4 telemetry_capture host evidence: strict MSVC C17 build of the
rem bridge + REAL accepted modules (telemetry_json encoder, tx_queue),
rem run the harness (emitting live + replayed records), then re-verify
rem every record with the LOCAL SHARED CONTRACT parser
rem (packages/contracts telemetry.ts).
rem Run from a Visual Studio x64 developer prompt with node on PATH.
call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1 || exit /b 2
set "tests=%~dp0"
set "main=%~dp0..\..\main"
set "out=%~dp0..\..\build\host_tests\telemetry-capture"
if not exist "%out%\." mkdir "%out%" || exit /b 1
pushd "%out%" || exit /b 1

cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%main%" "%tests%test_telemetry_capture.c" "%main%\telemetry_capture.c" "%main%\telemetry_json.c" "%main%\tx_queue.c" /Fe:test_telemetry_capture.exe || goto :failed
.\test_telemetry_capture.exe records.jsonl || goto :failed
node "%tests%verify_capture.mjs" records.jsonl || goto :failed
popd
exit /b 0

:failed
set "result=%errorlevel%"
popd
exit /b %result%
