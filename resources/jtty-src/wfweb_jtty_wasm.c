/*
 *  SPDX-License-Identifier: GPL-3.0-or-later
 *
 *  wfweb - flat C API over the vendored OpenX6100 JTTY modem (src/), for
 *  the WebAssembly build (tools/build-jtty-wasm.sh). Not from upstream.
 *
 *  One receiver per module instance. It is driven without its worker
 *  thread: wfj_rx_feed() hands the audio over and runs the passes that are
 *  due (jtty_rx_poll); what the modem reports from inside those passes is
 *  queued here and read back with wfj_rx_pop() / wfj_psd_pop().
 *
 *  A 34-bit payload crosses the boundary as two 32-bit halves (lo, hi):
 *  JavaScript has no 64-bit integer that fits a wasm i64 without BigInt.
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten/emscripten.h>

#include "jtty_mod.h"
#include "jtty_pack.h"
#include "jtty_proto.h"
#include "jtty_rx.h"
#include "jtty_source.h"

/* ---- Receiver ----------------------------------------------------------- */

/* Read from JavaScript by offset (see EVENT in web-shared/jtty.mjs). */
typedef struct {
    uint32_t id;            /*  0 */
    float    freq;          /*  4  Hz of tone 0 */
    float    snr;           /*  8  dB in 2500 Hz, of the newest frame */
    uint32_t start_lo;      /* 12  sample (12 kHz) of the first frame */
    uint32_t start_hi;      /* 16 */
    int32_t  frames;        /* 20 */
    int32_t  flags;         /* 24  1 = a frame was lost, 2 = closed */
    char     text[JTTY_MSG_MAX + 4];    /* 28 */
} wfj_event_t;

#define EVENTS      128
#define PSD_LINES   16
#define PSD_BINS    1024

static jtty_rx_t  *rx;
static wfj_event_t events[EVENTS];
static int         ev_head;
static int         ev_count;
static wfj_event_t ev_out;

static float psd[PSD_LINES][PSD_BINS];
static int   psd_head;
static int   psd_count;
static int   psd_bins;
static float psd_out[PSD_BINS];

static float *in_buf;
static int    in_cap;

static void on_msg(const jtty_msg_t *m, void *ctx)
{
    wfj_event_t *e;

    (void)ctx;
    /* A message that changes again before it was read replaces its entry. */
    for (int i = 0; i < ev_count; i++) {
        e = &events[(ev_head + i) % EVENTS];
        if (e->id == m->id) {
            goto fill;
        }
    }
    if (ev_count == EVENTS) {           /* nobody reads: drop the oldest */
        ev_head = (ev_head + 1) % EVENTS;
        ev_count--;
    }
    e = &events[(ev_head + ev_count) % EVENTS];
    ev_count++;
fill:
    e->id = m->id;
    e->freq = m->freq;
    e->snr = m->snr;
    e->start_lo = (uint32_t)(m->start & 0xFFFFFFFFu);
    e->start_hi = (uint32_t)(m->start >> 32);
    e->frames = m->frames;
    e->flags = (m->gap ? 1 : 0) | (m->done ? 2 : 0);
    strncpy(e->text, m->text, sizeof(e->text) - 1);
    e->text[sizeof(e->text) - 1] = '\0';
}

static void on_psd(const float *db, int nbins, void *ctx)
{
    int slot;

    (void)ctx;
    if (nbins > PSD_BINS) {
        nbins = PSD_BINS;
    }
    if (psd_count == PSD_LINES) {
        psd_head = (psd_head + 1) % PSD_LINES;
        psd_count--;
    }
    slot = (psd_head + psd_count) % PSD_LINES;
    memcpy(psd[slot], db, sizeof(float) * (size_t)nbins);
    psd_bins = nbins;
    psd_count++;
}

EMSCRIPTEN_KEEPALIVE int wfj_rx_init(void)
{
    if (rx == NULL) {
        rx = jtty_rx_create(on_msg, NULL);
    }
    return rx != NULL;
}

/* Tone 0 searched between fmin and fmax Hz. */
EMSCRIPTEN_KEEPALIVE void wfj_rx_band(float fmin, float fmax)
{
    if (rx != NULL) {
        jtty_rx_set_band(rx, fmin, fmax);
    }
}

/* Waterfall lines, about eight a second: nbins values of dB above the
 * line's median from lo to hi Hz. nbins 0 switches them off. */
EMSCRIPTEN_KEEPALIVE void wfj_rx_psd(float lo, float hi, int nbins)
{
    if (rx == NULL) {
        return;
    }
    psd_head = 0;
    psd_count = 0;
    if (nbins <= 0) {
        jtty_rx_set_psd(rx, NULL, NULL, lo, hi, 1);
    } else {
        jtty_rx_set_psd(rx, on_psd, NULL, lo, hi, nbins > PSD_BINS ? PSD_BINS : nbins);
    }
}

/* Forgets the audio and the open messages (new band, new dial). */
EMSCRIPTEN_KEEPALIVE void wfj_rx_reset(void)
{
    if (rx != NULL) {
        jtty_rx_reset(rx);
    }
    ev_head = 0;
    ev_count = 0;
}

/* A buffer for n samples of 12 kHz audio, to fill before wfj_rx_feed(n). */
EMSCRIPTEN_KEEPALIVE float *wfj_rx_input(int n)
{
    if (n > in_cap) {
        float *p = realloc(in_buf, sizeof(float) * (size_t)n);

        if (p == NULL) {
            return NULL;
        }
        in_buf = p;
        in_cap = n;
    }
    return in_buf;
}

/* Feeds the first n samples of that buffer and runs the passes due.
 * Returns the number of decoding passes run. */
EMSCRIPTEN_KEEPALIVE int wfj_rx_feed(int n)
{
    if (rx == NULL || in_buf == NULL || n <= 0 || n > in_cap) {
        return 0;
    }
    jtty_rx_feed(rx, in_buf, n);
    return jtty_rx_poll(rx);
}

/* The next changed message, or NULL. Valid until the next call. */
EMSCRIPTEN_KEEPALIVE const wfj_event_t *wfj_rx_pop(void)
{
    if (ev_count == 0) {
        return NULL;
    }
    ev_out = events[ev_head];
    ev_head = (ev_head + 1) % EVENTS;
    ev_count--;
    return &ev_out;
}

/* The next waterfall line (wfj_psd_bins() floats), or NULL. */
EMSCRIPTEN_KEEPALIVE const float *wfj_psd_pop(void)
{
    if (psd_count == 0) {
        return NULL;
    }
    memcpy(psd_out, psd[psd_head], sizeof(float) * (size_t)psd_bins);
    psd_head = (psd_head + 1) % PSD_LINES;
    psd_count--;
    return psd_out;
}

EMSCRIPTEN_KEEPALIVE int wfj_psd_bins(void)
{
    return psd_bins;
}

/* ---- Source coding ------------------------------------------------------ */

static void split(const jtty_payload_t *p, int n, uint32_t *out)
{
    for (int i = 0; i < n; i++) {
        out[2 * i] = (uint32_t)(p[i] & 0xFFFFFFFFu);
        out[2 * i + 1] = (uint32_t)(p[i] >> 32);
    }
}

static jtty_payload_t join(uint32_t lo, uint32_t hi)
{
    return ((jtty_payload_t)hi << 32) | lo;
}

/*
 * Ordinary text into the fewest atoms (Unknown exchange profile), the
 * last one with EOM. out: JTTY_MAX_FRAMES pairs (lo, hi). norm (96 bytes)
 * receives the text as a receiver shows it. Returns the frame count.
 */
EMSCRIPTEN_KEEPALIVE int wfj_pack_text(const char *text, uint32_t *out, char *norm)
{
    jtty_payload_t p[JTTY_MAX_FRAMES];
    int            n = jtty_pack_text(text, p, norm, 96);

    split(p, n, out);
    return n;
}

/* WSJT-X's native F<key> (1..8) with a serial exchange; 0 = cannot. */
EMSCRIPTEN_KEEPALIVE int wfj_pack_macro(int key, const char *my_call, const char *his_call,
                                        uint32_t serial, uint32_t *out, char *norm)
{
    jtty_payload_t p[JTTY_MAX_FRAMES];
    int            n = jtty_pack_macro(key, my_call, his_call, serial, p, norm, 96);

    split(p, n, out);
    return n;
}

/*
 * One atom rendered into text (32 bytes). Returns 0 for an invalid
 * payload, else 1 call / 2 STRUCT30 / 3 TEXT5, plus 16 when it is the
 * last atom of its message.
 */
EMSCRIPTEN_KEEPALIVE int wfj_source_decode(uint32_t lo, uint32_t hi, char *text)
{
    jtty_atom_t a;

    if (!jtty_source_decode(join(lo, hi), &a)) {
        return 0;
    }
    strcpy(text, a.text);
    return 1 + (int)a.kind + (a.eom ? 16 : 0);
}

/* The 59 channel tones of one frame. */
EMSCRIPTEN_KEEPALIVE void wfj_frame_tones(uint32_t lo, uint32_t hi, uint8_t *tones)
{
    jtty_frame_tones(join(lo, hi), tones);
}

/* ---- Waveform (the reference the page's streaming synthesizer is held to) */

EMSCRIPTEN_KEEPALIVE int wfj_mod_length(int nsym)
{
    return jtty_mod_length(nsym);
}

EMSCRIPTEN_KEEPALIVE int wfj_mod_wave(const uint8_t *tones, int nsym, float f0, float *out)
{
    return jtty_mod_wave(tones, nsym, f0, JTTY_RATE, out);
}
