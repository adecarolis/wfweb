#ifndef LEVELMETER_H
#define LEVELMETER_H

#include <algorithm>
#include <cmath>
#include <cstdint>

// How loud a voice is, for a gauge a person reads: the rms of 20 ms blocks,
// up at once and down by 30 dB a second.  Standard C++ only.
class LevelMeter {
public:
    static constexpr float kNothing = -120.0f;

    void setRate(int rate)
    {
        block_ = std::max(1, rate / 50);
        reset();
    }

    void reset()
    {
        sum_ = 0;
        n_ = run_ = clipBlocks_ = 0;
        level_ = loudest_ = kNothing;
    }

    void feed(const int16_t *s, int count)
    {
        for (int i = 0; i < count; i++) {
            const double x = s[i] / 32768.0;
            sum_ += x * x;
            // One sample at full scale is a loud voice, three in a row are
            // a voice cut flat.  Shown for a second and a half.
            run_ = std::abs((int)s[i]) >= 32700 ? run_ + 1 : 0;
            if (run_ >= 3) clipBlocks_ = 75;
            if (++n_ < block_) continue;
            const float db = std::max(kNothing, (float)(10.0 * std::log10(sum_ / n_ + 1e-12)));
            level_ = std::max(db, level_ - 0.6f);
            loudest_ = std::max(loudest_, db);
            if (clipBlocks_ > 0) clipBlocks_--;
            sum_ = 0;
            n_ = 0;
        }
    }

    float levelDb() const { return level_; }        // now, dBFS
    float loudestDb() const { return loudest_; }    // since reset()
    bool clipping() const { return clipBlocks_ > 0; }

private:
    int block_ = 960;
    double sum_ = 0;
    int n_ = 0;
    int run_ = 0;
    int clipBlocks_ = 0;
    float level_ = kNothing;
    float loudest_ = kNothing;
};

#endif // LEVELMETER_H
