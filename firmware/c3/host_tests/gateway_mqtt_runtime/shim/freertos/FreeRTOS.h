#pragma once

typedef struct { int unused; } portMUX_TYPE;

#define portMUX_INITIALIZE(mux) ((void)(mux))
#define portENTER_CRITICAL(mux) ((void)(mux))
#define portEXIT_CRITICAL(mux) ((void)(mux))
