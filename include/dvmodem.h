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

    // An over.  Microphone audio is encoded only between beginOver (the key
    // goes down) and endOver (it is about to go up); endOver sends the
    // mode's end-of-over signal through txReady before it returns.
    void beginOver();
    void processTx(audioPacket audio);
    void endOver();
    // The key went up without us (TX inhibit, the keying browser vanished):
    // the over is finished and there is no air time left for a tail.
    void abortOver();

    // The station ID sent with every over, kept across init().
    void setTxId(const QString &call, const QString &grid);

signals:
    void rxReady(audioPacket audio);
    void txReady(audioPacket audio);
    void statsUpdate(float snr, bool sync, float freqOffset, int mistune);
    void rxCallsign(const QString &call, const QString &grid);
    // Whether this mode can carry the station ID it was given.  false: the
    // overs go out without one.
    void txIdStatus(bool sent);

private:
    void emitTx(quint32 seq);

    DvEngine engine_;
    QString mode_;
    std::atomic<int> tailMs_{0};
    std::vector<int16_t> scratch_;
    bool lastSync_ = false;
};

#endif // DVMODEM_H
