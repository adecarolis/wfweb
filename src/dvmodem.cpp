#include "dvmodem.h"
#include "logcategories.h"

#include <QTime>

namespace {

QByteArray toBytes(const std::vector<int16_t> &v)
{
    return QByteArray(reinterpret_cast<const char *>(v.data()), (int)(v.size() * sizeof(int16_t)));
}

}

DvModem::DvModem(QObject *parent)
    : QObject(parent)
{
}

DvModem::~DvModem()
{
    cleanup();
}

bool DvModem::init(const QString &mode, quint32 radioSampleRate)
{
    cleanup();

    std::string error;
    if (!engine_.init(mode.toStdString(), (int)radioSampleRate, &error)) {
        qWarning().noquote() << "DV:" << QString::fromStdString(error);
        emit initFailed(mode, QString::fromStdString(error));
        return false;
    }
    mode_ = mode;
    lastSync_ = false;
    tailMs_.store(0);
    stopRequested.store(false);

    emit txIdStatus(engine_.txIdSent() || engine_.txCall().empty());

    qInfo().noquote() << "DV:" << mode << "ready, modem" << engine_.modemRate() << "Hz, speech"
                      << engine_.speechRate() << "Hz, rig audio" << engine_.radioRate() << "Hz";
    // The microphone arrives at the rig's audio rate.  Below the mode's
    // speech rate it is narrower than the encoder was trained on: RADE V2 on
    // speech limited to 4 kHz makes receivers report ends of over that are
    // not there (the reference programs alone do the same, 2026-12-25).
    if (engine_.narrowSpeech())
        qWarning().noquote() << "DV: rig audio at" << engine_.radioRate() << "Hz limits the microphone to"
                             << engine_.radioRate() / 2 << "Hz;" << mode << "encodes speech sampled at"
                             << engine_.speechRate() << "Hz and receivers may drop out. Use an audio rate of"
                             << engine_.speechRate() << "Hz or more.";
    return true;
}

void DvModem::cleanup()
{
    engine_.close();
    lastSync_ = false;
    applyHeldReceiver();
}

void DvModem::setTxId(const QString &call, const QString &grid)
{
    const bool sent = engine_.setTxId(call.toStdString(), grid.toStdString());
    if (!engine_.isOpen()) return;
    const bool none = engine_.txCall().empty();
    if (!sent && !none)
        qInfo().noquote() << "DV:" << mode_ << "cannot carry the callsign"
                          << QString::fromStdString(engine_.txCall())
                          << "- overs go out without a station ID";
    emit txIdStatus(sent || none);
}

void DvModem::setReceiver(const QString &name)
{
    if (engine_.overActive()) {
        heldReceivers_ << name;
        return;
    }
    std::string error;
    if (!engine_.setReceiver(name.toStdString(), &error))
        qWarning().noquote() << "DV:" << QString::fromStdString(error) << "- still receiving with"
                             << QString::fromStdString(engine_.receiver());
    else if (engine_.isOpen())
        qInfo().noquote() << "DV:" << mode_ << "receiver:" << name;
    emit receiverStatus(QString::fromStdString(engine_.receiver()), QString::fromStdString(error));
}

void DvModem::applyHeldReceiver()
{
    if (heldReceivers_.isEmpty() || engine_.overActive()) return;
    const QStringList held = heldReceivers_;
    heldReceivers_.clear();
    // Each is answered; only the last is started.
    for (int i = 0; i + 1 < held.size(); i++)
        emit receiverStatus(QString::fromStdString(engine_.receiver()), QString());
    setReceiver(held.last());
}

void DvModem::processRx(audioPacket audio)
{
    if (!engine_.isOpen() || stopRequested.load(std::memory_order_relaxed)) return;

    scratch_.clear();
    engine_.rx(reinterpret_cast<const int16_t *>(audio.data.constData()),
               audio.data.size() / (int)sizeof(int16_t), scratch_);

    if (!scratch_.empty()) {
        audioPacket out;
        out.data = toBytes(scratch_);
        out.time = QTime::currentTime();
        out.seq = audio.seq;
        out.sent = 0;
        out.volume = audio.volume;
        emit rxReady(out);
    }

    // -5 dB when there is no signal to measure, as the meter always showed.
    const DvRxStatus st = engine_.rxStatus();
    const float inputDb = engine_.rxInputDb();
    emit statsUpdate(st.sync ? st.snrDb : -5.0f, st.sync, st.freqOffsetHz, st.mistune, inputDb);
    if (st.sync != lastSync_) {
        lastSync_ = st.sync;
        const bool dropped = engine_.rxDropResets() != dropResets_;
        dropResets_ = engine_.rxDropResets();
        qInfo().noquote() << "DV:" << mode_
                          << (st.sync ? QStringLiteral("locked, offset %1 Hz, input %2 dBFS")
                                            .arg(st.freqOffsetHz, 0, 'f', 1).arg(inputDb, 0, 'f', 0)
                                      : dropped ? QStringLiteral("let go of the signal: its audio fell away, input %1 dBFS")
                                                      .arg(inputDb, 0, 'f', 0)
                                                : QStringLiteral("lost the signal"));
    }

    std::string call, grid;
    if (engine_.takeRxId(&call, &grid)) {
        const QString c = QString::fromStdString(call), g = QString::fromStdString(grid);
        qInfo().noquote() << "DV:" << mode_ << "station ID received:" << c << g;
        emit rxCallsign(c, g);
    }
}

void DvModem::resetRx()
{
    engine_.rxReset();
}

void DvModem::keyed(bool down)
{
    if (!engine_.isOpen()) return;
    // Going down, only a receiver in sync: starting RADE V2's second
    // receiver afresh takes 0.15 s of the thread that is about to make our
    // signal.
    if (down && !engine_.rxStatus().sync) return;
    engine_.rxReset();
}

void DvModem::setMicLevelling(bool on)
{
    engine_.setMicLevelling(on);
}

void DvModem::forgetMicLevel()
{
    engine_.forgetMicLevel();
}

void DvModem::beginOver()
{
    engine_.txBegin();
}

void DvModem::abortOver()
{
    engine_.txAbort();
    tailMs_.store(0);
    applyHeldReceiver();
}

void DvModem::emitTx(quint32 seq)
{
    if (scratch_.empty()) return;
    audioPacket out;
    out.data = toBytes(scratch_);
    out.time = QTime::currentTime();
    out.seq = seq;
    out.sent = 0;
    out.volume = 1.0;
    emit txReady(out);
}

void DvModem::processTx(audioPacket audio)
{
    // The engine encodes only during an over: the microphone streams
    // whenever it is enabled.
    if (!engine_.overActive() || stopRequested.load(std::memory_order_relaxed)) return;

    scratch_.clear();
    engine_.tx(reinterpret_cast<const int16_t *>(audio.data.constData()),
               audio.data.size() / (int)sizeof(int16_t), scratch_);
    emitTx(audio.seq);

    micSamples_ += audio.data.size() / (int)sizeof(int16_t);
    if (micSamples_ >= engine_.radioRate() / 10) {
        micSamples_ = 0;
        const LevelMeter &m = engine_.micMeter();
        emit micStats(m.levelDb(), m.loudestDb(),
                      engine_.micLevelling() ? (float)engine_.micLevel().gainDb() : 0.0f, m.clipping());
    }
}

void DvModem::endOver()
{
    if (engine_.overActive() && engine_.micLevelling()) {
        const MicLevel &mic = engine_.micLevel();
        qInfo().noquote() << "DV:" << mode_
                          << (mic.known() ? QStringLiteral("microphone: speech at %1 dBFS, levelled by %2 dB")
                                                .arg(mic.levelDb(), 0, 'f', 0).arg(mic.gainDb(), 0, 'f', 0)
                                          : QStringLiteral("microphone: no speech heard in this over"));
    }
    scratch_.clear();
    tailMs_.store(engine_.txEnd(scratch_));
    emitTx(0);
    // Not now: the unkey is waiting for this call to return.
    if (!heldReceivers_.isEmpty()) QMetaObject::invokeMethod(this, "applyHeldReceiver", Qt::QueuedConnection);
}
