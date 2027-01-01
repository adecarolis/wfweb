#include "freedvreporter.h"
#include "logcategories.h"
#include "buildinfo.h"

#include <QJsonDocument>
#include <QJsonArray>
#include <QUrl>

// A test names its own service in WFWEB_FREEDV_REPORTER_URL / WFWEB_HAMDV_URL:
// nobody is to try a program against the live maps, where every test station
// would be on show.
FreeDVReporter::Service FreeDVReporter::freedv()
{
    QString url = qEnvironmentVariable("WFWEB_FREEDV_REPORTER_URL");
    if (url.isEmpty())
        url = QStringLiteral("ws://qso.freedv.org:80/socket.io/?EIO=4&transport=websocket");
    return { QStringLiteral("FreeDVReporter"), url, QStringLiteral("report"), true };
}

// The map of Mondrian, NORA and PACE stations (resources/*-vocoder/docs/reporting.md).
FreeDVReporter::Service FreeDVReporter::hamdv()
{
    QString url = qEnvironmentVariable("WFWEB_HAMDV_URL");
    if (url.isEmpty())
        url = QStringLiteral("wss://hamdv.rfcake.com/socket.io/?EIO=4&transport=websocket");
    return { QStringLiteral("HamDV reporter"), url, QStringLiteral("report_wo"), false };
}

FreeDVReporter::FreeDVReporter(QObject *parent)
    : FreeDVReporter(freedv(), parent)
{
}

FreeDVReporter::FreeDVReporter(const Service &service, QObject *parent)
    : SpotReporter(parent), service_(service)
{
    socket_ = new QWebSocket(QString(), QWebSocketProtocol::VersionLatest, this);
    connect(socket_, &QWebSocket::connected, this, &FreeDVReporter::onWsConnected);
    connect(socket_, &QWebSocket::disconnected, this, &FreeDVReporter::onWsDisconnected);
    connect(socket_, &QWebSocket::textMessageReceived, this, &FreeDVReporter::onWsTextMessage);
    connect(socket_, QOverload<QAbstractSocket::SocketError>::of(&QWebSocket::error),
            this, &FreeDVReporter::onWsError);

    pingTimer_ = new QTimer(this);
    pingTimer_->setSingleShot(true);
    connect(pingTimer_, &QTimer::timeout, this, &FreeDVReporter::onPingTimeout);

    reconnectTimer_ = new QTimer(this);
    reconnectTimer_->setSingleShot(true);
    connect(reconnectTimer_, &QTimer::timeout, this, &FreeDVReporter::onReconnectTimer);

    freqDebounceTimer_ = new QTimer(this);
    freqDebounceTimer_->setSingleShot(true);
    freqDebounceTimer_->setInterval(500);
    connect(freqDebounceTimer_, &QTimer::timeout, this, &FreeDVReporter::onFreqDebounce);
}

FreeDVReporter::~FreeDVReporter()
{
    disconnectFromService();
}

void FreeDVReporter::setStation(const QString &callsign, const QString &grid)
{
    bool changed = (callsign_ != callsign || grid_ != grid);
    callsign_ = callsign;
    grid_ = grid;

    // Signed on, or refused, as another station: sign on again as this one
    if (changed && (state_ == Connected || !refusal_.isEmpty())) {
        disconnectFromService();
        connectToService();
    }
}

void FreeDVReporter::connectToService()
{
    if (callsign_.isEmpty() || grid_.isEmpty()) {
        qWarning().noquote() << tag() << "cannot connect without callsign and grid";
        return;
    }
    if (state_ == Connected || state_ == Connecting)
        return;

    intentionalDisconnect_ = false;
    reconnectDelay_ = 2000;
    fullyConnected_ = false;
    refusal_.clear();
    setState(Connecting);

    const QUrl url(service_.url);
    qInfo().noquote() << tag() << "connecting to" << url.toString();
    socket_->open(url);
}

void FreeDVReporter::disconnectFromService()
{
    intentionalDisconnect_ = true;
    fullyConnected_ = false;
    refusal_.clear();
    reconnectTimer_->stop();
    pingTimer_->stop();
    freqDebounceTimer_->stop();

    if (socket_->state() != QAbstractSocket::UnconnectedState) {
        socket_->close();
    }
    setState(Disconnected);
}

void FreeDVReporter::updateFrequency(quint64 hz)
{
    pendingFreq_ = hz;
    if (!freqDebounceTimer_->isActive())
        freqDebounceTimer_->start();
}

// The sideband travels with the frequency (reporter protocol of FreeDV 3.0):
// a station is asked to QSY to a frequency and a sideband.  A change of
// sideband alone sends the last frequency again.
void FreeDVReporter::updateSideband(const QString &sideband)
{
    if (sideband == sideband_) return;
    sideband_ = sideband;
    if (fullyConnected_ && lastFreq_ > 0) emitFreq();
}

// Always with the sideband field, empty when it is not known, so that going
// back to not knowing is passed on too.
void FreeDVReporter::emitFreq()
{
    QJsonObject data;
    data["freq"] = (qint64)lastFreq_;
    data["sideband"] = sideband_;
    sioEmit("freq_change", data);
}

void FreeDVReporter::updateTx(const QString &mode, bool transmitting)
{
    // Told already: the web server says it again on every page that connects.
    if (fullyConnected_ && mode == lastMode_ && transmitting == lastTx_) return;
    lastMode_ = mode;
    lastTx_ = transmitting;

    if (!fullyConnected_) return;

    QJsonObject data;
    data["mode"] = reporterModeName(mode);
    data["transmitting"] = transmitting;
    sioEmit("tx_report", data);
}

void FreeDVReporter::updateRxSpot(const QString &callsign, const QString &mode, int snr)
{
    updateRxReport(callsign, mode, snr);
}

// The FreeDV Reporter takes whole dB; the other map a tenth.
void FreeDVReporter::updateRxReport(const QString &callsign, const QString &mode, double snr)
{
    if (!fullyConnected_) {
        qInfo().noquote() << tag() << "rx_report skipped (not connected), callsign=" << callsign;
        return;
    }

    QJsonObject data;
    data["callsign"] = callsign;
    data["mode"] = reporterModeName(mode);
    if (service_.wholeDbSnr) data["snr"] = (int)snr;
    else                     data["snr"] = qRound(snr * 10.0) / 10.0;
    sioEmit("rx_report", data);
    qInfo().noquote() << tag() << "sent rx_report callsign=" << callsign
                      << "mode=" << reporterModeName(mode) << "snr=" << data["snr"].toDouble();
}

// The caller hands over the mode under the service's own name
// (DvMode::reporterMode, "RADEV2"): nothing to translate here.
QString FreeDVReporter::reporterModeName(const QString &mode)
{
    return mode;
}

void FreeDVReporter::setMessage(const QString &message)
{
    lastMessage_ = message;
    if (!fullyConnected_) return;

    QJsonObject data;
    data["message"] = message;
    sioEmit("message_update", data);
}

// --- Socket.IO framing ---

void FreeDVReporter::onWsConnected()
{
    qInfo().noquote() << tag() << "WebSocket connected, awaiting Engine.IO open";
    // Wait for Engine.IO open packet (type 0)
}

void FreeDVReporter::onWsDisconnected()
{
    pingTimer_->stop();
    fullyConnected_ = false;

    if (!refusal_.isEmpty()) {
        // Refused: signing on again as the same station would be refused again.
        setState(Error);
    } else if (!intentionalDisconnect_) {
        qWarning().noquote() << tag() << "disconnected unexpectedly";
        setState(Error);
        scheduleReconnect();
    } else {
        setState(Disconnected);
    }
}

void FreeDVReporter::onWsTextMessage(const QString &message)
{
    if (message.isEmpty()) return;

    QChar type = message.at(0);

    switch (type.toLatin1()) {
    case '0': {
        // Engine.IO open: 0{"sid":"...","pingInterval":5000,"pingTimeout":5000,...}
        QJsonDocument doc = QJsonDocument::fromJson(message.mid(1).toUtf8());
        if (doc.isObject()) {
            QJsonObject obj = doc.object();
            int pingInterval = obj["pingInterval"].toInt(5000);
            pingTimeout_ = obj["pingTimeout"].toInt(20000);
            // Ping watchdog: the server pings every pingInterval, so the next
            // one is due within pingInterval + pingTimeout.  (pingTimeout + 5 s
            // was the FreeDV Reporter's 5 s interval written in; the other
            // map pings every 25 s.)
            pingTimer_->setInterval(pingInterval + pingTimeout_);
            pingTimer_->start();
        }

        // Send Socket.IO namespace connect with auth
        QJsonObject auth;
        auth["role"] = service_.role;
        auth["callsign"] = callsign_;
        auth["grid_square"] = grid_;
        auth["version"] = QString("wfweb %1").arg(
            QString(wfwebVersion()));
        auth["rx_only"] = false;
#ifdef Q_OS_LINUX
        auth["os"] = "linux";
#elif defined(Q_OS_MACOS)
        auth["os"] = "macOS";
#elif defined(Q_OS_WIN)
        auth["os"] = "windows";
#else
        auth["os"] = "unknown";
#endif
        auth["protocol_version"] = PROTOCOL_VERSION;

        QString connectMsg = "40" + QString::fromUtf8(
            QJsonDocument(auth).toJson(QJsonDocument::Compact));
        socket_->sendTextMessage(connectMsg);
        qInfo().noquote() << tag() << "sent auth for" << callsign_;
        break;
    }
    case '2':
        // Engine.IO ping — respond with pong
        socket_->sendTextMessage("3");
        pingTimer_->start(); // reset watchdog
        break;
    case '3':
        // Engine.IO pong (shouldn't happen, but reset watchdog anyway)
        pingTimer_->start();
        break;
    case '4': {
        // Socket.IO packet
        if (message.length() < 2) break;
        QChar sioType = message.at(1);

        if (sioType == '0') {
            // Socket.IO connect ACK: 40{"sid":"..."}
            qInfo().noquote() << tag() << "namespace connected";
            // The server will send events now; connection_successful comes as a 42 event
        }
        else if (sioType == '2') {
            // Socket.IO event: 42["event_name",{data}]
            QString payload = message.mid(2);
            QJsonDocument doc = QJsonDocument::fromJson(payload.toUtf8());
            if (doc.isArray()) {
                QJsonArray arr = doc.array();
                QString event = arr.at(0).toString();

                if (event == "connection_successful") {
                    qInfo().noquote() << tag() << "connection successful, reporting as"
                                      << callsign_ << grid_;
                    fullyConnected_ = true;
                    reconnectDelay_ = 2000; // reset backoff on success
                    setState(Connected);
                    resendState();
                }
                // Other events (new_connection, freq_change, etc.) ignored for now
            }
        }
        else if (sioType == '4') {
            // Socket.IO connect error: 44{"message":"..."}.  The sign-on was
            // refused (no locator, a callsign the service does not take) and
            // the server closes the connection.
            const QJsonObject obj = QJsonDocument::fromJson(message.mid(2).toUtf8()).object();
            refusal_ = obj.value("message").toString().simplified().left(200);
            if (refusal_.isEmpty()) refusal_ = QStringLiteral("sign-on refused");
            qWarning().noquote() << tag() << "refused the sign-on of" << callsign_ << grid_
                                 << ":" << refusal_;
            fullyConnected_ = false;
            reconnectTimer_->stop();
            setState(Error);
            socket_->close();
        }
        break;
    }
    case '1':
        // Engine.IO close
        qInfo().noquote() << tag() << "server closed connection";
        socket_->close();
        break;
    default:
        break;
    }
}

void FreeDVReporter::onWsError(QAbstractSocket::SocketError error)
{
    Q_UNUSED(error);
    qWarning().noquote() << tag() << "WebSocket error:" << socket_->errorString();
    if (state_ != Disconnected && refusal_.isEmpty()) {
        setState(Error);
        scheduleReconnect();
    }
}

void FreeDVReporter::onPingTimeout()
{
    qWarning().noquote() << tag() << "ping timeout, reconnecting";
    fullyConnected_ = false;
    socket_->close();
    // onWsDisconnected will trigger reconnect
}

void FreeDVReporter::onReconnectTimer()
{
    if (intentionalDisconnect_) return;
    qInfo().noquote() << tag() << "attempting reconnect (delay was" << reconnectDelay_ << "ms)";
    connectToService();
}

void FreeDVReporter::onFreqDebounce()
{
    if (pendingFreq_ == lastFreq_)
        return;

    lastFreq_ = pendingFreq_;

    if (!fullyConnected_) return;

    emitFreq();
}

void FreeDVReporter::setState(State s)
{
    if (state_ != s) {
        state_ = s;
        emit stateChanged(s);
    }
}

void FreeDVReporter::sioEmit(const QString &event, const QJsonObject &data)
{
    if (socket_->state() != QAbstractSocket::ConnectedState) return;

    QJsonArray arr;
    arr.append(event);
    arr.append(data);
    QString msg = "42" + QString::fromUtf8(
        QJsonDocument(arr).toJson(QJsonDocument::Compact));
    socket_->sendTextMessage(msg);
}

void FreeDVReporter::sioEmitNoPayload(const QString &event)
{
    if (socket_->state() != QAbstractSocket::ConnectedState) return;

    QJsonArray arr;
    arr.append(event);
    arr.append(QJsonObject());
    QString msg = "42" + QString::fromUtf8(
        QJsonDocument(arr).toJson(QJsonDocument::Compact));
    socket_->sendTextMessage(msg);
}

void FreeDVReporter::resendState()
{
    // After connection_successful, re-send cached state
    if (lastFreq_ > 0) emitFreq();

    if (!lastMode_.isEmpty()) {
        QJsonObject data;
        data["mode"] = reporterModeName(lastMode_);
        data["transmitting"] = lastTx_;
        sioEmit("tx_report", data);
    }

    if (!lastMessage_.isEmpty()) {
        QJsonObject data;
        data["message"] = lastMessage_;
        sioEmit("message_update", data);
    }
}

void FreeDVReporter::scheduleReconnect()
{
    if (intentionalDisconnect_) return;

    reconnectTimer_->start(reconnectDelay_);
    // Exponential backoff capped at 60s
    reconnectDelay_ = qMin(reconnectDelay_ * 2, 60000);
}
