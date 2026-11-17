# Application component: all firmware sources live in this directory.
#
# Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
# SPDX-License-Identifier: Apache-2.0
idf_component_register(
    SRCS
        "main.c"
        "board_gpio.c"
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
        "net_link.c"
        "ota_state.c"
        "ota_worker.c"
        "rpc_frame.c"
        "semver.c"
        "selfcheck.c"
    INCLUDE_DIRS "."
    REQUIRES
        esp_wifi
        esp_event
        esp_netif
        esp_http_client
        esp_driver_usb_serial_jtag
        esp_driver_gpio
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

# C17 (task requirement)
component_compile_options(-std=gnu17)
