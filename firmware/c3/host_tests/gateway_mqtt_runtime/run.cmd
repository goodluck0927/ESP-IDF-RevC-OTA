@echo off
setlocal
set "test=%~dp0"
set "main=%~dp0..\..\main"
set "out=%~dp0..\..\build\host_tests\gateway-mqtt-runtime"
if not exist "%out%\." mkdir "%out%" || exit /b 1
pushd "%out%" || exit /b 1
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I"%test%shim" /I"%main%" "%test%test_gateway_mqtt_runtime.c" "%main%\gateway_mqtt_runtime_esp.c" "%main%\gateway_send_pump.c" "%main%\gateway_status_wire.c" "%main%\telemetry_pipeline.c" "%main%\telemetry_capture.c" "%main%\telemetry_delivery.c" "%main%\telemetry_json.c" "%main%\tx_queue.c" /Fe:test_gateway_mqtt_runtime.exe || goto fail
.\test_gateway_mqtt_runtime.exe || goto fail
cl.exe /nologo /std:c17 /utf-8 /W4 /WX /DCONFIG_MQTT_PROTOCOL_5=1 /DCONFIG_MQTT_MSG_ID_INCREMENTAL=1 /I"%test%shim" /I"%main%" "%test%test_gateway_mqtt_esp.c" "%main%\gateway_mqtt_esp.c" /Fe:test_gateway_mqtt_esp.exe || goto fail
.\test_gateway_mqtt_esp.exe || goto fail
popd
exit /b 0
:fail
set "rc=%errorlevel%"
popd
exit /b %rc%
