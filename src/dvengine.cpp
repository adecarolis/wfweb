#include "dvengine.h"
#include "audio/resampler/speex_resampler.h"

#include <algorithm>
#include <cctype>
#include <cmath>

namespace {

// Upper case, no blanks at either end.
std::string tidy(const std::string &in)
{
    size_t a = 0, b = in.size();
    while (a < b && std::isspace((unsigned char)in[a])) a++;
    while (b > a && std::isspace((unsigned char)in[b - 1])) b--;
    std::string out = in.substr(a, b - a);
    for (char &c : out) c = (char)std::toupper((unsigned char)c);
    return out;
}

}

DvEngine::DvEngine() {}

DvEngine::~DvEngine()
{
    close();
}

bool DvEngine::init(const std::string &mode, int radioRate, std::string *error)
{
    close();
    if (radioRate < 8000) {
        if (error) *error = "DV: unusable audio rate";
        return false;
    }
    DvCodec *codec = Dv::createCodec(mode);
    if (!codec) {
        if (error) *error = "no such mode: " + mode;
        return false;
    }
    if (!codec->setReceiver(receiver_, error) || !codec->open(error)) {
        delete codec;
        return false;
    }
    codec_ = codec;
    radioRate_ = radioRate;

    int err = 0;
    const int quality = 5;
    const int modem = codec_->modemRate();
    const int speech = codec_->speechRate();
    if (radioRate_ != modem) {
        rxToModem_ = wf_resampler_init(1, radioRate_, modem, quality, &err);
        txFromModem_ = wf_resampler_init(1, modem, radioRate_, quality, &err);
    }
    if (radioRate_ != speech) {
        rxFromSpeech_ = wf_resampler_init(1, speech, radioRate_, quality, &err);
        txToSpeech_ = wf_resampler_init(1, radioRate_, speech, quality, &err);
    }
    overActive_ = false;
    micLevel_.setRate(codec_->speechRate());
    micMeter_.setRate(radioRate_);
    idSent_ = codec_->setTxId(txCall_, txGrid_);
    return true;
}

void DvEngine::close()
{
    delete codec_;
    codec_ = nullptr;
    destroyResamplers();
    overActive_ = false;
}

void DvEngine::destroyResamplers()
{
    for (SpeexResamplerState **st : { &rxToModem_, &rxFromSpeech_, &txToSpeech_, &txFromModem_ }) {
        if (*st) {
            wf_resampler_destroy(*st);
            *st = nullptr;
        }
    }
}

int DvEngine::speechRate() const { return codec_ ? codec_->speechRate() : 0; }
int DvEngine::modemRate() const { return codec_ ? codec_->modemRate() : 0; }

bool DvEngine::narrowSpeech() const
{
    return codec_ && radioRate_ < codec_->speechRate();
}

// int16 in at inRate, appended to `out` at outRate.  A null resampler is
// the same rate on both sides.
void DvEngine::resample(SpeexResamplerState *st, const int16_t *in, int count,
                        int inRate, int outRate, std::vector<int16_t> &out)
{
    if (count <= 0) return;
    if (!st) {
        out.insert(out.end(), in, in + count);
        return;
    }
    floatIn_.resize(count);
    for (int i = 0; i < count; i++)
        floatIn_[i] = in[i] / 32768.0f;

    spx_uint32_t inLen = count;
    spx_uint32_t outLen = (spx_uint32_t)((double)count * outRate / inRate) + 64;
    floatOut_.resize(outLen);
    wf_resampler_process_float(st, 0, floatIn_.data(), &inLen, floatOut_.data(), &outLen);

    const size_t at = out.size();
    out.resize(at + outLen);
    for (spx_uint32_t i = 0; i < outLen; i++) {
        const long v = std::lround(floatOut_[i] * 32768.0f);
        out[at + i] = (int16_t)std::min(32767L, std::max(-32768L, v));
    }
}

bool DvEngine::setTxId(const std::string &call, const std::string &grid)
{
    txCall_ = tidy(call);
    txGrid_ = tidy(grid);
    if (codec_) idSent_ = codec_->setTxId(txCall_, txGrid_);
    return idSent_;
}

bool DvEngine::setReceiver(const std::string &name, std::string *error)
{
    if (!Dv::isReceiver(name)) {
        if (error) *error = "no such receiver: " + name;
        return false;
    }
    if (codec_ && !codec_->setReceiver(name, error)) return false;
    receiver_ = name;
    return true;
}

// A receiver in sync whose input has fallen 30 dB under what it was while
// it followed the signal, or to digital silence, is let go after this long.
static const double kDropRatio = 1e-3;
static const double kDropMs = 600;

void DvEngine::rx(const int16_t *in, int count, std::vector<int16_t> &speech)
{
    if (!codec_ || count <= 0) return;
    double sum = 0;
    for (int i = 0; i < count; i++) sum += (double)in[i] * in[i];
    const double power = sum / count;
    const double ms = count * 1000.0 / radioRate_;
    rxPower_ += std::min(1.0, ms / 300.0) * (power - rxPower_);

    atCodecRate_.clear();
    resample(rxToModem_, in, count, radioRate_, codec_->modemRate(), atCodecRate_);
    fromCodec_.clear();
    codec_->rx(atCodecRate_.data(), (int)atCodecRate_.size(), fromCodec_);
    resample(rxFromSpeech_, fromCodec_.data(), (int)fromCodec_.size(),
             codec_->speechRate(), radioRate_, speech);

    // The signal fell away: the rig muted its receiver (we transmit, the
    // squelch closed) or a strong station's over ended without its end
    // signal.  A receiver tells a signal that has gone by the noise that
    // follows, and with little or none it stays in sync: NORA V2 for 6 s
    // at 30 dB SNR, 10 s at 60 dB, 19 s to for good in digital silence
    // (2026-12-28).  A fade does not look like this: the band's noise is
    // still there, and a level that sinks slowly is followed.
    if (!codec_->rxStatus().sync) {
        lockedPower_ = 0;
        quietMs_ = 0;
        dropped_ = false;
        return;
    }
    // A receiver that stays in sync through its reset (RADE V2's original
    // one, which lets go by itself two seconds into silence) is not reset
    // over and over.
    if (dropped_) return;
    if (lockedPower_ <= 0) {            // just locked
        lockedPower_ = power;
        quietMs_ = 0;
        return;
    }
    if (power >= lockedPower_ * kDropRatio && power >= 1.0) {
        lockedPower_ += std::min(1.0, ms / 1000.0) * (power - lockedPower_);
        quietMs_ = 0;
        return;
    }
    quietMs_ += ms;
    if (quietMs_ >= kDropMs) {
        codec_->rxReset();
        dropResets_++;
        dropped_ = true;
        lockedPower_ = 0;
        quietMs_ = 0;
    }
}

void DvEngine::rxReset()
{
    if (codec_) codec_->rxReset();
    lockedPower_ = 0;
    quietMs_ = 0;
    dropped_ = false;
}

float DvEngine::rxInputDb() const
{
    if (rxPower_ < 1e-3) return -120.0f;
    return (float)(10.0 * std::log10(rxPower_ / (32768.0 * 32768.0)));
}

DvRxStatus DvEngine::rxStatus() const
{
    return codec_ ? codec_->rxStatus() : DvRxStatus();
}

bool DvEngine::takeRxId(std::string *call, std::string *grid)
{
    return codec_ && codec_->takeRxId(call, grid);
}

void DvEngine::txBegin()
{
    // A second key-down during an over (rigctld on top of the page) is the
    // same over: starting the encoder again would put a hole in it.
    if (!codec_ || overActive_) return;
    codec_->txBegin();
    micMeter_.reset();
    overActive_ = true;
}

void DvEngine::txAbort()
{
    overActive_ = false;
}

void DvEngine::tx(const int16_t *mic, int count, std::vector<int16_t> &modem)
{
    // The microphone streams whenever it is enabled; only what is spoken
    // with the key down is an over.
    if (!codec_ || !overActive_ || count <= 0) return;
    micMeter_.feed(mic, count);
    atCodecRate_.clear();
    resample(txToSpeech_, mic, count, radioRate_, codec_->speechRate(), atCodecRate_);
    if (levelling_) micLevel_.process(atCodecRate_.data(), (int)atCodecRate_.size());
    fromCodec_.clear();
    codec_->tx(atCodecRate_.data(), (int)atCodecRate_.size(), fromCodec_);
    resample(txFromModem_, fromCodec_.data(), (int)fromCodec_.size(),
             codec_->modemRate(), radioRate_, modem);
}

int DvEngine::txEnd(std::vector<int16_t> &modem)
{
    if (!codec_ || !overActive_) return 0;
    overActive_ = false;

    fromCodec_.clear();
    codec_->txEnd(fromCodec_);
    if (fromCodec_.empty()) return 0;

    // 10 ms of silence behind it pushes the end of the signal through the
    // resampler's filter; nothing follows this over to do it.
    fromCodec_.insert(fromCodec_.end(), codec_->modemRate() / 100, 0);
    const int tailMs = (int)(fromCodec_.size() * 1000 / codec_->modemRate());
    resample(txFromModem_, fromCodec_.data(), (int)fromCodec_.size(),
             codec_->modemRate(), radioRate_, modem);
    return tailMs;
}
