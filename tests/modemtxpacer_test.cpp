// Unit test for ModemTxPacer (include/modemtxpacer.h): digital voice modem
// audio sent on at the rig's rate, a cushion behind the encoder.  A virtual
// clock: frames come in when the test says, take() is called every 10 ms.
// Built and run by tests/test_cpp_units.py.
#include "modemtxpacer.h"

#include <QDebug>
#include <cstdlib>
#include <cstring>
#include <functional>

namespace {
void require(bool condition, const char *message)
{
    if (!condition) { qCritical() << "FAIL:" << message; ::exit(1); }
}

const int RATE = 48000;

// n ms of audio whose samples count up: any loss, repeat or
// reordering on the way out shows.
QByteArray counted(int ms, quint32 *next)
{
    QByteArray pcm(ms * RATE / 1000 * 2, 0);
    quint16 *s = reinterpret_cast<quint16 *>(pcm.data());
    for (int i = 0; i < pcm.size() / 2; i++) s[i] = (quint16)(*next)++;
    return pcm;
}

bool isSilence(const QByteArray &b)
{
    for (char c : b) if (c) return false;
    return true;
}

// What came out, with when.
struct Sink {
    QByteArray audio;           // the slices that were not silence, joined
    int silent = 0;             // silence slices
    int holes = 0;              // silence slices after the first audio and before the last
    int pendingSilence = 0;
    qint64 firstAudioAt = -1, lastAudioAt = -1;
    int most = 0;               // slices in one call

    void got(const QVector<QByteArray> &slices, qint64 now)
    {
        most = qMax(most, (int)slices.size());
        for (const QByteArray &s : slices) {
            if (isSilence(s)) {
                silent++;
                if (firstAudioAt >= 0) pendingSilence++;
                continue;
            }
            if (firstAudioAt < 0) firstAudioAt = now;
            holes += pendingSilence;
            pendingSilence = 0;
            lastAudioAt = now;
            audio.append(s);
        }
    }

    // Every sample pushed, once, in order.
    bool whole(quint32 count) const
    {
        if ((quint32)audio.size() != count * 2) return false;
        const quint16 *s = reinterpret_cast<const quint16 *>(audio.constData());
        for (quint32 i = 0; i < count; i++) if (s[i] != (quint16)(i + 1)) return false;
        return true;
    }
};

// An over: frames of frameMs, frame k handed over at k * frameMs + late(k).
// Ticks every 10 ms unless stall(now) says how long this one hangs.
struct Over {
    ModemTxPacer &p;
    Sink sink;
    quint32 next = 1;
    qint64 now = 0;
    int maxSlices = 6;

    void run(qint64 from, int frames, int frameMs, const std::function<int(int)> &late,
             int tailRunMs = 600, const std::function<int(qint64)> &stall = nullptr)
    {
        int k = 0;
        const qint64 end = from + (qint64)frames * frameMs + tailRunMs;
        for (now = from; now <= end; ) {
            while (k < frames && from + (qint64)k * frameMs + late(k) <= now) {
                p.push(counted(frameMs, &next), now);
                k++;
            }
            sink.got(p.take(now, maxSlices), now);
            now += 10 + (stall ? stall(now) : 0);
        }
    }
};
}

int main()
{
    const int slice20 = RATE / 50 * 2, slice10 = RATE / 100 * 2;
    const int cushion = ModemTxPacer::kCushionMs;

    // --- a LAN rig: nothing during the cushion, then the frames whole, in 20 ms slices ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        Over o{p};
        o.run(1000, 50, 120, [](int) { return 0; });
        require(o.sink.whole(o.next - 1), "LAN: every sample goes out once, in order");
        require(o.sink.silent == 0, "LAN: no silence is sent");
        require(o.sink.firstAudioAt - 1000 >= cushion && o.sink.firstAudioAt - 1000 <= cushion + 30,
                "LAN: the first slice goes out a cushion after the first frame");
        // 6 s of audio in 6 s: the end is a cushion (and a tick) behind the encoder's.
        require(o.sink.lastAudioAt - 1000 <= 50 * 120 + cushion + 30, "LAN: sent in real time");
        require(p.stats().dry == 0 && p.stats().slices == 300, "LAN: 300 slices, never dry");
        require(!p.running(), "LAN: the clock stops when the encoder has");
        require(o.sink.most <= 2, "LAN: a slice or two a tick while the ticks are on time");
    }

    // --- frames up to 110 ms late, as a microphone over Wi-Fi brings them: no hole ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        Over o{p};
        o.run(0, 60, 120, [](int k) { return k ? (k * 37) % 111 : 0; });
        require(o.sink.whole(o.next - 1) && p.stats().dry == 0, "jitter inside the cushion leaves no hole");
        require(p.cushionMs() == cushion, "and the cushion stays as it was");
    }

    // --- a frame later than the cushion: one hole, and the cushion grows by it ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        Over o{p};
        // Frames 10 and 30 come 260 ms late.
        o.run(0, 50, 120, [](int k) { return (k == 10 || k == 30) ? 260 : 0; });
        require(o.sink.whole(o.next - 1), "late frame: nothing is lost");
        require(p.stats().dry == 1, "late frame: the first one is a hole, the second is not");
        require(p.cushionMs() > cushion + 100 && p.cushionMs() <= ModemTxPacer::kMaxCushionMs,
                "late frame: the cushion grew by about how late it was");
        const int learned = p.cushionMs();
        p.reset();
        require(p.cushionMs() == learned, "the cushion learned outlives the over");
        p.forgetCushion();
        require(p.cushionMs() == cushion, "and goes with the microphone session");
    }

    // --- a microphone that stalls delivers what it held in one burst: that is cushion already ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        Over o{p};
        // Frames 10 to 13 all arrive when frame 13 is due, 360 ms after frame 10 was.
        o.run(0, 40, 120, [](int k) { return k >= 10 && k < 13 ? (13 - k) * 120 : 0; }, 0);
        require(p.stats().dry == 1, "burst: one hole");
        // The key is still down, the last frame just in: about a cushion and a frame are held.
        require(p.pendingMs() <= p.cushionMs() + 130, "burst: the audio held is the cushion, not the cushion and the burst");
        require(p.pendingMs() >= p.cushionMs() - 130, "burst: and not less");
    }

    // --- the cushion has a ceiling ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        Over o{p};
        o.run(0, 80, 120, [](int k) { return k % 10 == 9 ? 450 : 0; });
        require(p.cushionMs() == ModemTxPacer::kMaxCushionMs, "the cushion stops at its ceiling");
        require(o.sink.whole(o.next - 1), "ceiling: nothing is lost");
    }

    // --- a sound device: written to all the time, silence while the cushion builds ---
    {
        ModemTxPacer p;
        p.configure(slice10, 10, true);
        Over o{p};
        o.maxSlices = 12;
        o.run(500, 50, 120, [](int) { return 0; }, 300);
        require(o.sink.whole(o.next - 1), "device: every sample goes out once, in order");
        require(o.sink.holes == 0 && p.stats().dry == 0, "device: no silence inside the signal");
        require(o.sink.firstAudioAt - 500 >= cushion && o.sink.firstAudioAt - 500 <= cushion + 20,
                "device: the signal starts a cushion after the first frame");
        // One slice per 10 ms from the first frame on: silence + audio = the time that passed.
        const qint64 elapsed = o.now - 10 - 500;
        require(qAbs((o.sink.silent + p.stats().slices) * 10 - elapsed) <= 10, "device: fed without a break");
        require(p.running(), "device: goes on feeding silence until it is reset");
    }

    // --- a sound device and a late frame: silence for as long as it is late, counted, learned ---
    {
        ModemTxPacer p;
        p.configure(slice10, 10, true);
        Over o{p};
        o.maxSlices = 12;
        o.run(0, 40, 120, [](int k) { return (k == 8 || k == 25) ? 300 : 0; });
        require(o.sink.whole(o.next - 1), "device, late frame: nothing is lost");
        require(p.stats().dry == 1 && o.sink.holes > 0, "device, late frame: one hole, then none");
    }

    // --- ticks that come late are made up for, a few slices at a time ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        Over o{p};
        // Every 700 ms the timer hangs for 90 ms.
        o.run(0, 50, 120, [](int) { return 0; }, 600,
              [](qint64 now) { return now % 700 == 0 && now ? 90 : 0; });
        require(o.sink.whole(o.next - 1) && p.stats().dry == 0, "late ticks: nothing lost, no hole");
        require(o.sink.most > 2 && o.sink.most <= 6, "late ticks: caught up within the limit");
        require(p.stats().maxGapMs == 100 && p.stats().slowTicks == 0, "late ticks: the longest gap is told");
        require(o.sink.lastAudioAt <= 50 * 120 + cushion + 120, "late ticks: the audio is not stretched");
    }

    // --- the end of the over is not a late frame ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        p.overBegins();
        Over o{p};
        o.run(0, 10, 120, [](int) { return 0; }, 0);
        p.overEnds();
        qint64 now = o.now;
        p.push(counted(500, &o.next), now);         // the end-of-over signal
        for (; now < o.now + 1200; now += 10) o.sink.got(p.take(now, 6), now);
        require(o.sink.whole(o.next - 1) && !p.running(), "end of over: the tail goes out and the clock stops");
        // The operator keys again before the unkey's reset: 300 ms after the tail.
        p.overBegins();
        p.push(counted(120, &o.next), now);
        require(p.stats().dry == 0 && p.cushionMs() == cushion, "end of over: no hole counted, nothing learned");
    }

    // --- the drain's tick comes ahead of the end-of-over signal ---
    // The thread waited 50 ms for the encoder to make it, with less than that
    // in hand, and its timer fires before the push is delivered.
    for (int fill = 0; fill < 2; fill++) {
        for (int inHand : { 5, 30, 45 }) {
            ModemTxPacer p;
            p.configure(fill ? slice10 : slice20, fill ? 10 : 20, fill);
            Over o{p};
            o.maxSlices = fill ? 12 : 6;
            const qint64 last = 9 * 120, blocked = last + cushion + 120 - inHand;
            int k = 0;
            qint64 now = 0;
            for (; now < blocked; now += 5) {
                while (k < 10 && k * 120 <= now) { p.push(counted(120, &o.next), now); k++; }
                o.sink.got(p.take(now, o.maxSlices), now);
            }
            now += 50;
            p.overEnds();
            p.tailComing();
            o.sink.got(p.take(now, o.maxSlices), now);
            p.push(counted(850, &o.next), now + 1);
            p.tailIn();
            const int est = p.msUntilSent(now + 1, 0);
            const qint64 t0 = now + 1;
            for (now += 10; now < t0 + 2000; now += 10) o.sink.got(p.take(now, o.maxSlices), now);
            require(o.sink.whole(o.next - 1) && o.sink.holes == 0, "tail behind a tick: no silence ahead of the end-of-over signal");
            require(o.sink.lastAudioAt <= 10 * 120 + cushion + 850 + 30, "tail behind a tick: the signal is not stretched");
            require(est >= o.sink.lastAudioAt - t0, "tail behind a tick: the unkey waits for all of it");
            require(p.stats().dry == 0, "tail behind a tick: no hole counted");
        }
    }

    // --- a key held in silence is not jitter either ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        quint32 next = 1;
        p.push(counted(120, &next), 0);
        for (qint64 now = 0; now < 2000; now += 10) p.take(now, 6);
        p.push(counted(120, &next), 2000);
        require(p.cushionMs() == cushion, "a pause of seconds does not grow the cushion");
    }

    // --- a backlog past a second: the oldest goes, and it is told ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        quint32 next = 1;
        require(p.push(counted(600, &next), 0) == 0, "backlog: 600 ms is held");
        const int dropped = p.push(counted(900, &next), 5);
        require(dropped > 1000 && p.pendingMs() == cushion + 120, "backlog: cut down to a cushion and a frame");
        require(p.stats().droppedMs == dropped, "backlog: counted");
    }

    // --- a grown cushion and a long end-of-over signal: past a second, and nothing may go ---
    // On the air (IC-7300, NORA V2, 2026-12-28): 343 ms of cushion, the last
    // voice frame and a 623 ms tail made 1073 ms, and every over lost 610 ms
    // of its end as the key was released.
    {
        ModemTxPacer p;
        p.configure(slice10, 10, true);
        Over late{p};
        late.maxSlices = 12;
        late.run(0, 30, 120, [](int k) { return k == 10 ? 450 : 0; });
        require(p.cushionMs() > 340, "long tail: the cushion has grown");
        p.reset();
        p.overBegins();
        Over o{p};
        o.maxSlices = 12;
        o.run(0, 20, 120, [](int) { return 0; }, -120);
        p.overEnds();
        const qint64 t0 = o.now;
        require(p.push(counted(623, &o.next), t0) == 0, "long tail: nothing is dropped as the key is released");
        require(p.pendingMs() > ModemTxPacer::kMaxPendingMs, "long tail: more than a second is held");
        const int est = p.msUntilSent(t0, 0);
        for (qint64 now = t0; now < t0 + 3000; now += 10) o.sink.got(p.take(now, 12), now);
        require(o.sink.whole(o.next - 1) && o.sink.holes == 0, "long tail: the over goes out whole");
        require(est >= o.sink.lastAudioAt - t0, "long tail: the unkey waits for all of it");
    }

    // --- the last slice of what the encoder gave may be short ---
    {
        ModemTxPacer p;
        p.configure(slice20, 20, false);
        QByteArray odd(slice20 + 500, 1);
        p.push(odd, 0);
        QVector<QByteArray> all;
        for (qint64 now = 0; now < 400; now += 10) all += p.take(now, 6);
        require(all.size() == 2 && all[0].size() == slice20 && all[1].size() == 500, "a short tail goes out as it is");
    }

    // --- msUntilSent: the unkey waits long enough, and not much longer ---
    {
        for (int fill = 0; fill < 2; fill++) {
            for (int at : { 5, 700, 1460 }) {          // in the cushion, mid-over, as the encoder stops
                ModemTxPacer p;
                p.configure(fill ? slice10 : slice20, fill ? 10 : 20, fill);
                Over o{p};
                o.maxSlices = fill ? 12 : 6;
                const int frames = at < 100 ? 1 : 12;
                // Run the over up to `at`, then hand over a 500 ms tail.
                qint64 now = 0;
                int k = 0;
                for (; now < at; now += 5) {
                    while (k < frames && k * 120 <= now) { p.push(counted(120, &o.next), now); k++; }
                    o.sink.got(p.take(now, o.maxSlices), now);
                }
                p.overEnds();
                const int est = p.msUntilSent(now, 500);
                p.push(counted(500, &o.next), now + 3);
                const qint64 t0 = now;
                for (; now < t0 + 3000; now += 10) o.sink.got(p.take(now, o.maxSlices), now);
                require(o.sink.whole(o.next - 1), "msUntilSent: the over is whole");
                const int took = int(o.sink.lastAudioAt - t0);
                require(est >= took, "msUntilSent: not shorter than it took");
                require(est <= took + p.cushionMs() + 60, "msUntilSent: not much longer either");
            }
        }
    }

    qInfo() << "modemtxpacer_test: all checks passed";
    return 0;
}
