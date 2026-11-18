/*
 * bus_task - sole-owner five-endpoint RevC acquisition composition (design
 * 系统设计文档.md §2/§4.2/§4.3/§5.1/§5.2/§9.2, docs/project-status.md).
 * SCOPE: composes the ACCEPTED portable cores — bus_schedule (due-first /
 * healthy-first scheduling, failure streaks, 5 s backoff, no catch-up),
 * bus_admission (startup period plan + healthy 32-gap P95 overage events),
 * bus_uart (UART1 RS485 transactions, DE discipline, per-channel
 * quarantine) and the W2 modbus_rtu / sensor_profile codecs — into one
 * deterministic acquisition loop. It is NOT the ESP-IDF app: no auto-start,
 * no startup hook, no CMake/main.c/Kconfig changes here; the caller drives
 * bus_task_step() (host harness with a fake clock/driver) or the optional
 * compile-verified FreeRTOS wrapper at the bottom.
 *
 * Fixed endpoint map (§4.3, validated, never written to devices):
 *   slot 0  light-1  J9/channel 2 addr 1  mt_light            FC03 0x000A x1
 *   slot 1  light-2  J9/channel 2 addr 3  mt_light            FC03 0x000A x1
 *   slot 2  air-th   J11/channel 3 addr 2 tastek_th           FC03 0x0000 x2
 *   slot 3  co2-1    J11/channel 3 addr 1 co2_u16_candidate   FC03 0x0000 x1
 *   slot 4  soil-th  J11/channel 3 addr 4 mt40_soil_candidate FC03 0x0002 x2
 * J7/channel 1 stays out of M1 polling (enforced by bus_uart). All traffic
 * is read-only FC03/FC42; the same station address on J9 and J11 is fully
 * independent (A02). Candidate drivers stay candidate.
 *
 * MT light parameter plan (§5.2): each light endpoint runs a bounded phase
 * machine RANGE (FC42 0x0045) -> CORRECTION (FC42 0x0044) -> SAMPLE. Both
 * parameters are read INDEPENDENTLY per endpoint before any light sample
 * can decode valid; values are fed to sensor_profile_light_param (which
 * validates 0x0030/0x0031 and 500..1500 and clears flags on contradicting
 * output). Parameters are NEVER inferred from sensor readings, and the
 * correction is verify-only (never multiplied into lux).
 *
 * One UART transaction per step. Failure/retry/period semantics come from
 * the accepted scheduler: a failed transaction is never retried in place;
 * the next probe is deferred by the accepted period; after 3 consecutive
 * failures the endpoint probes every 5 s (backoff); a valid recovery
 * clears the streak and resets the admission window (recovery gap
 * excluded). Missed windows are collapsed, never made up (no catch-up
 * burst). Quality-invalid decodes (out-of-range / sentinel) keep the
 * transport healthy but emit NO sample; Modbus exception replies and bus
 * failures follow the failure path.
 *
 * SAMPLE CADENCE vs TRANSPORT (§9.2): actual_interval_ms is the interval
 * between consecutive VALID sample decodes of the same endpoint. This
 * composition tracks it SEPARATELY from scheduler transaction completions:
 * FC42 parameter transactions and quality-invalid decodes complete the
 * transport (scheduling, streaks and backoff unchanged) but never seed a
 * sample gap and never add an admission-window gap. A valid sample's gap
 * spans any intervening invalid/fault time (true time since the last
 * valid reading); the sample itself always reports that true gap.
 * QUALITY-DEGRADED SPANS: a quality-invalid decode sets a per-endpoint
 * quality_span mark (the scheduler's valid completion carries NO
 * recovered flag for it). The FIRST valid sample after such a span
 * synthesizes the recovery reset — the healthy window is cleared and the
 * fault/quality-spanning gap is EXCLUDED from healthy P95 (exactly like
 * a transport recovery, §9.2 恢复先重置窗口); transport recovery and
 * explicit re-admission clear the mark the same way. Only VALID samples
 * feed the healthy window. A sustained P95 overage latches ONE capacity
 * event per run — periods NEVER grow automatically. Re-admission is the
 * explicit bus_task_readmit() call (caller policy may adjust bt->cfg
 * first).
 *
 * Delivery: exactly ONE bounded caller-provided NONBLOCKING sink callback
 * per valid sample (including unchanged values on successive valid reads,
 * each with its own captured time and sequence). The sink must not wait on
 * disk/network/PUBACK; SINK_FULL is recorded as an explicit diagnostic
 * outcome for a future offline handoff — no offline cache is implemented
 * or claimed here, and nothing retries or blocks.
 *
 * Quarantine gating: before each select, channel gates are synced from
 * bus_uart quarantine state — timed quarantine gates the channel until its
 * assumed late bound; HARD quarantine (late_bound_ms == 0) gates the
 * channel to BUS_TASK_GATE_CLOSED (UINT64_MAX) until the trusted explicit
 * bus_task_maintenance_clear(). The other channel proceeds. When all
 * channels are gated, step returns IDLE with next_wake = UINT64_MAX and
 * performs no bus action (no spin); timeout history stays in the UART
 * counters. Acquisition failures are confined to this module's metadata
 * and can never affect M0 OTA local confirmation (no OTA dependency).
 *
 * Portability: C17, caller-owned fixed-capacity state, no heap, no global
 * mutable state, no locks; the core only calls the composed APIs and the
 * sink. Time is caller-supplied monotonic ms; backwards time is rejected
 * without mutation. Admission occupation values are LABELED ESTIMATES
 * until real line-time measurements land (W5/W6); device floors and the
 * late bound are explicit caller inputs, never inferred.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_BUS_TASK_H
#define FW_BUS_TASK_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "bus_admission.h"
#include "bus_schedule.h"
#include "bus_uart.h"
#include "sensor_profile.h"

#ifdef ESP_PLATFORM
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define BUS_TASK_ENDPOINTS 5u
#define BUS_TASK_GATE_CLOSED UINT64_MAX /* hard-quarantine channel gate */

/* ---- results ---- */

typedef enum {
    BUS_TASK_OK = 0,
    BUS_TASK_ERR_NULL,   /* required pointer was NULL */
    BUS_TASK_ERR_ARGS,   /* invalid configuration / argument */
    BUS_TASK_ERR_TIME,   /* now went backwards; no state change */
    BUS_TASK_ERR_STATE,  /* not initialized or internal compose failure */
} bus_task_status_t;

const char *bus_task_status_str(bus_task_status_t st);

/* ---- configuration (explicit, finite; nothing inferred) ---- */

typedef struct {
    uint32_t configured_interval_ms; /* requested target (> 0) */
    uint32_t device_min_interval_ms; /* device floor, explicit input (> 0) */
    uint64_t occupation_us;          /* healthy per-transaction line-time
                                      * ESTIMATE (labeled) until measured */
} bus_task_ep_config_t;

typedef struct {
    bus_task_ep_config_t ep[BUS_TASK_ENDPOINTS]; /* slot order = fixed map */
    uint32_t limit_permille;       /* bus utilization budget 1..1000 */
    uint32_t max_admitted_ms;      /* admission ceiling (> 0) */
    uint32_t sustain_threshold;    /* consecutive P95 overages per event */
    uint16_t co2_limit_ppm;        /* CO2 software bound <= 10000 */
    uint32_t owner_id;             /* UART owner token (!= 0) */
    uint32_t rx_timeout_ms;        /* 50..2000, complete-frame deadline */
    uint32_t tx_timeout_ms;        /* >= 1 */
    uint32_t trailing_wait_ms;     /* >= 1 */
    uint32_t pre_tx_quiet_max_ms;  /* >= BUS_UART_T35_WAIT_MS */
    uint32_t late_bound_ms;        /* assumed late response; 0 = hard
                                    * fail-closed quarantine until clear */
} bus_task_config_t;

/* Labeled defaults: target 200 ms per endpoint (design §2 default), device
 * floors 100 ms (ASSUMPTION, caller must confirm per device), occupation
 * 23000/23000/25000/23000/25000 us (SYNTHETIC §2/§5.1 line-time estimates:
 * 15/17-byte transactions + two 3.5-char gaps, rounded up — NOT measured),
 * budget 800 permille (ASSUMPTION incl. headroom), ceiling 60000 ms (§2
 * configurable range), sustain 3 (ASSUMPTION), CO2 bound 10000 ppm (§5.2),
 * UART policy 300/100/5/50 ms and late bound 0 (fail closed). */
bus_task_config_t bus_task_config_default(void);

/* ---- sample delivery ---- */

typedef enum {
    BUS_TASK_SINK_OK = 0,   /* delivered (e.g. copied into tx_queue) */
    BUS_TASK_SINK_FULL,     /* refused: caller must hand off offline;
                             * recorded, never retried or blocked on */
    BUS_TASK_SINK_ERROR,    /* refused: diagnostic */
} bus_task_sink_result_t;

/* Typed sample output, sufficient for future telemetry serialization and
 * tx_queue handoff. captured_ms = monotonic register-read completion time
 * (the now passed to the scheduler completion); completed_ms = monotonic
 * emission time of this step. raw[] are the parsed FC03 words (wire order);
 * sample carries the W2 decode (fields/units/quality/candidate).
 * actual_interval_ms is this endpoint's gap since its LAST VALID SAMPLE:
 * FC42 parameter transactions and quality-invalid decodes never seed or
 * reset it (transport completions are tracked separately). */
typedef struct {
    size_t endpoint;               /* fixed-map slot */
    uint8_t channel;               /* 2 = J9, 3 = J11 */
    uint8_t addr;                  /* station address */
    sensor_driver_id_t driver;
    bool candidate;                /* co2/soil stay candidate */
    uint64_t seq;                  /* per-endpoint emission sequence (1..) */
    uint64_t captured_ms;
    uint64_t completed_ms;
    uint32_t accepted_interval_ms;
    bool has_actual_interval_ms;   /* a previous valid sample exists */
    uint64_t actual_interval_ms;   /* gap since that sample */
    uint64_t schedule_lag_ms;
    /* True transaction timing: transaction_start_ms is sampled immediately
     * before bus_uart_transact() (before route/flush/pre-TX quiet); the
     * completion stamp is sampled after DE has been released. captured and
     * completed retain their original register-read/emission meanings. */
    bool has_transaction_timing;
    uint64_t transaction_start_ms;
    uint64_t transaction_completed_ms;
    uint16_t raw[2];
    size_t raw_count;
    sensor_sample_t sample;        /* W2 decode, quality == SENSOR_OK */
} bus_task_sample_t;

/* Exactly one bounded NONBLOCKING callback per valid sample. Must not wait
 * on disk/network/PUBACK and must not call back into bus_task. */
typedef bus_task_sink_result_t (*bus_task_sink_fn)(void *ctx,
                                                   const bus_task_sample_t *s);

/* ---- per-endpoint phase machine ---- */

typedef enum {
    BUS_TASK_PHASE_RANGE = 0,   /* light: FC42 0x0045 (independent) */
    BUS_TASK_PHASE_CORRECTION,  /* light: FC42 0x0044 (independent) */
    BUS_TASK_PHASE_SAMPLE,      /* FC03 sample (all drivers) */
} bus_task_phase_t;

/* ---- step outcomes ---- */

typedef enum {
    BUS_TASK_STEP_IDLE = 0,  /* nothing eligible; sleep to next_wake_ms */
    BUS_TASK_STEP_SAMPLE,    /* valid sample emitted (sink result in out) */
    BUS_TASK_STEP_PARAM,     /* MT light parameter acquired/validated */
    BUS_TASK_STEP_INVALID,   /* bus ok, decode/param value invalid: no sample */
    BUS_TASK_STEP_FAILURE,   /* bus transaction failed (typed uart status) */
} bus_task_step_kind_t;

typedef struct {
    bus_task_step_kind_t kind;
    bool has_next_wake_ms;         /* IDLE */
    uint64_t next_wake_ms;         /* IDLE; UINT64_MAX when all gated */
    size_t endpoint;
    uint8_t channel;
    uint8_t addr;
    bus_uart_status_t uart_status; /* FAILURE: typed transport result */
    sensor_status_t decode_status; /* INVALID / exception classification */
    modbus_status_t frame_status;  /* FAILURE: parser result if reached */
    uint8_t exception_code;        /* Modbus exception code when present */
    uint16_t param_reg;            /* PARAM: 0x0044 / 0x0045 */
    uint16_t param_value;          /* PARAM: validated device value */
    bus_sched_completion_t completion; /* scheduler metadata (all but IDLE) */
    bool capacity_event;           /* admission latched an event this update */
    bus_task_sample_t sample;      /* SAMPLE */
    bus_task_sink_result_t sink;   /* SAMPLE: delivery outcome */
} bus_task_step_out_t;

/* ---- caller-owned state ---- */

typedef struct {
    sensor_profile_t profile;
    bus_task_phase_t phase;
    /* Sample cadence baseline (§9.2): completion time of this endpoint's
     * last VALID FC03 sample decode. Parameter transactions and
     * quality-invalid decodes never touch it; failures freeze it. */
    bool has_last_sample_ms;
    uint64_t last_sample_ms;
    bool has_last_sample_gap;    /* the latest valid sample had a predecessor */
    uint64_t last_sample_gap_ms; /* gap that sample reported */
    bool quality_span;           /* a quality-invalid decode occurred since
                                  * the last valid sample: the next valid
                                  * sample must reset the healthy window */
    uint64_t samples;       /* valid emissions */
    uint64_t invalids;      /* invalid decodes / param values */
    uint64_t failures;      /* failed bus transactions */
    uint64_t sink_full;     /* sink refusals (FULL or ERROR) */
    uint64_t seq;           /* per-endpoint emission sequence */
} bus_task_ep_state_t;

typedef struct {
    uint64_t transactions;
    uint64_t busy_us;
    uint64_t last_start_ms;
    uint64_t last_complete_ms;
    bool has_last;
    bool saturated;
} bus_task_channel_timing_t;

typedef struct {
    bus_task_config_t cfg;
    bus_uart_t uart;
    bus_schedule_t sched;
    bus_admission_t adm;
    bus_task_ep_state_t ep[BUS_TASK_ENDPOINTS];
    bus_task_sink_fn sink;
    void *sink_ctx;
    uint64_t last_now_ms;
    uint64_t capacity_events;  /* lifetime latched admission events */
    uint64_t steps;            /* transactions attempted */
    bus_task_channel_timing_t channel_timing[BUS_UART_CHAN_MAX];
    bool initialized;
} bus_task_t;

/* ---- observability ---- */

typedef struct {
    uint8_t channel;
    uint8_t addr;
    sensor_driver_id_t driver;
    bool candidate;
    uint32_t configured_interval_ms;
    uint32_t device_min_interval_ms;
    uint32_t accepted_interval_ms;
    uint64_t next_due_ms;
    uint32_t fail_streak;
    bool in_backoff;
    bool has_last_lag_ms;
    uint64_t last_lag_ms;
    bool has_actual_interval_ms;      /* sample cadence (last valid sample) */
    uint64_t last_actual_interval_ms; /* gap reported by that sample */
    bus_task_phase_t phase;
    bool params_valid;      /* light: both FC42 params validated */
    uint16_t range_code;
    uint16_t correction;
    uint64_t samples;
    uint64_t invalids;
    uint64_t failures;
    uint64_t sink_full;
    size_t window_count;
    bool window_full;
    bool window_degraded;
    bool has_p95;
    uint64_t p95_ms;
    bool capacity_pending;
    uint64_t window_events;
} bus_task_ep_stats_t;

typedef struct {
    bus_uart_chan_stats_t uart;   /* timeout/error history is preserved */
    bool gate_closed;             /* hard quarantine gate */
    bool quarantine_hard;
    bool quarantine_active;
    uint64_t quarantine_until_ms;
    uint32_t late_bound_ms;
    bus_task_channel_timing_t timing;
} bus_task_chan_stats_t;

typedef struct {
    uint64_t now_ms;
    uint64_t steps;
    uint64_t capacity_events;
    bus_task_ep_stats_t ep[BUS_TASK_ENDPOINTS];
    bus_task_chan_stats_t chan[BUS_UART_CHAN_MAX];
} bus_task_stats_snapshot_t;

/* ---- operations ---- */

/* Validate the explicit configuration, compute the admission plan, and
 * initialize UART/scheduler/admission/profiles. No transaction is run and
 * nothing auto-starts. sink is required (exactly one delivery callback).
 * On any error *bt is completely untouched. now_ms seeds the scheduler. */
bus_task_status_t bus_task_init(bus_task_t *bt, const bus_task_config_t *cfg,
                                const bus_uart_ops_t *uart_ops,
                                bus_task_sink_fn sink, void *sink_ctx,
                                uint64_t now_ms);

/* Run ONE scheduling step at now_ms: at most one UART transaction, or an
 * IDLE outcome with the next wake (UINT64_MAX when every channel is gated
 * — no bus action, no spin). out is always written on BUS_TASK_OK and
 * untouched on error. Backwards now -> BUS_TASK_ERR_TIME, no mutation. */
bus_task_status_t bus_task_step(bus_task_t *bt, uint64_t now_ms,
                                bus_task_step_out_t *out);

/* EXPLICIT rate re-admission (caller policy): revalidate bt->cfg (the
 * caller may have adjusted configured periods/floors/budget after a
 * sustained capacity event), recompute the admission plan and apply every
 * changed accepted interval via bus_schedule_set_accepted_interval +
 * bus_admission_readmit (window reset). *changed (optional) reports how
 * many endpoints changed. Nothing here grows a period automatically; a
 * single outlier never triggers re-admission. Errors leave state intact. */
bus_task_status_t bus_task_readmit(bus_task_t *bt, uint64_t now_ms,
                                   size_t *changed);

/* Trusted explicit maintenance recovery for one channel: clears the UART
 * quarantine (hard or timed) and opens the scheduler gate. Timeout history
 * in the UART counters is preserved. The operator must have established a
 * safe bus state first; this is the ONLY way a hard quarantine reopens. */
bus_task_status_t bus_task_maintenance_clear(bus_task_t *bt, uint8_t channel,
                                             uint64_t now_ms);

/* Observability copies; errors leave *out untouched. */
bus_task_status_t bus_task_ep_stats(const bus_task_t *bt, size_t endpoint,
                                    bus_task_ep_stats_t *out);
bus_task_status_t bus_task_chan_stats(const bus_task_t *bt, uint8_t channel,
                                      uint64_t now_ms,
                                      bus_task_chan_stats_t *out);
bus_task_status_t bus_task_stats_snapshot(const bus_task_t *bt,
                                          uint64_t now_ms,
                                          bus_task_stats_snapshot_t *out);

#ifdef ESP_PLATFORM
/* ---- optional FreeRTOS wrapper (compile-verified; ownership/lifetime) ----
 * LIMITATIONS (documented, deliberate): the caller owns bus_task_t and it
 * MUST outlive the task; start/stop MUST be called from the SAME task
 * (start records the creator and stop verifies it — app_main returning
 * while the bus task runs is NOT supported and rejected); the wrapper
 * cannot be started from an ISR. Exit synchronization uses a DEDICATED
 * task-notify value: the worker signals completion with ulTaskNotifyTake
 * from the worker side and the owner waits with a distinct counted slot
 * (xTaskNotifyWait), so unrelated default notifications can never falsely
 * satisfy the stop handshake. While every channel is gated the task waits
 * on its notification (no poll); otherwise it sleeps bounded
 * (<= BUS_TASK_ESP_MAX_SLEEP_MS) to next_wake; stop/kick always wake it.
 * After a successful stop the handle is NULL and may be restarted. */
#define BUS_TASK_ESP_MAX_SLEEP_MS 1000u
#define BUS_TASK_ESP_STOP_TIMEOUT_MS 2000u
#define BUS_TASK_ESP_EXIT_BIT 0x00000001u /* dedicated worker->owner bit */

typedef struct {
    bus_task_t *bt;
    SemaphoreHandle_t snapshot_mutex; /* optional shared diagnostics mutex */
    TaskHandle_t handle;
    TaskHandle_t owner;    /* creator; start/stop must run in this task */
    volatile bool run;    /* exit request; written only by the owner */
    bool started;
    bool abandoned;       /* stop timed out: restart rejected, handle gone */
} bus_task_esp_t;

/* Priority/stack are caller policy; returns BUS_TASK_ERR_ARGS for NULL,
 * ERR_STATE if bt is uninitialized or already started or if called from a
 * different task than a previous start (app_main return unsupported). */
bus_task_status_t bus_task_esp_start(bus_task_esp_t *t, bus_task_t *bt,
                                     UBaseType_t priority,
                                     uint32_t stack_words);
/* Install a caller-owned mutex before start. While present every worker
 * step is copy-protected; a maintenance reader using the same mutex gets a
 * coherent bus snapshot without touching the UART path. */
bus_task_status_t bus_task_esp_set_snapshot_mutex(bus_task_esp_t *t,
                                                   SemaphoreHandle_t mutex);
/* Must be called from the SAME task as start; wakes the worker and joins
 * it (bounded wait) before returning. ERR_STATE if not started, not the
 * owner, or the worker did not exit in BUS_TASK_ESP_STOP_TIMEOUT_MS. On
 * a stop timeout the wrapper is marked stopped AND abandoned: the worker
 * handle is cleared immediately (never used again — no use-after-free of
 * a late-exiting TCB), the worker keeps only its pending exit request,
 * and a restart is rejected (re-create the composition instead); the
 * caller must keep bus_task_t and bus_task_esp_t alive until the worker
 * finishes exiting (it touches neither handle). */
bus_task_status_t bus_task_esp_stop(bus_task_esp_t *t);
/* Wake the task from a notification wait (e.g. after a maintenance clear);
 * safe no-op when not started (handle cleared on stop). */
void bus_task_esp_kick(bus_task_esp_t *t);
#endif

#ifdef __cplusplus
}
#endif

#endif /* FW_BUS_TASK_H */
