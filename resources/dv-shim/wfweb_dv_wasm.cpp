// C exports around DvEngine for the Standalone build's digital voice worker
// (resources/web-standalone/wasm/dv-modem-worker.js).
//
// The engine is the server's (src/dvengine.cpp + the mode's codec): this
// file adds nothing to the signal path.  One modem per module instance; the
// worker opens one mode at a time.
//
// Audio crosses as int16 at the rig's rate.  A call that produces audio
// writes at most `cap` samples to `out`; what did not fit stays here and
// wfweb_dv_out_needed() says how much, to be collected by calling the same
// function again with no input.

#include "dvengine.h"
#include "dvcodec.h"

#include <emscripten/emscripten.h>

#include <algorithm>
#include <cstdio>
#include <cstring>

// The networks that are loaded from a file (Mondrian, NORA, PACE, the RADE2-RX
// receiver of RADE V2): the worker downloads the file, checks it against its
// SHA-256 and writes it into the module's in-memory file system under /dv
// before it opens the mode or the receiver.
std::string Dv::weightsFile(const std::string &name, std::string *error)
{
    const std::string path = "/dv/" + name;
    if (FILE *f = fopen(path.c_str(), "rb")) {
        fclose(f);
        return path;
    }
    if (error) *error = "the weights file " + name + " has not been loaded";
    return std::string();
}

namespace {

DvEngine g_engine;
std::string g_error;
std::vector<int16_t> g_rxOut;
std::vector<int16_t> g_txOut;
std::vector<int16_t> *g_last = &g_rxOut;
int g_tailMs = 0;
LevelMeter g_voice;         // the decoded speech, for the page's gauge
std::string g_idCall;
std::string g_idGrid;

int deliver(std::vector<int16_t> &pending, int16_t *out, int cap)
{
    g_last = &pending;
    if (!out || cap <= 0) return 0;
    const int n = std::min((int)pending.size(), cap);
    if (n > 0) {
        memcpy(out, pending.data(), n * sizeof(int16_t));
        pending.erase(pending.begin(), pending.begin() + n);
    }
    return n;
}

}

extern "C" {

EMSCRIPTEN_KEEPALIVE int wfweb_dv_open(const char *mode, int radioRate)
{
    g_error.clear();
    g_rxOut.clear();
    g_txOut.clear();
    g_tailMs = 0;
    g_voice.setRate(radioRate);
    return g_engine.init(mode ? mode : "", radioRate, &g_error) ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE void wfweb_dv_close(void)
{
    g_engine.close();
    g_rxOut.clear();
    g_txOut.clear();
}

EMSCRIPTEN_KEEPALIVE const char *wfweb_dv_last_error(void) { return g_error.c_str(); }
EMSCRIPTEN_KEEPALIVE int wfweb_dv_speech_rate(void) { return g_engine.speechRate(); }
EMSCRIPTEN_KEEPALIVE int wfweb_dv_modem_rate(void) { return g_engine.modemRate(); }

// The receiver RADE V2 is heard with: before wfweb_dv_open() the one it
// starts, after it a change there and then.  0: it cannot be started (see
// wfweb_dv_last_error) and the one before goes on.
EMSCRIPTEN_KEEPALIVE int wfweb_dv_set_receiver(const char *name)
{
    g_error.clear();
    return g_engine.setReceiver(name ? name : "", &g_error) ? 1 : 0;
}

// 1: the mode carries this station ID; 0: overs go out without one.
EMSCRIPTEN_KEEPALIVE int wfweb_dv_set_tx_id(const char *call, const char *grid)
{
    return g_engine.setTxId(call ? call : "", grid ? grid : "") ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE int wfweb_dv_rx(const int16_t *in, int count, int16_t *out, int cap)
{
    if (in && count > 0) {
        const size_t had = g_rxOut.size();
        const bool wasSync = g_engine.rxStatus().sync;
        g_engine.rx(in, count, g_rxOut);
        if (!wasSync && g_engine.rxStatus().sync) g_voice.reset();
        if (g_rxOut.size() > had) g_voice.feed(g_rxOut.data() + had, (int)(g_rxOut.size() - had));
    }
    return deliver(g_rxOut, out, cap);
}

EMSCRIPTEN_KEEPALIVE void wfweb_dv_rx_reset(void) { g_engine.rxReset(); }
EMSCRIPTEN_KEEPALIVE int wfweb_dv_rx_sync(void) { return g_engine.rxStatus().sync ? 1 : 0; }
EMSCRIPTEN_KEEPALIVE float wfweb_dv_rx_snr(void) { return g_engine.rxStatus().snrDb; }
EMSCRIPTEN_KEEPALIVE float wfweb_dv_rx_freq_offset(void) { return g_engine.rxStatus().freqOffsetHz; }
EMSCRIPTEN_KEEPALIVE int wfweb_dv_rx_mistune(void) { return g_engine.rxStatus().mistune; }

// How loud the voice comes out of the decoder, dBFS (LevelMeter).
EMSCRIPTEN_KEEPALIVE float wfweb_dv_rx_voice(void) { return g_voice.levelDb(); }

// 1 once per station ID decoded; the ID is then read with the two getters.
EMSCRIPTEN_KEEPALIVE int wfweb_dv_take_rx_id(void)
{
    return g_engine.takeRxId(&g_idCall, &g_idGrid) ? 1 : 0;
}
EMSCRIPTEN_KEEPALIVE const char *wfweb_dv_rx_id_call(void) { return g_idCall.c_str(); }
EMSCRIPTEN_KEEPALIVE const char *wfweb_dv_rx_id_grid(void) { return g_idGrid.c_str(); }

// The microphone brought to one level ahead of the encoder, as on the
// server; off until asked for (what is compared with a reference transmitter
// must reach the encoder as it is).
EMSCRIPTEN_KEEPALIVE void wfweb_dv_set_mic_levelling(int on) { g_engine.setMicLevelling(on != 0); }
// The microphone was switched off: the next one may be another.
EMSCRIPTEN_KEEPALIVE void wfweb_dv_forget_mic(void) { g_engine.forgetMicLevel(); }

// The microphone in the over that is on, dBFS as it comes in: now, and the
// loudest so far; what the levelling adds, dB; 1 while it is cut flat.
EMSCRIPTEN_KEEPALIVE float wfweb_dv_mic_level(void) { return g_engine.micMeter().levelDb(); }
EMSCRIPTEN_KEEPALIVE float wfweb_dv_mic_loudest(void) { return g_engine.micMeter().loudestDb(); }
EMSCRIPTEN_KEEPALIVE float wfweb_dv_mic_gain(void)
{
    return g_engine.micLevelling() ? (float)g_engine.micLevel().gainDb() : 0.0f;
}
EMSCRIPTEN_KEEPALIVE int wfweb_dv_mic_clipping(void) { return g_engine.micMeter().clipping() ? 1 : 0; }

EMSCRIPTEN_KEEPALIVE void wfweb_dv_tx_begin(void)
{
    g_txOut.clear();
    g_tailMs = 0;
    g_engine.txBegin();
}

EMSCRIPTEN_KEEPALIVE int wfweb_dv_tx(const int16_t *in, int count, int16_t *out, int cap)
{
    if (in && count > 0) g_engine.tx(in, count, g_txOut);
    return deliver(g_txOut, out, cap);
}

// The end-of-over signal.  Called again (to collect what did not fit) it
// only delivers: the over has ended by then.
EMSCRIPTEN_KEEPALIVE int wfweb_dv_tx_end(int16_t *out, int cap)
{
    if (g_engine.overActive()) g_tailMs = g_engine.txEnd(g_txOut);
    return deliver(g_txOut, out, cap);
}

EMSCRIPTEN_KEEPALIVE void wfweb_dv_tx_abort(void)
{
    g_engine.txAbort();
    g_txOut.clear();
    g_tailMs = 0;
}

// Length in ms of the last end-of-over signal, at the rig.
EMSCRIPTEN_KEEPALIVE int wfweb_dv_tail_ms(void) { return g_tailMs; }

// Samples the last audio call left behind for want of room.
EMSCRIPTEN_KEEPALIVE int wfweb_dv_out_needed(void) { return (int)g_last->size(); }

}
