#ifndef DVCODEC_H
#define DVCODEC_H

#include <cstdint>
#include <string>
#include <vector>

// What a digital voice receiver says about the signal.
struct DvRxStatus {
    bool sync = false;
    float snrDb = 0.0f;         // valid while sync
    float freqOffsetHz = 0.0f;  // valid while sync, where the mode reports one
    int mistune = 0;            // +1: signal is above us, -1: below, 0: no hint
};

// One digital voice mode: speech in, modem signal out, and back.  Standard
// C++ only, no Qt: the same class is compiled into the server and into the
// WebAssembly module of the Standalone build (DvEngine hosts it in both).
//
// Rates are the codec's own (speechRate / modemRate); the host resamples.
// Samples are int16 mono.  The modem signal is handed over at the level the
// mode's reference transmitter writes it to a file, so a file made here and
// one made by the reference tool are the same signal; what the rig needs is
// the host's business (DvMode::txGain).
//
// A codec is used from one thread.  tx() and rx() take any number of samples
// and keep what does not fill a frame; what they produce is appended.
class DvCodec {
public:
    virtual ~DvCodec() = default;

    virtual bool open(std::string *error) = 0;
    virtual int speechRate() const = 0;
    virtual int modemRate() const = 0;

    // The station ID this transmitter sends (upper case, trimmed).  Returns
    // false when the mode cannot carry this callsign: the over still goes
    // out, without an ID.
    virtual bool setTxId(const std::string &call, const std::string &grid) = 0;

    // An over: txBegin at key-down, tx for as long as it lasts, txEnd at
    // key-up for the mode's end-of-over signal.
    virtual void txBegin() = 0;
    virtual void tx(const int16_t *speech, int count, std::vector<int16_t> &modem) = 0;
    virtual void txEnd(std::vector<int16_t> &modem) = 0;

    // rxReset: what the receiver heard so far is unrelated to what comes
    // next (our own over ended, the frequency changed).
    virtual void rxReset() = 0;
    virtual void rx(const int16_t *modem, int count, std::vector<int16_t> &speech) = 0;
    virtual DvRxStatus rxStatus() const = 0;
    // A station ID read since the last call: true once per ID decoded.
    virtual bool takeRxId(std::string *call, std::string *grid) = 0;
};

namespace Dv {
// The codec for a mode id of the table in dvmodes.h ("RADE" is RADEV2);
// nullptr for a name that is no mode.  The caller owns it.
DvCodec *createCodec(const std::string &id);
}

#endif // DVCODEC_H
