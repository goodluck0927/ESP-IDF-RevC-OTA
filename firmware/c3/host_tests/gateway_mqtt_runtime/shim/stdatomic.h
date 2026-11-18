#pragma once
#include <stdbool.h>
typedef bool atomic_bool;
#define memory_order_acquire 0
#define memory_order_release 0
#define atomic_init(obj, value) (*(obj) = (value))
#define atomic_load_explicit(obj, order) (*(obj))
#define atomic_store_explicit(obj, value, order) (*(obj) = (value))
