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

#include "dvcodec.h"

extern "C" {
#include <rade_api.h>
#include <rade_speech.h>
}
#include "pipeline/rade_text.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace {

class RadeV2Codec : public DvCodec {
public:
    ~RadeV2Codec() override { close(); }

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
    void appendModem(const RADE_COMP *iq, int count, std::vector<int16_t> &modem);
    static void onText(rade_text_t, const char *txt, int length, void *state);

    struct rade *r_ = nullptr;
    rade_speech_enc *enc_ = nullptr;
    rade_speech_dec *dec_ = nullptr;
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

bool RadeV2Codec::open(std::string *error)
{
    close();
    rade_initialize();

    // Weights are compiled into the library; the name is only printed.
    char model[] = "built-in";
    r_ = rade_open(model, RADE_USE_C_ENCODER | RADE_USE_C_DECODER | RADE_MODE_V2 | RADE_VERBOSE_0);
    enc_ = rade_speech_enc_open();
    dec_ = rade_speech_dec_open();
    text_ = rade_text_create();
    if (!r_ || !enc_ || !dec_ || !text_) {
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
    rxIq_.resize(rade_nin_max(r_));
    rxFeatures_.resize(nFeatures_);
    txSpeech_.clear();
    rxModem_.clear();
    status_ = DvRxStatus();
    rxCall_.clear();
    rxCallNew_ = false;
    return true;
}

void RadeV2Codec::close()
{
    if (text_) { rade_text_destroy(text_); text_ = nullptr; }
    if (dec_)  { rade_speech_dec_close(dec_); dec_ = nullptr; }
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
    rxModem_.clear();
    if (dec_) rade_speech_dec_reset(dec_);
    // Our place in the sender's text cycle goes with the samples.
    if (text_) rade_text_rx_reset(text_);
}

void RadeV2Codec::rx(const int16_t *modemIn, int count, std::vector<int16_t> &speech)
{
    if (!r_ || !dec_ || count <= 0) return;
    rxModem_.insert(rxModem_.end(), modemIn, modemIn + count);

    int used = 0;
    int nin = rade_nin(r_);
    while ((int)rxModem_.size() - used >= nin) {
        const int16_t *in = rxModem_.data() + used;
        for (int i = 0; i < nin; i++) {
            rxIq_[i].real = in[i] * (2.0f / RADE_INT16_SCALE);
            rxIq_[i].imag = 0.0f;
        }
        used += nin;

        int hasEoo = 0;
        const int nout = rade_rx(r_, rxFeatures_.data(), &hasEoo, nullptr, rxIq_.data());
        if (nout > 0)
            rade_text_rx_symbol(text_, rade_rx_get_data_symbol(r_));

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

        const bool sync = rade_sync(r_) != 0;
        if (status_.sync && !sync) {
            // The next signal starts from silence and at an unknown place in
            // its text cycle.
            rade_text_rx_reset(text_);
            rade_speech_dec_reset(dec_);
        }
        status_.sync = sync;
        status_.snrDb = sync ? rade_snrdB_3k_est(r_) : 0.0f;
        status_.freqOffsetHz = sync ? rade_freq_offset(r_) : 0.0f;
        status_.mistune = rade_mistune(r_);

        nin = rade_nin(r_);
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

DvCodec *Dv::createCodec(const std::string &id)
{
    if (id == "RADEV2" || id == "RADE")
        return new RadeV2Codec();
    return nullptr;
}
