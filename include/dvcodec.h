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

    // Which of the mode's receivers to run, for a mode that has more than
    // one (RADE V2: "original", "rade2rx").  Before open() it says which one
    // open() starts; on an open codec it changes it there and then, without
    // touching an over that is going out.  False, with `error` set, when
    // that receiver cannot be started: the one that was running goes on.
    // A mode with one receiver takes any name and ignores it.
    virtual bool setReceiver(const std::string &, std::string *) { return true; }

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
// nullptr for a name that is no mode, or one this build has no codec for.
// The caller owns it.  (src/dvcodecs.cpp)
DvCodec *createCodec(const std::string &id);

// One factory per family of modes, each in the family's own source file.
// A build that leaves a family out (a WebAssembly module carries one)
// defines WFWEB_DV_WITHOUT_<FAMILY> and does not compile that file.
DvCodec *createRadeV2Codec();
// Mondrian, Mondrian Lite, NORA V1, NORA V2, PACE V1 (src/mondriancodec.cpp);
// nullptr for any other id.
DvCodec *createVocoderCodec(const std::string &id);

// The receivers RADE V2 can be heard with: rade_c's own, which FreeDV uses,
// and N4IP's RADE2-RX (resources/rade2-rx).  One
// signal on the air, one mode; the transmitter is rade_c's with either.
// The names are what travels between the page and the modem.
constexpr const char *kReceiverOriginal = "original";      // what a codec starts with when not told
constexpr const char *kReceiverRade2Rx = "rade2rx";
// What the station uses until somebody chooses (the first of RECEIVERS in
// dv-modes.js).
constexpr const char *kReceiverDefault = kReceiverRade2Rx;
inline bool isReceiver(const std::string &name)
{
    return name == kReceiverOriginal || name == kReceiverRade2Rx;
}

// The path of a weights file a codec loads by name ("mondrian.bin"), for
// the modes whose networks are not compiled in.  Supplied by the host: the
// server writes the file out of its resources and checks it
// (src/dvweights.cpp), a WebAssembly module names the place in its
// in-memory file system where the worker put the download
// (resources/dv-shim).  Empty, with `error` set, when there is no such file.
std::string weightsFile(const std::string &name, std::string *error);
}

#endif // DVCODEC_H
