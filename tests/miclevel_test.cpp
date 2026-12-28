// Unit test for MicLevel (include/miclevel.h): the microphone brought to one
// level ahead of a digital voice encoder.  Made-up speech: syllables of a
// harmonic tone with gaps between them, over a steady background.
// Built and run by tests/test_cpp_units.py.
#include "miclevel.h"

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <random>

namespace {
const int RATE = 16000;

void require(bool ok, const char *what)
{
    if (!ok) { fprintf(stderr, "FAIL: %s\n", what); exit(1); }
}

// Syllables of 180 ms every 250 ms, a pause of 0.8 s every 4 s.  speechDb is
// the rms of a syllable, noiseDb of the background, dBFS.
std::vector<int16_t> speech(double seconds, double speechDb, double noiseDb, bool talking = true)
{
    std::mt19937 gen(1);
    std::normal_distribution<double> gauss;
    std::vector<int16_t> out(size_t(seconds * RATE));
    const double a = std::pow(10.0, speechDb / 20) * std::sqrt(2.0 / 3.0), n = std::pow(10.0, noiseDb / 20);
    for (size_t i = 0; i < out.size(); i++) {
        const double t = double(i) / RATE;
        double x = n * gauss(gen);
        if (talking && std::fmod(t, 0.25) < 0.18 && std::fmod(t, 4.0) < 3.2)
            for (int h = 1; h <= 3; h++) x += a * std::sin(2 * M_PI * 150 * h * t + h);
        out[i] = (int16_t)std::max(-32768.0, std::min(32767.0, std::round(x * 32768)));
    }
    return out;
}

void run(MicLevel &m, std::vector<int16_t> &s)
{
    // In uneven pieces, as a resampler hands it over.
    const int sizes[] = { 42, 43, 320, 7, 160 };
    int k = 0;
    for (size_t at = 0; at < s.size(); ) {
        const int n = std::min<size_t>(sizes[k++ % 5], s.size() - at);
        m.process(s.data() + at, n);
        at += n;
    }
}

// The 90th percentile of the 20 ms rms values from second `from` on, dBFS.
double loud(const std::vector<int16_t> &s, double from = 0)
{
    std::vector<double> e;
    for (size_t i = size_t(from * RATE); i + 320 <= s.size(); i += 320) {
        double sum = 0;
        for (int j = 0; j < 320; j++) sum += double(s[i + j]) * s[i + j];
        e.push_back(10 * std::log10(sum / 320 / 32768 / 32768 + 1e-12));
    }
    std::sort(e.begin(), e.end());
    return e[e.size() * 9 / 10];
}
}

int main()
{
    const double target = MicLevel::kTargetDb;

    // The two microphones of 2026-12-28, 36 dB apart, come out alike.
    for (double level : { -54.0, -40.0, -25.0, -15.0 }) {
        MicLevel m;
        m.setRate(RATE);
        std::vector<int16_t> s = speech(8, level, level - 20);
        run(m, s);
        require(m.known() && std::fabs(loud(s, 0.5) - target) < 3, "speech comes out at the target level from half a second on");
    }

    // A pause does not turn the room up.
    {
        MicLevel m;
        m.setRate(RATE);
        std::vector<int16_t> s = speech(6, -50, -70);
        run(m, s);
        const double gain = m.gainDb();
        std::vector<int16_t> pause = speech(10, -50, -70, false);
        run(m, pause);
        require(std::fabs(m.gainDb() - gain) < 1.5, "the gain holds through ten seconds of pause");
        // ... nor does the next over start from nothing.
        std::vector<int16_t> next = speech(2, -50, -70);
        run(m, next);
        require(std::fabs(loud(next) - target) < 3, "the next over is at the level at once");
    }

    // A microphone that gives nothing is left alone.
    {
        MicLevel m;
        m.setRate(RATE);
        std::vector<int16_t> s = speech(4, -50, -75, false);
        run(m, s);
        require(!m.known() && m.gainDb() == 0 && loud(s) < -70, "a silent microphone is not amplified");
    }

    // A steady loud background (a fan at -30 dBFS) is not brought up above the speech.
    {
        MicLevel m;
        m.setRate(RATE);
        std::vector<int16_t> s = speech(8, -15, -30);
        run(m, s);
        require(m.gainDb() < 0, "loud speech over a loud room is turned down, not up");
    }

    // From quiet to loud: down within a syllable, and nothing wraps around.
    {
        MicLevel m;
        m.setRate(RATE);
        std::vector<int16_t> a = speech(4, -54, -74), b = speech(4, -15, -74);
        run(m, a);
        const std::vector<int16_t> in = b;
        run(m, b);
        for (size_t i = 0; i < b.size(); i++)
            require(b[i] == 0 || (b[i] > 0) == (in[i] > 0), "a sudden loud voice is bent, not wrapped");
        require(std::fabs(loud(b, 0.5) - target) < 3, "and is at the level half a second later");
    }

    // Another microphone starts afresh.
    {
        MicLevel m;
        m.setRate(RATE);
        std::vector<int16_t> s = speech(3, -54, -74);
        run(m, s);
        m.reset();
        require(!m.known() && m.gainDb() == 0, "reset() forgets the level");
    }

    printf("miclevel_test: all checks passed\n");
    return 0;
}
