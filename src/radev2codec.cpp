// RADE V2 (freedv/rade_c 2.x), the mode FreeDV 3.x ships.
//
// This follows FreeDV's own pipeline steps (freedv-backend
// RADETransmitStep.cpp / RADEReceiveStep.cpp) call for call, because what
// matters is that the two programs put the same signal on the air:
//   TX  16 kHz speech -> rade_speech_enc_frame (36 features per 10 ms)
//       -> four of them per rade_tx() -> real part x RADE_INT16_SCALE at 8 kHz,
//       with one symbol of the callsign text set before every rade_tx()
//   RX  8 kHz real samples x 2 / RADE_INT16_SCALE, imaginary part zero (the
//       V2 receiver wants no Hilbert transform) -> rade_rx() -> features
//       -> rade_speech_dec_frame; the text symbol of every frame that
//       produced features goes to the text decoder.
// The callsign travels on that text channel for the whole over (25 bit/s, a
// block every ~4.5 s).  The end-of-over frame still ends the over for the
// receiver but carries no data in V2.
//
// RADE V2 can also be heard with RADE2-RX (resources/rade2-rx, N4IP): its
// own version of the receiver and a network of its own from the received
// carriers straight to speech.
//   RX  8 kHz real samples / 32768 -> rx2_process() -> 16 kHz speech; its
//       text symbol goes to the same text decoder.
// Only the receiver chosen is open; the transmitter is rade_c's always, in
// a context of its own, so a change of receiver never touches an over.

#include "dvcodec.h"

extern "C" {
#include <rade_api.h>
#include <rade_speech.h>
}
#include "pipeline/rade_text.h"
#include "rade2rx.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace {

class RadeV2Codec : public DvCodec {
public:
    ~RadeV2Codec() override { close(); }

    bool setReceiver(const std::string &name, std::string *error) override;
    bool open(std::string *error) override;
    int speechRate() const override { return RADE_SPEECH_SAMPLE_RATE; }
    int modemRate() const override { return RADE_MODEM_SAMPLE_RATE; }

    bool setTxId(const std::string &call, const std::string &grid) override;
    void txBegin() override;
    void tx(const int16_t *speech, int count, std::vector<int16_t> &modem) override;
    void txEnd(std::vector<int16_t> &modem) override;

    void rxReset() override;
    void rx(const int16_t *modem, int count, std::vector<int16_t> &speech) override;
    DvRxStatus rxStatus() const override { return status_; }
    bool takeRxId(std::string *call, std::string *grid) override;

private:
    void close();
    bool openReceiver(bool rade2rx, std::string *error);
    void rxOriginal(std::vector<int16_t> &speech);
    void rxRade2(std::vector<int16_t> &speech);
    void appendModem(const RADE_COMP *iq, int count, std::vector<int16_t> &modem);
    static void onText(rade_text_t, const char *txt, int length, void *state);

    struct rade *r_ = nullptr;          // the transmitter
    rade_speech_enc *enc_ = nullptr;
    bool rade2rx_ = false;              // which receiver
    struct rade *rr_ = nullptr;         // the original one, when it is in use
    rade_speech_dec *dec_ = nullptr;
    rx2 *rx2_ = nullptr;                // RADE2-RX, when it is
    rade_text_t text_ = nullptr;

    int nFeatures_ = 0;         // floats per rade_tx / rade_rx call
    int nTxOut_ = 0;            // modem samples per rade_tx call
    int nEooOut_ = 0;           // modem samples of the end-of-over frame

    std::vector<int16_t> txSpeech_; // speech waiting for a full 10 ms frame
    std::vector<float> txFeatures_; // features waiting for a full modem frame
    int txFeatureCount_ = 0;
    std::vector<RADE_COMP> txIq_;

    std::vector<int16_t> rxModem_;  // modem samples waiting for rade_nin() of them
    std::vector<RADE_COMP> rxIq_;
    std::vector<float> rxFeatures_;

    DvRxStatus status_;
    std::string txId_;
    std::string rxCall_;
    bool rxCallNew_ = false;
};

struct rade *openRade()
{
    // Weights are compiled into the library; the name is only printed.
    char model[] = "built-in";
    return rade_open(model, RADE_USE_C_ENCODER | RADE_USE_C_DECODER | RADE_MODE_V2 | RADE_VERBOSE_0);
}

// Start a receiver in place of the one there is, if any.  The new one is
// open before the old one goes: when it cannot be, nothing has changed.
bool RadeV2Codec::openReceiver(bool rade2rx, std::string *error)
{
    struct rade *rr = nullptr;
    rade_speech_dec *dec = nullptr;
    rx2 *r2 = nullptr;
    if (rade2rx) {
        std::string why;
        const std::string path = Dv::weightsFile("rade2rx.bin", &why);
        if (!path.empty()) {
            r2 = rx2_open(path.c_str());
            if (!r2) why = "could not read " + path;
        }
        if (!r2) {
            if (error) *error = "RADE2-RX: " + why;
            return false;
        }
    } else {
        rr = openRade();
        dec = rade_speech_dec_open();
        if (!rr || !dec) {
            if (dec) rade_speech_dec_close(dec);
            if (rr) rade_close(rr);
            if (error) *error = "RADE V2: the receiver did not open";
            return false;
        }
        rxIq_.resize(rade_nin_max(rr));
        rxFeatures_.resize(rade_n_features_in_out(rr));
    }

    if (dec_) rade_speech_dec_close(dec_);
    if (rr_) rade_close(rr_);
    rx2_close(rx2_);
    rr_ = rr;
    dec_ = dec;
    rx2_ = r2;
    rade2rx_ = rade2rx;
    rxModem_.clear();
    status_ = DvRxStatus();
    // Our place in the sender's text cycle goes with the samples.
    if (text_) rade_text_rx_reset(text_);
    return true;
}

bool RadeV2Codec::setReceiver(const std::string &name, std::string *error)
{
    const bool rade2rx = name == Dv::kReceiverRade2Rx;
    if (!r_) {              // not open yet: what open() starts
        rade2rx_ = rade2rx;
        return true;
    }
    return rade2rx == rade2rx_ || openReceiver(rade2rx, error);
}

bool RadeV2Codec::open(std::string *error)
{
    close();
    rade_initialize();

    r_ = openRade();
    enc_ = rade_speech_enc_open();
    text_ = rade_text_create();
    if (!r_ || !enc_ || !text_) {
        if (error) *error = "RADE V2: the modem library did not open";
        close();
        return false;
    }
    rade_text_set_rx_callback(text_, &RadeV2Codec::onText, this);
    rade_text_generate_tx_string(text_, txId_.c_str(), (int)txId_.size());

    nFeatures_ = rade_n_features_in_out(r_);
    nTxOut_ = rade_n_tx_out(r_);
    nEooOut_ = rade_n_tx_eoo_out(r_);
    if (nFeatures_ <= 0 || nFeatures_ % RADE_SPEECH_NB_FEATURES != 0 || nTxOut_ <= 0) {
        if (error) *error = "RADE V2: unexpected frame sizes from the modem library";
        close();
        return false;
    }

    txFeatures_.assign(nFeatures_, 0.0f);
    txFeatureCount_ = 0;
    txIq_.resize(std::max(nTxOut_, nEooOut_));
    txSpeech_.clear();
    rxCall_.clear();
    rxCallNew_ = false;
    if (!openReceiver(rade2rx_, error)) {
        close();
        return false;
    }
    return true;
}

void RadeV2Codec::close()
{
    if (text_) { rade_text_destroy(text_); text_ = nullptr; }
    if (dec_)  { rade_speech_dec_close(dec_); dec_ = nullptr; }
    if (rr_)   { rade_close(rr_); rr_ = nullptr; }
    if (rx2_)  { rx2_close(rx2_); rx2_ = nullptr; }
    if (enc_)  { rade_speech_enc_close(enc_); enc_ = nullptr; }
    if (r_)    { rade_close(r_); r_ = nullptr; }
}

// The text channel's alphabet is 0-9, A-Z and '/', up to 32 characters, and
// it has no field for a grid: FreeDV sends the callsign alone.
bool RadeV2Codec::setTxId(const std::string &cs, const std::string &)
{
    bool fits = !cs.empty() && cs.size() <= 32;
    for (char c : cs)
        if (!((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || c == '/'))
            fits = false;
    // What does not fit is not sent cut short or with characters missing:
    // an empty message goes out instead, which a receiver shows as nothing.
    txId_ = fits ? cs : std::string();
    if (text_) rade_text_generate_tx_string(text_, txId_.c_str(), (int)txId_.size());
    return fits;
}

void RadeV2Codec::txBegin()
{
    // Speech from before the key is not part of this over.
    txSpeech_.clear();
    txFeatureCount_ = 0;
    if (enc_) rade_speech_enc_reset(enc_);
    // Encoding the text again puts the stream back at its first symbol, so
    // every over opens with a whole block and the other end has the callsign
    // after 4.5 s, not after what was left of a block plus 4.5 s.
    if (text_) rade_text_generate_tx_string(text_, txId_.c_str(), (int)txId_.size());
}

void RadeV2Codec::appendModem(const RADE_COMP *iq, int count, std::vector<int16_t> &modem)
{
    const size_t at = modem.size();
    modem.resize(at + count);
    int16_t *out = modem.data() + at;
    for (int i = 0; i < count; i++) {
        const float v = iq[i].real * RADE_INT16_SCALE;
        out[i] = (int16_t)std::lrintf(std::min(32767.0f, std::max(-32768.0f, v)));
    }
}

void RadeV2Codec::tx(const int16_t *speech, int count, std::vector<int16_t> &modem)
{
    if (!r_ || !enc_ || count <= 0) return;
    txSpeech_.insert(txSpeech_.end(), speech, speech + count);

    int used = 0;
    while ((int)txSpeech_.size() - used >= RADE_SPEECH_FRAME_SAMPLES) {
        rade_speech_enc_frame(enc_, txSpeech_.data() + used,
                              txFeatures_.data() + txFeatureCount_ * RADE_SPEECH_NB_FEATURES);
        used += RADE_SPEECH_FRAME_SAMPLES;
        if (++txFeatureCount_ * RADE_SPEECH_NB_FEATURES < nFeatures_)
            continue;
        txFeatureCount_ = 0;
        rade_tx_set_data_symbol(r_, rade_text_tx_next_symbol(text_));
        const int n = rade_tx(r_, txIq_.data(), txFeatures_.data());
        if (n > 0) appendModem(txIq_.data(), n, modem);
    }
    if (used) txSpeech_.erase(txSpeech_.begin(), txSpeech_.begin() + used);
}

void RadeV2Codec::txEnd(std::vector<int16_t> &modem)
{
    if (!r_) return;
    // Speech short of a modem frame is dropped, as FreeDV drops it: the
    // end-of-over frame follows the last whole frame.
    txSpeech_.clear();
    txFeatureCount_ = 0;
    const int n = rade_tx_eoo(r_, txIq_.data());
    if (n > 0) appendModem(txIq_.data(), n, modem);
}

void RadeV2Codec::rxReset()
{
    if (rx2_) {
        // It has no reset, and holds a lock, its filters, a notch and the
        // station's level from before: a new one takes its place (about
        // 0.15 s, most of it reading the weights).  Should that fail, the
        // one there is goes on.
        openReceiver(true, nullptr);
        return;
    }
    rxModem_.clear();
    if (dec_) rade_speech_dec_reset(dec_);
    // Our place in the sender's text cycle goes with the samples.
    if (text_) rade_text_rx_reset(text_);
}

void RadeV2Codec::rx(const int16_t *modemIn, int count, std::vector<int16_t> &speech)
{
    if (count <= 0) return;
    rxModem_.insert(rxModem_.end(), modemIn, modemIn + count);
    if (rx2_) rxRade2(speech);
    else if (rr_) rxOriginal(speech);
}

void RadeV2Codec::rxOriginal(std::vector<int16_t> &speech)
{
    int used = 0;
    int nin = rade_nin(rr_);
    while ((int)rxModem_.size() - used >= nin) {
        const int16_t *in = rxModem_.data() + used;
        for (int i = 0; i < nin; i++) {
            rxIq_[i].real = in[i] * (2.0f / RADE_INT16_SCALE);
            rxIq_[i].imag = 0.0f;
        }
        used += nin;

        int hasEoo = 0;
        const int nout = rade_rx(rr_, rxFeatures_.data(), &hasEoo, nullptr, rxIq_.data());
        if (nout > 0)
            rade_text_rx_symbol(text_, rade_rx_get_data_symbol(rr_));

        // The end-of-over frame is no speech.
        if (nout > 0 && !hasEoo) {
            const int frames = nout / RADE_SPEECH_NB_FEATURES;
            const size_t outAt = speech.size();
            speech.resize(outAt + frames * RADE_SPEECH_FRAME_SAMPLES);
            int16_t *out = speech.data() + outAt;
            float pcm[RADE_SPEECH_FRAME_SAMPLES];
            for (int f = 0; f < frames; f++) {
                rade_speech_dec_frame(dec_, rxFeatures_.data() + f * RADE_SPEECH_NB_FEATURES, pcm);
                for (int i = 0; i < RADE_SPEECH_FRAME_SAMPLES; i++)
                    *out++ = (int16_t)std::floor(0.5f + std::min(32767.0f, std::max(-32767.0f, 32768.0f * pcm[i])));
            }
        }

        const bool sync = rade_sync(rr_) != 0;
        if (status_.sync && !sync) {
            // The next signal starts from silence and at an unknown place in
            // its text cycle.
            rade_text_rx_reset(text_);
            rade_speech_dec_reset(dec_);
        }
        status_.sync = sync;
        status_.snrDb = sync ? rade_snrdB_3k_est(rr_) : 0.0f;
        status_.freqOffsetHz = sync ? rade_freq_offset(rr_) : 0.0f;
        status_.mistune = rade_mistune(rr_);

        nin = rade_nin(rr_);
    }
    if (used) rxModem_.erase(rxModem_.begin(), rxModem_.begin() + used);
}

void RadeV2Codec::rxRade2(std::vector<int16_t> &speech)
{
    float in[RX2_IN_MAX], out[RX2_OUT_MAX];
    int used = 0;
    int nin = rx2_nin(rx2_);
    while ((int)rxModem_.size() - used >= nin) {
        for (int i = 0; i < nin; i++) in[i] = rxModem_[used + i] / 32768.0f;
        used += nin;

        const int n = rx2_process(rx2_, in, out);
        if (n >= 640) rade_text_rx_symbol(text_, rx2_text(rx2_));
        for (int i = 0; i < n; i++)
            speech.push_back((int16_t)std::lrintf(std::min(32767.0f, std::max(-32767.0f, out[i] * 32767.0f))));

        const bool sync = rx2_sync(rx2_) != 0;
        // The next signal starts at an unknown place in its text cycle.
        if (status_.sync && !sync) rade_text_rx_reset(text_);
        status_.sync = sync;
        status_.snrDb = sync ? rx2_snr(rx2_) : 0.0f;
        status_.freqOffsetHz = sync ? rx2_tuning(rx2_) : 0.0f;
        // No tuning hint: rx2_tuning() is 0 until the receiver has locked
        // (and from then on it is the offset), and it locks by itself up to
        // about 150 Hz off, where the original one needs the hint past 31.
        status_.mistune = 0;

        nin = rx2_nin(rx2_);
    }
    if (used) rxModem_.erase(rxModem_.begin(), rxModem_.begin() + used);
}

// Runs inside rade_text_rx_symbol(), on the thread that called rx().
void RadeV2Codec::onText(rade_text_t, const char *txt, int length, void *state)
{
    RadeV2Codec *self = static_cast<RadeV2Codec *>(state);
    std::string call(txt, length > 0 ? length : 0);
    // The text layer pads with blanks (and may hand over a terminator).
    const size_t nul = call.find('\0');
    if (nul != std::string::npos) call.resize(nul);
    while (!call.empty() && call.back() == ' ') call.pop_back();
    size_t lead = 0;
    while (lead < call.size() && call[lead] == ' ') lead++;
    call.erase(0, lead);
    if (call.empty()) return;
    self->rxCall_ = call;
    self->rxCallNew_ = true;
}

bool RadeV2Codec::takeRxId(std::string *call, std::string *grid)
{
    if (!rxCallNew_) return false;
    rxCallNew_ = false;
    if (call) *call = rxCall_;
    if (grid) grid->clear();
    return true;
}

}

DvCodec *Dv::createRadeV2Codec()
{
    return new RadeV2Codec();
}
