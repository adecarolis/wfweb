#ifndef DVENGINE_H
#define DVENGINE_H

#include <cstdint>
#include <string>
#include <vector>
#include "dvcodec.h"
#include "levelmeter.h"
#include "miclevel.h"

typedef struct SpeexResamplerState_ SpeexResamplerState;

// A digital voice modem at the rig's audio rate: one mode's codec (DvCodec)
// plus what is the same for every mode -- resampling between the rig's rate
// and the codec's two rates, the station ID, the over's begin and end.
//
// Standard C++ only.  It is the one implementation behind both builds: the
// server wraps it in a QObject on its own thread (DvModem), the Standalone
// build compiles it to WebAssembly behind a few C exports
// (resources/dv-shim) and runs it in a worker.  What the two put on the air
// is therefore the same code.
//
// Used from one thread.  Output is appended to the vector given.
class DvEngine {
public:
    DvEngine();
    ~DvEngine();
    DvEngine(const DvEngine &) = delete;
    DvEngine &operator=(const DvEngine &) = delete;

    bool init(const std::string &mode, int radioRate, std::string *error);
    void close();
    bool isOpen() const { return codec_ != nullptr; }

    int radioRate() const { return radioRate_; }
    int speechRate() const;
    int modemRate() const;
    // The rig's audio rate is below the mode's speech rate: the microphone
    // is narrower than the encoder was trained on.
    bool narrowSpeech() const;

    // The station ID sent with every over, kept across init().  Returns
    // whether the mode can carry it; txIdSent() says the same later.
    bool setTxId(const std::string &call, const std::string &grid);
    bool txIdSent() const { return idSent_; }
    const std::string &txCall() const { return txCall_; }

    // The receiver RADE V2 is heard with (Dv::isReceiver), kept across
    // init() and ignored by the modes that have one.  With RADE V2 open it
    // changes at once; false, with `error` set, when the new one cannot be
    // started, and receiver() is then still the one that runs.
    bool setReceiver(const std::string &name, std::string *error);
    const std::string &receiver() const { return receiver_; }

    // Received audio at the rig's rate in, decoded speech at the rig's rate
    // out.
    void rx(const int16_t *in, int count, std::vector<int16_t> &speech);
    // What the receiver heard is unrelated to what comes next.
    void rxReset();
    DvRxStatus rxStatus() const;
    bool takeRxId(std::string *call, std::string *grid);
    // The level of the audio the receiver is given, dBFS (rms over the last
    // third of a second; -120: none).  A decoder does not care how loud its
    // input is, a person looking for a fault does.
    float rxInputDb() const;
    // Times the receiver was reset because the signal it followed fell away
    // (see rx()).
    int rxDropResets() const { return dropResets_; }

    // An over.  The microphone is encoded only between txBegin (the key
    // goes down) and txEnd (it is about to go up).  txEnd appends the
    // mode's end-of-over signal and returns its length in ms at the rig:
    // how long the key has to stay down for it.  0: there was no over.
    bool overActive() const { return overActive_; }
    void txBegin();
    void tx(const int16_t *mic, int count, std::vector<int16_t> &modem);
    int txEnd(std::vector<int16_t> &modem);
    // The key went up without us: no end-of-over signal.
    void txAbort();

    // The microphone brought to one level ahead of the encoder (MicLevel),
    // off unless asked for: what is compared with a reference transmitter
    // must reach the encoder as it is.  Kept across init().
    void setMicLevelling(bool on) { levelling_ = on; }
    bool micLevelling() const { return levelling_; }
    const MicLevel &micLevel() const { return micLevel_; }
    // The microphone as it comes in, in the over that is on.
    const LevelMeter &micMeter() const { return micMeter_; }
    // Another microphone, or the same one switched on again.
    void forgetMicLevel() { micLevel_.reset(); }

private:
    void destroyResamplers();
    void resample(SpeexResamplerState *st, const int16_t *in, int count,
                  int inRate, int outRate, std::vector<int16_t> &out);

    DvCodec *codec_ = nullptr;
    int radioRate_ = 0;
    bool overActive_ = false;
    bool idSent_ = false;
    bool levelling_ = false;
    MicLevel micLevel_;
    LevelMeter micMeter_;
    std::string txCall_;
    std::string txGrid_;
    std::string receiver_ = Dv::kReceiverOriginal;

    SpeexResamplerState *rxToModem_ = nullptr;      // rig rate -> modem rate
    SpeexResamplerState *rxFromSpeech_ = nullptr;   // speech rate -> rig rate
    SpeexResamplerState *txToSpeech_ = nullptr;     // rig rate -> speech rate
    SpeexResamplerState *txFromModem_ = nullptr;    // modem rate -> rig rate

    double rxPower_ = 0;        // smoothed power of the input, int16 units squared
    double lockedPower_ = 0;    // the same while in sync, collapses left out
    double quietMs_ = 0;        // how long the input has been collapsed, in sync
    int dropResets_ = 0;
    bool dropped_ = false;      // reset for this, and the codec is still in sync

    std::vector<int16_t> atCodecRate_;      // input resampled for the codec
    std::vector<int16_t> fromCodec_;        // what the codec produced
    std::vector<float> floatIn_;
    std::vector<float> floatOut_;
};

#endif // DVENGINE_H
