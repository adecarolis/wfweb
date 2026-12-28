#ifndef MICLEVEL_H
#define MICLEVEL_H

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

// The microphone brought to one level ahead of a digital voice encoder.
//
// On SSB a quiet microphone makes a weak signal and the other station's AGC
// turns it up.  A digital voice mode sends the loudness as data: its signal
// is always at full level and the voice comes out as quiet as it went in.
// Browsers' microphones are taken without gain control and differ by 30 to
// 40 dB: a MacBook's peaked at -36 dBFS, a laptop's at 0, and their voices
// came out of the other receiver at just those levels (NORA V2 on the air,
// 2026-12-28).
//
// The level is that of the speech: the loud part of it, measured on 20 ms
// blocks that stand out of the background, so that a pause does not turn
// the room up.  The gain follows within a syllable or two and holds from
// one over to the next; reset() is for another microphone.  No delay.
//
// Standard C++ only, like DvEngine.  tests/miclevel_test.cpp.
class MicLevel {
public:
    static constexpr double kTargetDb = -22.0;      // loud speech, rms of 20 ms, dBFS
    static constexpr double kMaxGainDb = 40.0;
    static constexpr double kMinGainDb = -12.0;
    static constexpr double kSilenceDb = -65.0;     // nothing under this is speech
    static constexpr double kAboveNoiseDb = 9.0;    // how far speech stands out
    static constexpr double kReleaseDbPerBlock = 0.12;  // 6 dB a second of speech

    void setRate(int rate)
    {
        block_ = std::max(1, rate / 50);
        reset();
    }

    void reset()
    {
        sum_ = 0;
        n_ = 0;
        known_ = false;
        levelDb_ = 0;
        gainDb_ = targetGainDb_ = 0;
        recent_.assign(kRecent, 0.0);
        at_ = 0;
        seen_ = 0;
    }

    // Whether speech has been heard since reset(); its level and the gain.
    bool known() const { return known_; }
    double levelDb() const { return levelDb_; }
    double gainDb() const { return targetGainDb_; }

    void process(int16_t *s, int count)
    {
        for (int i = 0; i < count; i++) {
            const double x = s[i] / 32768.0;
            sum_ += x * x;
            if (++n_ == block_) {
                measure(10.0 * std::log10(sum_ / n_ + 1e-12));
                sum_ = 0;
                n_ = 0;
            }
            // Down in about 10 ms, up in about 60.
            const double d = targetGainDb_ - gainDb_;
            gainDb_ += d * (d < 0 ? 5.0 : 0.8) / block_ / 2.5;
            s[i] = (int16_t)std::lround(limit(x * std::pow(10.0, gainDb_ / 20.0)) * 32767.0);
        }
    }

private:
    static constexpr int kRecent = 100;             // 2 s of blocks

    void measure(double db)
    {
        // The background: the quietest block of the last two seconds.
        // Nobody speaks that long without a gap.
        recent_[at_] = db;
        at_ = (at_ + 1) % kRecent;
        seen_ = std::min(seen_ + 1, (int)kRecent);
        const double floor = *std::min_element(recent_.begin(), recent_.begin() + seen_);

        if (db < kSilenceDb) return;
        // Before anything is known the first sound counts: an over that
        // starts with a word has shown no background yet.
        if (known_ && db < floor + kAboveNoiseDb) return;
        if (!known_) {
            known_ = true;
            levelDb_ = db;
        } else if (db > levelDb_) {
            levelDb_ += 0.5 * (db - levelDb_);
        } else {
            levelDb_ -= std::min(kReleaseDbPerBlock, levelDb_ - db);
        }
        targetGainDb_ = std::min(kMaxGainDb, std::max(kMinGainDb, kTargetDb - levelDb_));
    }

    // Straight up to 0.7 of full scale, bent from there on: a peak the gain
    // was too high for is rounded, not cut.
    static double limit(double x)
    {
        const double a = std::fabs(x), knee = 0.7;
        if (a <= knee) return x;
        const double y = knee + (1.0 - knee) * std::tanh((a - knee) / (1.0 - knee));
        return x < 0 ? -y : y;
    }

    int block_ = 320;
    double sum_ = 0;
    int n_ = 0;
    bool known_ = false;
    double levelDb_ = 0;
    double gainDb_ = 0;
    double targetGainDb_ = 0;
    std::vector<double> recent_ = std::vector<double>(kRecent, 0.0);
    int at_ = 0;
    int seen_ = 0;
};

#endif // MICLEVEL_H
