#pragma once
#include <stddef.h>
#include <stdint.h>
typedef void *QueueHandle_t;
typedef struct { int unused; } StaticQueue_t;

#define pdTRUE 1

QueueHandle_t xQueueCreateStatic(size_t length, size_t item_size,
                                 uint8_t *storage, StaticQueue_t *queue);
int xQueueSend(QueueHandle_t queue, const void *item, unsigned ticks);
int xQueueReceive(QueueHandle_t queue, void *item, unsigned ticks);
void vQueueDelete(QueueHandle_t queue);
