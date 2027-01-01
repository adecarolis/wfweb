// Mondrian, Mondrian Lite, NORA V1, NORA V2 and PACE V1: the neural digital
// voice modes of Pieter Ibelings, N4IP (resources/mondrian-vocoder,
// resources/nora-vocoder, resources/pace-vocoder; MIT, code and weights).
//
// Four C libraries with one shape of API, plain C99 with no dependency but
// libm: 16 kHz speech in, 8 kHz modem audio out, and back,
// as floats in +-1; frames of 120 ms; a station ID of callsign and grid.
// Mondrian and Mondrian Lite are one library and one signal on the air: the
// weights file decides the size of the networks.  The others are signals of
// their own; none of the four hears another.
//
// This follows each project's own command-line tool (c/mondrian_cli.c,
// c/nora_cli.c, v2/c/nora2_cli.c, PACE's c/main.c) call for call, with its conversions to
// and from 16-bit samples, so a file made here and one made by the tool
// are the same signal.
//
// The station ID is FT8's 28-bit callsign (up to two characters, a digit,
// up to three letters: no "/", no four-letter suffix) and a four-character
// grid.  A callsign that does not pack is not sent: the library then sends
// idle bits and setTxId() says so.  PACE V1 carries more: any callsign of 3
// to 8 letters, digits and "/" (F/K1FM, K1FM/P, K1ABCD).
//
// The libraries share working memory between receivers of one kind: one
// receiver of each at a time in a process.  The server and a WebAssembly
// module each have one modem.

#include "dvcodec.h"

extern "C" {
#include <mondrian.h>
#include <nora.h>
#include <nora2.h>
#include <pace.h>
}

#include <cmath>
#include <cstring>

namespace {

// The four libraries by one set of names.
struct MondrianApi {
    typedef mondrian_t Handle;
    typedef mondrian_status_t Status;
    static const char *family() { return "Mondrian"; }
    static Handle *open(const char *path) { return mondrian_open(path); }
    static void close(Handle *h) { mondrian_close(h); }
    static int setId(Handle *h, const char *c, const char *g) { return mondrian_tx_set_id(h, c, g); }
    static void txReset(Handle *h) { mondrian_tx_reset(h); }
    static int tx(Handle *h, const float *in, int n, float *out) { return mondrian_tx(h, in, n, out); }
    static int txEnd(Handle *h, float *out) { return mondrian_tx_end(h, out); }
    static void rxReset(Handle *h) { mondrian_rx_reset(h); }
    static int rx(Handle *h, const float *in, int n, float *out) { return mondrian_rx(h, in, n, out); }
    static void status(const Handle *h, Status *s) { mondrian_rx_status(h, s); }
    static int speechRate() { return MONDRIAN_SPEECH_RATE; }
    static int modemRate() { return MONDRIAN_MODEM_RATE; }
    static int txEndRoom() { return 2048; }
    static int rxRoom(int n) { return MONDRIAN_RX_MAX_OUT(n); }
};

struct NoraApi {
    typedef nora_t Handle;
    typedef nora_status_t Status;
    static const char *family() { return "NORA V1"; }
    static Handle *open(const char *path) { return nora_open(path); }
    static void close(Handle *h) { nora_close(h); }
    static int setId(Handle *h, const char *c, const char *g) { return nora_tx_set_id(h, c, g); }
    static void txReset(Handle *h) { nora_tx_reset(h); }
    static int tx(Handle *h, const float *in, int n, float *out) { return nora_tx(h, in, n, out); }
    static int txEnd(Handle *h, float *out) { return nora_tx_end(h, out); }
    static void rxReset(Handle *h) { nora_rx_reset(h); }
    static int rx(Handle *h, const float *in, int n, float *out) { return nora_rx(h, in, n, out); }
    static void status(const Handle *h, Status *s) { nora_rx_status(h, s); }
    static int speechRate() { return NORA_SPEECH_RATE; }
    static int modemRate() { return NORA_MODEM_RATE; }
    static int txEndRoom() { return 2048; }
    static int rxRoom(int n) { return NORA_RX_MAX_OUT(n); }
};

struct Nora2Api {
    typedef nora2_t Handle;
    typedef nora2_status_t Status;
    static const char *family() { return "NORA V2"; }
    static Handle *open(const char *path) { return nora2_open(path); }
    static void close(Handle *h) { nora2_close(h); }
    static int setId(Handle *h, const char *c, const char *g) { return nora2_tx_set_id(h, c, g); }
    static void txReset(Handle *h) { nora2_tx_reset(h); }
    static int tx(Handle *h, const float *in, int n, float *out) { return nora2_tx(h, in, n, out); }
    static int txEnd(Handle *h, float *out) { return nora2_tx_end(h, out); }
    static void rxReset(Handle *h) { nora2_rx_reset(h); }
    static int rx(Handle *h, const float *in, int n, float *out) { return nora2_rx(h, in, n, out); }
    static void status(const Handle *h, Status *s) { nora2_rx_status(h, s); }
    static int speechRate() { return NORA2_SPEECH_RATE; }
    static int modemRate() { return NORA2_MODEM_RATE; }
    // The last frame, then half a second of callsign frames and end marker.
    static int txEndRoom() { return 6144; }
    static int rxRoom(int n) { return NORA2_RX_MAX_OUT(n); }
};

struct PaceApi {
    typedef pace_t Handle;
    typedef pace_status_t Status;
    static const char *family() { return "PACE V1"; }
    static Handle *open(const char *path) { return pace_open(path); }
    static void close(Handle *h) { pace_close(h); }
    static int setId(Handle *h, const char *c, const char *g) { return pace_tx_set_id(h, c, g); }
    static void txReset(Handle *h) { pace_tx_reset(h); }
    static int tx(Handle *h, const float *in, int n, float *out) { return pace_tx(h, in, n, out); }
    static int txEnd(Handle *h, float *out) { return pace_tx_end(h, out); }
    static void rxReset(Handle *h) { pace_rx_reset(h); }
    static int rx(Handle *h, const float *in, int n, float *out) { return pace_rx(h, in, n, out); }
    // The callsign is that of the over: empty from its start until it is
    // read, so each over's station is told anew.
    static void status(const Handle *h, Status *s) { pace_rx_status(h, s); }
    static int speechRate() { return 16000; }
    static int modemRate() { return 8000; }
    // The speech that waited while the callsign went out at the start, two
    // callsign frames, the closing chirps: how much varies with the over.
    static int txEndRoom() { return PACE_TX_END_MAX_OUT; }
    static int rxRoom(int n) { return PACE_RX_MAX_OUT(n); }
};

// 16-bit samples to and from the libraries' floats, as the reference tools
// read and write their WAV files.
inline float toFloat(int16_t v) { return v / 32768.0f; }
inline int16_t toInt16(float x)
{
    const float s = x * 32767.0f;
    return (int16_t)(s > 32767.0f ? 32767.0f : s < -32768.0f ? -32768.0f : s);
}

template <class Api>
class VocoderCodec : public DvCodec {
public:
    explicit VocoderCodec(const char *weights) : weights_(weights) {}
    ~VocoderCodec() override { close(); }

    bool open(std::string *error) override
    {
        close();
        const std::string path = Dv::weightsFile(weights_, error);
        if (path.empty()) return false;
        h_ = Api::open(path.c_str());
        if (!h_) {
            if (error) *error = std::string(Api::family()) + ": the library refused the weights file " + weights_;
            return false;
        }
        status_ = DvRxStatus();
        heard_.clear();
        rxCallNew_ = false;
        return true;
    }

    int speechRate() const override { return Api::speechRate(); }
    int modemRate() const override { return Api::modemRate(); }

    bool setTxId(const std::string &call, const std::string &grid) override
    {
        if (!h_) return false;
        if (call.empty()) {
            Api::setId(h_, "", "");
            return false;
        }
        // -1: the callsign does not pack.  The library then sends idle bits
        // (PACE: no callsign frames), which is what "not sent" means: nothing cut short goes out.
        return Api::setId(h_, call.c_str(), grid.c_str()) == 0;
    }

    void txBegin() override
    {
        // A new transmission: the encoder and the framing start over, and
        // the station ID from its first bit.
        if (h_) Api::txReset(h_);
    }

    void tx(const int16_t *speech, int count, std::vector<int16_t> &modem) override
    {
        if (!h_ || count <= 0) return;
        in_.resize(count);
        for (int i = 0; i < count; i++) in_[i] = toFloat(speech[i]);
        out_.resize(count / 2 + 1024);      // PACE_TX_MAX_OUT(n) is n / 2 + 960
        append(modem, Api::tx(h_, in_.data(), count, out_.data()));
    }

    void txEnd(std::vector<int16_t> &modem) override
    {
        if (!h_) return;
        out_.resize(Api::txEndRoom());
        append(modem, Api::txEnd(h_, out_.data()));
    }

    void rxReset() override
    {
        if (!h_) return;
        Api::rxReset(h_);
        status_ = DvRxStatus();
        // What was heard before is unrelated to what follows, and is not
        // news afterwards: NORA V2's reset leaves the last station in its
        // status until the next over's start frame, and without this it was
        // told again as the station of whatever came next.
        typename Api::Status st;
        Api::status(h_, &st);
        heard_ = stationOf(st, nullptr, nullptr);
        rxCallNew_ = false;
    }

    void rx(const int16_t *modem, int count, std::vector<int16_t> &speech) override
    {
        if (!h_ || count <= 0) return;
        in_.resize(count);
        for (int i = 0; i < count; i++) in_[i] = toFloat(modem[i]);
        // At the moment of lock the receiver hands over everything it had
        // buffered while searching, many frames in one call.
        out_.resize(Api::rxRoom(count));
        append(speech, Api::rx(h_, in_.data(), count, out_.data()));

        typename Api::Status st;
        Api::status(h_, &st);
        const bool sync = st.sync != 0;
        // The first reading after a lock comes before the receiver has a
        // noise estimate, and is not a number in every build: the last good
        // one stands.
        if (sync && std::isfinite(st.snr_db)) status_.snrDb = st.snr_db;
        if (!sync) status_.snrDb = 0.0f;
        status_.freqOffsetHz = sync && std::isfinite(st.freq_offset) ? st.freq_offset : 0.0f;
        status_.sync = sync;

        // The receiver keeps the last station it decoded (PACE: until the
        // next over begins).  It is news when it changes: the callsign of a
        // signal is told once, when it is read, and again when the grid is
        // read after it.
        std::string call, grid;
        const std::string now = stationOf(st, &call, &grid);
        if (now != heard_) {
            heard_ = now;
            if (!call.empty()) {
                rxCall_ = call;
                rxGrid_ = grid;
                rxCallNew_ = true;
            }
        }
    }

    DvRxStatus rxStatus() const override { return status_; }

    bool takeRxId(std::string *call, std::string *grid) override
    {
        if (!rxCallNew_) return false;
        rxCallNew_ = false;
        if (call) *call = rxCall_;
        if (grid) *grid = rxGrid_;
        return true;
    }

private:
    void close()
    {
        if (h_) { Api::close(h_); h_ = nullptr; }
    }

    // The station a status names, as one string to compare.
    static std::string stationOf(const typename Api::Status &st, std::string *call, std::string *grid)
    {
        char c[sizeof st.callsign + 1], g[sizeof st.grid + 1];
        memcpy(c, st.callsign, sizeof st.callsign);
        c[sizeof st.callsign] = 0;
        memcpy(g, st.grid, sizeof st.grid);
        g[sizeof st.grid] = 0;
        if (call) *call = c;
        if (grid) *grid = g;
        return std::string(c) + "|" + g;
    }

    void append(std::vector<int16_t> &to, int n)
    {
        if (n <= 0) return;
        const size_t at = to.size();
        to.resize(at + n);
        for (int i = 0; i < n; i++) to[at + i] = toInt16(out_[i]);
    }

    const std::string weights_;
    typename Api::Handle *h_ = nullptr;
    std::vector<float> in_, out_;
    DvRxStatus status_;
    std::string heard_ = "|";       // callsign|grid as the receiver last had them
    std::string rxCall_, rxGrid_;
    bool rxCallNew_ = false;
};

}

DvCodec *Dv::createVocoderCodec(const std::string &id)
{
    if (id == "MONDRIAN")     return new VocoderCodec<MondrianApi>("mondrian.bin");
    if (id == "MONDRIANLITE") return new VocoderCodec<MondrianApi>("mondrian_lite.bin");
    if (id == "NORAV1")       return new VocoderCodec<NoraApi>("nora.bin");
    if (id == "NORAV2")       return new VocoderCodec<Nora2Api>("nora2.bin");
    if (id == "PACEV1")       return new VocoderCodec<PaceApi>("pace.bin");
    return nullptr;
}
