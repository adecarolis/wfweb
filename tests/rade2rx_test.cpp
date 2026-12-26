// RADE V2's two receivers inside one codec (src/radev2codec.cpp), without
// the server around them: built and run by tests/test_rade2rx.py.
//
//   rade2rx_test <weights> <in.raw> <out.raw>
//
// in.raw is 16-bit mono at 8 kHz.  out.raw receives what the codec makes of
// it with RADE2-RX, at 16 kHz and as it comes (the test compares it with the
// project's own program, sample for sample).  The rest is checked here: what
// a reset, a change of receiver and a weights file that is not there do.

#include "dvcodec.h"

#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

typedef std::vector<int16_t> Pcm;

static std::string g_weights;       // empty: there is no such file

std::string Dv::weightsFile(const std::string &name, std::string *error)
{
    if (name == "rade2rx.bin" && !g_weights.empty()) return g_weights;
    if (error) *error = "no weights here";
    return std::string();
}

static int failed = 0;
static void check(bool ok, const char *what)
{
    printf("  %s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok) failed++;
}

// 20 ms at a time, as the engine feeds it.
static Pcm feed(DvCodec &c, const Pcm &in, size_t from = 0, size_t to = (size_t)-1)
{
    Pcm out;
    if (to > in.size()) to = in.size();
    for (size_t at = from; at < to; at += 160)
        c.rx(in.data() + at, (int)std::min<size_t>(160, to - at), out);
    return out;
}

static std::unique_ptr<DvCodec> make(const char *receiver)
{
    std::unique_ptr<DvCodec> c(Dv::createCodec("RADEV2"));
    std::string why;
    if (!c || !c->setReceiver(receiver, &why) || !c->open(&why)) {
        printf("could not open %s: %s\n", receiver, why.c_str());
        exit(1);
    }
    return c;
}

int main(int argc, char **argv)
{
    if (argc != 4) return 2;
    g_weights = argv[1];
    Pcm in;
    if (FILE *f = fopen(argv[2], "rb")) {
        int16_t b[4096];
        for (size_t n; (n = fread(b, 2, 4096, f)) > 0;) in.insert(in.end(), b, b + n);
        fclose(f);
    }
    if (in.size() < 8000) return 2;
    in.resize(in.size() + 1000, 0);     // what the project's program adds
    const size_t half = in.size() / 2 / 160 * 160;
    std::string why;

    const Pcm original = feed(*make("original"), in);
    Pcm ours;
    {
        auto c = make("rade2rx");
        ours = feed(*c, in);
    }
    check(original.size() > 16000 && ours.size() > 16000 && original != ours, "both receivers give speech, each its own");
    if (FILE *f = fopen(argv[3], "wb")) {
        fwrite(ours.data(), 2, ours.size(), f);
        fclose(f);
    }

    // A reset in the middle of a signal: what follows is what a receiver
    // just opened makes of it.
    const Pcm fresh = feed(*make("rade2rx"), in, half);
    {
        auto c = make("rade2rx");
        feed(*c, in, 0, half + 77);
        c->rxReset();
        const DvRxStatus st = c->rxStatus();
        check(!st.sync && st.freqOffsetHz == 0.0f && st.mistune == 0, "a reset forgets the lock at once");
        check(!fresh.empty() && feed(*c, in, half) == fresh, "a reset RADE2-RX is a new one, sample for sample");
        std::string call, grid;
        feed(*c, in);
        c->rxReset();
        g_weights.clear();
        c->rxReset();
        check(feed(*c, in, half) == fresh, "a reset that cannot read the weights leaves a receiver that works");
        g_weights = argv[1];
    }

    // One receiver to the other and back, in the middle of a signal.
    {
        auto c = make("original");
        feed(*c, in, 0, half);
        check(c->setReceiver("rade2rx", &why) && !c->rxStatus().sync, "original to RADE2-RX while receiving");
        check(feed(*c, in, half) == fresh, "... which starts as a new one");
        check(c->setReceiver("original", &why) && !c->rxStatus().sync, "and back to the original");
        check(feed(*c, in) == original, "... which starts as a new one too");
        feed(*c, in, 0, half);
        const Pcm on = feed(*c, in, half);
        auto d = make("original");
        feed(*d, in); feed(*d, in, 0, half);
        check(d->setReceiver("original", &why) && feed(*d, in, half) == on, "the receiver already in use is not started again");
    }

    // A weights file that is not there, or not one.
    {
        auto c = make("original");
        const Pcm a = feed(*c, in, 0, half);
        g_weights.clear();
        why.clear();
        check(!c->setReceiver("rade2rx", &why) && why.find("RADE2-RX: ") == 0, "a change that cannot be made is refused in words");
        Pcm b = feed(*c, in, half);
        b.insert(b.begin(), a.begin(), a.end());
        check(b == original, "... and the original goes on without a gap");

        std::unique_ptr<DvCodec> n(Dv::createCodec("RADEV2"));
        why.clear();
        check(n->setReceiver("rade2rx", &why) && !n->open(&why) && !why.empty(), "RADE V2 does not open with a receiver that cannot start");
        g_weights = argv[2];
        why.clear();
        check(!c->setReceiver("rade2rx", &why) && !why.empty(), "a file that is no weights file is refused");
        g_weights = argv[1];
        check(n->open(&why), "... and opens once the file is there");
    }

    // A change of receiver in the middle of an over leaves the over alone.
    {
        Pcm voice(16000 * 3);
        unsigned s = 1;
        for (size_t i = 0; i < voice.size(); i++) { s = s * 1103515245u + 12345u; voice[i] = (int16_t)(((s >> 16) & 4095) - 2048); }
        const auto over = [&](bool change) {
            auto c = make("original");
            c->setTxId("K1FM", "");
            Pcm out;
            c->txBegin();
            for (size_t at = 0; at < voice.size(); at += 320) {
                if (change && at == 320 * 40) c->setReceiver("rade2rx", nullptr);
                if (change && at == 320 * 90) c->setReceiver("original", nullptr);
                c->tx(voice.data() + at, 320, out);
            }
            c->txEnd(out);
            return out;
        };
        const Pcm a = over(false);
        check(a.size() > 8000 * 2 && over(true) == a, "an over is the same signal whatever happens to the receiver");
    }

    printf("%s\n", failed ? "FAILED" : "all passed");
    return failed ? 1 : 0;
}
