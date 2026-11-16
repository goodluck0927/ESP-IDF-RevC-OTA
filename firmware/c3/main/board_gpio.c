/*
 * board_gpio - DE pins safe-low. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "board_gpio.h"

#include "driver/gpio.h"
#include "esp_log.h"
#include "sdkconfig.h"

static const char *TAG = "board_gpio";

static const int s_de_pins[] = {
    CONFIG_FW_DE1_GPIO,
#if CONFIG_FW_DE2_GPIO >= 0
    CONFIG_FW_DE2_GPIO,
#endif
#if CONFIG_FW_DE3_GPIO >= 0
    CONFIG_FW_DE3_GPIO,
#endif
};

void board_gpio_safe_init(void)
{
    uint64_t mask = 0;
    for (size_t i = 0; i < sizeof(s_de_pins) / sizeof(s_de_pins[0]); i++) {
        int pin = s_de_pins[i];
        if (pin < 0) {
            continue;
        }
        /* level first, then enable output: pin never drives high */
        gpio_set_level((gpio_num_t)pin, 0);
        gpio_config_t io = {
            .pin_bit_mask = 1ULL << pin,
            .mode = GPIO_MODE_OUTPUT,
            .pull_up_en = GPIO_PULLUP_DISABLE,
            .pull_down_en = GPIO_PULLDOWN_DISABLE,
            .intr_type = GPIO_INTR_DISABLE,
        };
        esp_err_t err = gpio_config(&io);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "DE gpio%d config failed %d", pin, err);
            continue;
        }
        gpio_set_level((gpio_num_t)pin, 0);
        mask |= 1ULL << pin;
    }
    ESP_LOGI(TAG, "DE pins low: 0x%08llx", (unsigned long long)mask);
}
