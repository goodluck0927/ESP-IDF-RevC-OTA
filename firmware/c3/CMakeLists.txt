# Top-level project file for the RevC ESP32-C3 OTA firmware (M0).
#
# Build (from a shell with the ESP-IDF v6.1 environment activated):
#   idf.py -B build set-target esp32c3
#   idf.py -B build build          # on memory-constrained hosts: ninja -j4
#
# Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
# SPDX-License-Identifier: Apache-2.0
cmake_minimum_required(VERSION 3.16)

# Optional MQTT build with an already-resolved ESP-MQTT source directory.
# The regular build does not require a Component Manager dependency.
set(REVC_MQTT_COMPONENT_DIR "" CACHE PATH "Path to the Espressif MQTT component")
if(REVC_MQTT_COMPONENT_DIR)
    if(NOT EXISTS "${REVC_MQTT_COMPONENT_DIR}/include/mqtt_client.h")
        message(FATAL_ERROR "REVC_MQTT_COMPONENT_DIR must point to ESP-MQTT")
    endif()
    list(APPEND EXTRA_COMPONENT_DIRS "${REVC_MQTT_COMPONENT_DIR}")
endif()

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(esp32c3_ota VERSION 0.1.2)
