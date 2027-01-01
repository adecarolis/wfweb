#ifndef MODEMTXPACER_H
#define MODEMTXPACER_H

#include <QByteArray>
#include <QVector>
#include <QtGlobal>

// Digital voice modem audio on its way to the rig, sent on at the rig's own
// rate.
//
// The encoders hand over a whole modem frame at a time (40 ms in RADE V2,
// 120 ms in NORA and Mondrian), when the microphone audio for it has come in
// over the network: never evenly.  The rig needs the signal as a steady
// stream, and so does the station that listens: these modes are OFDM frames
// on a fixed clock, and a receiver finds that clock once, at the start of
// the over.  10 ms of silence in the middle of a NORA V2 over cost 1.5 to
// 4.5 s of speech, and an over whose end-of-over frame was cut off kept the
// receiver in sync, decoding noise, for 5 s (measured on files, 2026-12-28).
//
// So the audio waits here and goes out in slices by the wall clock, a
// cushion behind the encoder: the next frame is in before the last slice of
// this one has gone.  The cushion is the audio in hand as a frame is due.
// A frame later than that leaves a hole; the cushion then grows by how late
// it was, for the rest of the microphone session, so the same lateness does
// not make a second one.
//
// Two sinks, one rule:
// - a LAN rig takes 20 ms slices and nothing while there is nothing
//   (fill = false: the clock stops when the encoder runs dry and starts
//   again, cushion included, with its next frame);
// - a sound device (the rig's USB codec) must be written to all the time
//   once it runs (fill = true: silence while the cushion builds and while
//   the encoder is late).
//
// No Qt but QByteArray, no clock of its own: the caller says what time it
// is, in ms of any monotonic clock.  tests/modemtxpacer_test.cpp.
class ModemTxPacer
{
public:
    static constexpr int kCushionMs = 150;      // behind the encoder at first
    static constexpr int kMaxCushionMs = 400;   // and at most
    static constexpr int kMaxPendingMs = 1000;  // audio held; past it the oldest goes, until the key is up
    static constexpr int kLateMaxMs = 500;      // a pause longer than this is not a late frame
    static constexpr int kMarginMs = 20;        // added to what a late frame needed
    static constexpr int kFrameMaxMs = 120;     // ... or one encoder frame, this at most

    struct Stats {
        int slices = 0;         // slices of audio sent
        int dry = 0;            // times the encoder was late: a hole in the signal
        int maxGapMs = 0;       // longest time between two take() calls
        int maxLagMs = 0;       // furthest the slices sent trailed the clock
        int slowTicks = 0;      // take() calls later than one call can make up
        int droppedMs = 0;      // audio dropped past kMaxPendingMs
    };

    // sliceBytes of PCM are sliceMs of audio.  Forgets what is held.
    void configure(int sliceBytes, int sliceMs, bool fill);
    int sliceBytes() const { return sliceBytes_; }
    bool fill() const { return fill_; }

    // Audio from the encoder.  Starts the clock when it is not running.
    // Returns the ms of old audio dropped to stay under kMaxPendingMs.
    int push(const QByteArray &pcm, qint64 nowMs);

    // The slices due at nowMs, oldest first, at most maxSlices: enough to
    // catch up after a late call, not a long burst.  The last slice of what
    // the encoder gave may be short.
    QVector<QByteArray> take(qint64 nowMs, int maxSlices);

    // True from the first push until the encoder ran dry (fill: until reset).
    bool running() const { return running_; }

    // The key went down / came up.  Running out of audio after the key came
    // up is the end of the over, not a late frame: nothing is learned from
    // it, and it is no hole.
    void overBegins() { ending_ = false; }
    void overEnds() { ending_ = true; }

    // The end-of-over signal is made and on its way here: until tailIn(),
    // an empty buffer is not the encoder running dry.  The caller waited for
    // the encoder to make it (44 ms for PACE V1 on a laptop, several times
    // that on a small machine) and sent nothing meanwhile, so slices are due
    // at its next take(), which can come ahead of the push.  With less in
    // hand than the wait was long, a sound device was then given silence
    // between the voice and the end-of-over signal.
    void tailComing() { tailComing_ = true; }
    void tailIn() { tailComing_ = false; }

    // The over is out or dropped: forget what is held and the statistics.
    // The cushion learned stays.
    void reset();
    // The microphone session is over: the cushion starts over as well.
    void forgetCushion() { cushionMs_ = kCushionMs; frameMs_ = 0; }

    int cushionMs() const { return cushionMs_; }
    int pendingMs() const;
    // How far the slices sent trail the clock at nowMs.
    int lagMs(qint64 nowMs) const;
    // From nowMs, how long until extraMs of audio pushed next has gone out.
    int msUntilSent(qint64 nowMs, int extraMs) const;

    const Stats &stats() const { return stats_; }

private:
    void learn(qint64 nowMs);
    void holdFrom(qint64 nowMs);
    QByteArray silence() const { return QByteArray(sliceBytes_, 0); }

    int sliceBytes_ = 0;
    int sliceMs_ = 20;
    bool fill_ = false;
    QByteArray buf_;
    bool running_ = false;
    bool dry_ = false;          // the encoder was late and has not come back
    bool ending_ = false;       // the key is up: what comes is the end of the over
    bool tailComing_ = false;   // the end-of-over signal is about to be pushed
    qint64 dryAt_ = 0;          // when the first slice it missed was due
    bool dryAtEnd_ = false;     // ... with the key already up
    qint64 start_ = 0;          // slice k is due at start_ + (k + 1) * sliceMs_
    qint64 slot_ = 0;           // slices accounted for since start_
    qint64 holdUntil_ = 0;      // no audio before this: the cushion
    qint64 holdFrom_ = 0;       // when the clock (re)started
    bool holdOpen_ = false;     // holdUntil_ is settled at the next take()
    int lastPushMs_ = 0;        // the frame pushed last
    qint64 lastTake_ = -1;
    int cushionMs_ = kCushionMs;
    int frameMs_ = 0;           // the encoder's frame, as its shortest push
    Stats stats_;
};

#endif
