# Application component: all firmware sources live in this directory.
#
# Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
# SPDX-License-Identifier: Apache-2.0
if(REVC_MQTT_COMPONENT_DIR)
    set(revc_mqtt_sources gateway_mqtt_esp.c gateway_mqtt_runtime_esp.c
        gateway_send_pump.c gateway_status_wire.c)
    get_filename_component(revc_mqtt_component "${REVC_MQTT_COMPONENT_DIR}" NAME)
endif()

idf_component_register(
    SRCS
        "main.c"
        "board_gpio.c"
        "bus_admission.c"
        "bus_schedule.c"
        "bus_task.c"
        "bus_uart.c"
        "config_store.c"
        "confirm_policy.c"
        "crc32.c"
        "ev_ring.c"
        "fw_config.c"
        "layout_detect.c"
        "maint_auth.c"
        "maint_rpc.c"
        "manifest.c"
        "mini_json.c"
        "modbus_rtu.c"
        "net_link.c"
        "ota_state.c"
        "ota_worker.c"
        "rpc_frame.c"
        "semver.c"
        "sensor_profile.c"
        "selfcheck.c"
        "telemetry_capture.c"
        "telemetry_delivery.c"
        "telemetry_json.c"
        "telemetry_pipeline.c"
        "tx_queue.c"
        ${revc_mqtt_sources}
    INCLUDE_DIRS "."
    REQUIRES
        esp_wifi
        esp_event
        esp_netif
        esp_http_client
        esp_driver_usb_serial_jtag
        esp_driver_gpio
        esp_driver_uart
        nvs_flash
        app_update
        esp_partition
        esp_app_format
        mbedtls
        esp_timer
        esp_system
        esp_hw_support
        spi_flash
        log
        heap
        lwip
)

if(REVC_MQTT_COMPONENT_DIR)
    target_link_libraries(${COMPONENT_LIB} PRIVATE "idf::${revc_mqtt_component}")
    target_compile_definitions(${COMPONENT_LIB} PRIVATE REVC_MQTT_ENABLED=1)
endif()

# C17 (task requirement)
component_compile_options(-std=gnu17)

# The C3 M1 byte pools hold only a few full-size telemetry records. Keep the
# portable host-test defaults (512 replay entries / 128 queue records), but
# avoid carrying their unused metadata arrays in the target acquisition object.
target_compile_definitions(${COMPONENT_LIB} PRIVATE
    TD_MAX_ENTRIES=32
    TD_DEFAULT_ENTRIES=32
    TX_QUEUE_MAX_RECORDS=4
    TX_QUEUE_DEFAULT_RECORDS=4)
