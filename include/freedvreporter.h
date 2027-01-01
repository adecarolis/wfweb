#ifndef FREEDVREPORTER_H
#define FREEDVREPORTER_H

#include "spotreporter.h"
#include <QWebSocket>
#include <QTimer>
#include <QJsonObject>

// A station on a map that speaks the FreeDV Reporter's protocol (Socket.IO 4
// over a WebSocket).  Two services do: the FreeDV Reporter itself, for FreeDV's
// modes, and hamdv.rfcake.com, for Mondrian, NORA and PACE.  One object is one
// station at one of them.
class FreeDVReporter : public SpotReporter
{
    Q_OBJECT
public:
    struct Service {
        QString name;       // for the log
        QString url;        // the Socket.IO endpoint
        QString role;       // "role" of the sign-on
        bool wholeDbSnr;    // the SNR goes as an integer
    };
    // The tests point each at a service of their own with
    // WFWEB_FREEDV_REPORTER_URL / WFWEB_HAMDV_URL.
    static Service freedv();    // qso.freedv.org
    static Service hamdv();     // hamdv.rfcake.com

    explicit FreeDVReporter(QObject *parent = nullptr);
    explicit FreeDVReporter(const Service &service, QObject *parent = nullptr);
    ~FreeDVReporter() override;

    void setStation(const QString &callsign, const QString &grid) override;
    void connectToService() override;
    void disconnectFromService() override;
    void updateFrequency(quint64 hz) override;
    // "USB", "LSB", or "" while the rig is on neither.
    void updateSideband(const QString &sideband);
    void updateTx(const QString &mode, bool transmitting) override;
    void updateRxSpot(const QString &callsign, const QString &mode, int snr) override;
    // The same with the SNR as measured; the service decides how it is sent.
    void updateRxReport(const QString &callsign, const QString &mode, double snr);
    void setMessage(const QString &message);

    State state() const override { return state_; }
    // Why the service refused the sign-on, empty when it did not.  A refused
    // station is not signed on again until it is given another callsign or
    // locator, or is connected anew.
    QString refusal() const { return refusal_; }

private slots:
    void onWsConnected();
    void onWsDisconnected();
    void onWsTextMessage(const QString &message);
    void onWsError(QAbstractSocket::SocketError error);
    void onPingTimeout();
    void onReconnectTimer();
    void onFreqDebounce();

private:
    void setState(State s);
    void sioEmit(const QString &event, const QJsonObject &data);
    void sioEmitNoPayload(const QString &event);
    void resendState();
    void emitFreq();
    void scheduleReconnect();
    static QString reporterModeName(const QString &mode);
    QString tag() const { return service_.name + QLatin1Char(':'); }

    static constexpr int PROTOCOL_VERSION = 2;

    Service service_;
    QString refusal_;

    QWebSocket *socket_ = nullptr;
    QTimer *pingTimer_ = nullptr;
    QTimer *reconnectTimer_ = nullptr;
    QTimer *freqDebounceTimer_ = nullptr;

    State state_ = Disconnected;
    bool intentionalDisconnect_ = false;
    int reconnectDelay_ = 2000;
    int pingTimeout_ = 20000;

    // Station config
    QString callsign_;
    QString grid_;

    // Cached state for resend after reconnect
    quint64 lastFreq_ = 0;
    quint64 pendingFreq_ = 0;
    QString sideband_;
    QString lastMode_;
    bool lastTx_ = false;
    QString lastMessage_;
    bool fullyConnected_ = false;
};

#endif // FREEDVREPORTER_H
