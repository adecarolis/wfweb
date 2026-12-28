#ifndef DVMODEM_H
#define DVMODEM_H

#include <QObject>
#include <QByteArray>
#include <QString>
#include <atomic>
#include <vector>
#include "audioconverter.h"
#include "dvengine.h"

// The digital voice modem between the rig's audio and the browser: one
// object for every mode of dvmodes.h.  The modem itself is DvEngine (plain
// C++, the same code the Standalone build runs as WebAssembly): it owns the
// mode's codec and does the resampling, the station ID and the over's begin
// and end.  This class is its place in the server: packets in and out,
// signals, the log.
//
// Lives in its own thread in the server (webServer moves it there); every
// slot runs on that thread.  The --dv-file tool calls the slots directly.
class DvModem : public QObject {
    Q_OBJECT
public:
    explicit DvModem(QObject *parent = nullptr);
    ~DvModem() override;

    // Set from another thread to stop work at once, ahead of the queued
    // cleanup(): packets already queued for this thread are then dropped.
    std::atomic<bool> stopRequested{false};

    // Length of the signal the last endOver() produced, at the rig: how long
    // the key has to stay down after it.  Read it once endOver() has
    // returned (BlockingQueuedConnection).
    int tailMs() const { return tailMs_.load(); }

public slots:
    bool init(const QString &mode, quint32 radioSampleRate);
    void cleanup();

    // Received audio from the rig at its rate: decoded speech comes out of
    // rxReady, the receiver's state out of statsUpdate.
    void processRx(audioPacket audio);
    // What the receiver heard is unrelated to what comes next.
    void resetRx();
    // The rig's key went down or up.  What the receiver hears while we
    // transmit is not the band: a signal it was following when the key went
    // down is dropped, and it starts afresh when the key is up again.
    void keyed(bool down);

    // An over.  Microphone audio is encoded only between beginOver (the key
    // goes down) and endOver (it is about to go up); endOver sends the
    // mode's end-of-over signal through txReady before it returns.
    void beginOver();
    void processTx(audioPacket audio);
    void endOver();
    // The key went up without us (TX inhibit, the keying browser vanished):
    // the over is finished and there is no air time left for a tail.
    void abortOver();

    // The microphone brought to one level ahead of the encoder, off unless
    // asked for; and another microphone, whose level is not known yet.
    void setMicLevelling(bool on);
    void forgetMicLevel();

    // The station ID sent with every over, kept across init().
    void setTxId(const QString &call, const QString &grid);

    // The receiver RADE V2 is heard with ("original", "rade2rx"), kept
    // across init().  Answered by receiverStatus.  Asked for during an over
    // it waits for the end of it: a receiver takes a tenth of a second to
    // start, in the thread that makes the signal we are sending.
    void setReceiver(const QString &name);

signals:
    void rxReady(audioPacket audio);
    void txReady(audioPacket audio);
    // inputDb: the level of the audio the receiver is given, dBFS.
    void statsUpdate(float snr, bool sync, float freqOffset, int mistune, float inputDb);
    void rxCallsign(const QString &call, const QString &grid);
    // The microphone during an over, ten times a second: its level now and
    // the loudest since the key went down (dBFS), what the levelling adds
    // (dB), and whether it is cut flat at full scale.
    void micStats(float level, float loudest, float gain, bool clipping);
    // Whether this mode can carry the station ID it was given.  false: the
    // overs go out without one.
    void txIdStatus(bool sent);
    // The receiver in use after a setReceiver, and why it is not the one
    // asked for (empty: it is).
    void receiverStatus(const QString &receiver, const QString &error);
    // init() failed: nothing is open and nothing will be decoded.
    void initFailed(const QString &mode, const QString &error);

private:
    void emitTx(quint32 seq);
    Q_INVOKABLE void applyHeldReceiver();

    DvEngine engine_;
    QString mode_;
    QStringList heldReceivers_;     // asked for during the over, the last one counts
    std::atomic<int> tailMs_{0};
    std::vector<int16_t> scratch_;
    bool lastSync_ = false;
    int dropResets_ = 0;
    int micSamples_ = 0;            // since the last micStats
};

#endif // DVMODEM_H
