#include "modemtxpacer.h"

void ModemTxPacer::configure(int sliceBytes, int sliceMs, bool fill)
{
    sliceBytes_ = qMax(2, sliceBytes & ~1);
    sliceMs_ = qMax(1, sliceMs);
    fill_ = fill;
    frameMs_ = 0;
    reset();
}

void ModemTxPacer::reset()
{
    buf_.clear();
    running_ = false;
    dry_ = false;
    ending_ = false;
    tailComing_ = false;
    holdOpen_ = false;
    lastTake_ = -1;
    stats_ = Stats();
}

int ModemTxPacer::pendingMs() const
{
    return sliceBytes_ ? int((qint64)buf_.size() * sliceMs_ / sliceBytes_) : 0;
}

int ModemTxPacer::lagMs(qint64 nowMs) const
{
    if (!running_) return 0;
    return int(qMax<qint64>(0, nowMs - start_ - slot_ * sliceMs_));
}

// The encoder is back after it ran dry: it was this late, beyond the
// cushion it had.  The cushion grows by that much.
void ModemTxPacer::learn(qint64 nowMs)
{
    if (!dry_) return;
    dry_ = false;
    if (dryAtEnd_) return;      // the over had ended: no hole, nothing to learn
    stats_.dry++;
    // The slice that found nothing was due at dryAt_ and holds the sliceMs_
    // before it.
    const qint64 late = nowMs - dryAt_ + sliceMs_;
    // A key held with nothing to say for longer than this is not jitter.
    if (late > 0 && late <= kLateMaxMs)
        // ... and by one frame of the encoder's: how much was in hand when
        // the audio stopped coming depends on where in a frame that was, so
        // the same stall can be this much later the next time.  With the
        // lateness alone a microphone held back 250 ms twice a second cost
        // a hole in each of the first three overs (150 -> 195 -> 235 ms).
        cushionMs_ = int(qMin<qint64>(kMaxCushionMs, cushionMs_ + late + qBound(kMarginMs, frameMs_, kFrameMaxMs)));
}

// The clock (re)started at nowMs: no audio goes out before the cushion is
// there.  How long that takes is settled at the next take(), when whatever
// came with this frame is in: a microphone that stalled delivers what it
// held in one burst, and that audio is cushion already.
void ModemTxPacer::holdFrom(qint64 nowMs)
{
    holdFrom_ = nowMs;
    holdUntil_ = nowMs + cushionMs_;
    holdOpen_ = true;
}

int ModemTxPacer::push(const QByteArray &pcm, qint64 nowMs)
{
    if (pcm.isEmpty() || !sliceBytes_) return 0;
    // The encoder's frame: the shortest piece it hands over (a burst is
    // several of them).
    const int pushMs = int((qint64)pcm.size() * sliceMs_ / sliceBytes_);
    if (pushMs > 0 && (!frameMs_ || pushMs < frameMs_)) frameMs_ = pushMs;
    if (!running_) {
        learn(nowMs);
        running_ = true;
        start_ = nowMs;
        slot_ = 0;
        lastTake_ = -1;         // a pause across a restart is no slow tick
        holdFrom(nowMs);
    } else if (dry_) {
        // The sink was kept fed with silence meanwhile: the clock goes on,
        // the audio waits for a new cushion.
        learn(nowMs);
        holdFrom(nowMs);
    }
    lastPushMs_ = int((qint64)pcm.size() * sliceMs_ / sliceBytes_);
    buf_.append(pcm);

    // A microphone that stalled and then caught up leaves its backlog here
    // for good, the way out being real time.  Past a second the oldest goes.
    // Not once the key is up: what comes then is the end of the over, it is
    // no longer than the end-of-over signal, and a slip there costs the
    // receiver that signal.  A cushion grown to 343 ms, a voice frame and
    // NORA V2's 623 ms were 1073 ms: every over lost 610 ms as the key was
    // released, and the other station stayed in sync for 5 s (2026-12-28).
    int dropped = 0;
    if (!ending_ && pendingMs() > kMaxPendingMs) {
        const int keep = int((qint64)(cushionMs_ + 120) * sliceBytes_ / sliceMs_) & ~1;
        const int before = pendingMs();
        buf_.remove(0, buf_.size() - keep);
        dropped = before - pendingMs();
        stats_.droppedMs += dropped;
    }
    return dropped;
}

QVector<QByteArray> ModemTxPacer::take(qint64 nowMs, int maxSlices)
{
    QVector<QByteArray> out;
    if (!running_) return out;
    if (lastTake_ >= 0) {
        const int gap = int(nowMs - lastTake_);
        stats_.maxGapMs = qMax(stats_.maxGapMs, gap);
        if (gap > sliceMs_ * maxSlices) stats_.slowTicks++;
    }
    lastTake_ = nowMs;
    if (holdOpen_) {
        holdOpen_ = false;
        const int ahead = qMax(0, pendingMs() - lastPushMs_);
        holdUntil_ = holdFrom_ + qMax(kMarginMs, cushionMs_ - ahead);
    }

    // By the wall clock, not one slice a call: a timer that fires late must
    // not stretch the audio.
    while (out.size() < maxSlices) {
        const qint64 due = start_ + (slot_ + 1) * sliceMs_;
        if (due > nowMs) break;
        if (due < holdUntil_) {
            // The cushion: the encoder's next frames come in meanwhile.
            if (fill_) out.append(silence());
        } else if (tailComing_ && buf_.size() < sliceBytes_) {
            // The rest is a moment away: it goes out late, in whole slices,
            // and what the sink holds covers that.
            break;
        } else if (!buf_.isEmpty()) {
            const int n = qMin(sliceBytes_, buf_.size());
            out.append(buf_.left(n));
            buf_.remove(0, n);
            stats_.slices++;
        } else {
            // The encoder is late (or has stopped: the over is ending).
            if (!dry_) {
                dry_ = true;
                dryAt_ = due;
                dryAtEnd_ = ending_;
            }
            if (!fill_) {
                running_ = false;
                break;
            }
            out.append(silence());
        }
        slot_++;
    }
    // Audio left waiting while the clock says it is due: this side is late.
    if (running_ && !buf_.isEmpty() && nowMs >= holdUntil_)
        stats_.maxLagMs = qMax(stats_.maxLagMs, lagMs(nowMs));
    return out;
}

int ModemTxPacer::msUntilSent(qint64 nowMs, int extraMs) const
{
    int wait = pendingMs() + extraMs + sliceMs_;
    if (!running_ || dry_) return wait + cushionMs_;
    wait += int(qMax<qint64>(0, holdUntil_ - nowMs)) + lagMs(nowMs);
    // About to run dry: the audio to come may start a cushion of its own.
    if (pendingMs() < 2 * sliceMs_ && nowMs >= holdUntil_) wait += cushionMs_;
    return wait;
}
