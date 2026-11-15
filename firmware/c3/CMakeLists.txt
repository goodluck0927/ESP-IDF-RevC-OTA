# Top-level project file for the RevC ESP32-C3 OTA firmware (M0).
#
# Build (from a shell with the ESP-IDF v6.1 environment activated):
#   idf.py -B build set-target esp32c3
#   idf.py -B build build          # on memory-constrained hosts: ninja -j4
#
# Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
# SPDX-License-Identifier: Apache-2.0
cmake_minimum_required(VERSION 3.16)

set(PROJECT_VER "0.1.0")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(esp32c3_ota)
