#include "webserver.h"
#include <QNetworkInterface>
#include <QtMath>
#include "logcategories.h"
#include "wfweb_version.h"
#include "buildinfo.h"
#include "wsjtxmessage.h"
#include <cmath>

static quint64 jsonHz(const QJsonValue &v);   // a Hz field from JSON, bounded; defined above handleCommand

#include <QStandardPaths>
#include <QDir>
#include <QDirIterator>
#include <QSaveFile>
#include <QCryptographicHash>
#include <QProcess>
#include <QSettings>
#include <QRegularExpression>
#include <QSslConfiguration>
#include <QTimer>
#include <QThread>
#include <QDateTime>
#include <QSaveFile>
#include <QRandomGenerator>
#include <QHostInfo>
#include <QNetworkRequest>
#include <QCoreApplication>
#include <thread>

#ifdef Q_OS_WIN
#include <windows.h>
#include <objbase.h>
#endif

#if defined(Q_OS_WIN) || defined(Q_OS_MACOS)
#include <openssl/evp.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#include <openssl/pem.h>
#include <openssl/bn.h>
#endif

#ifdef Q_OS_MACOS
#include "tlsproxy.h"
#endif

// Fixed gain on the packet modem's output to the rig's USB input, where
// full scale would clip.  (It used to be the classic FreeDV modes' ALC gain,
// which sat at this value unless one of them had been on the air.)
static constexpr float PACKET_USB_TX_GAIN = 0.25f;

// The voice modems' pacer (modemTxQueue, ModemTxPacer).  Slices one drain
// tick may send to catch up with the clock, to a LAN rig: 120 ms, one RADE
// V1 frame, which the IC-705 took in one go (2026-11-19).  At two a tick the
// drain kept up only while the ticks came at most 40 ms apart (#167).
static constexpr int MODEM_LAN_CATCHUP_SLICES = 6;
// The same 120 ms to the rig's USB codec, in 10 ms writes, and never more
// than the device has room for.
static constexpr int MODEM_USB_CATCHUP_SLICES = 12;
// Silence in the sound device as an over starts, at least: what a late
// timer tick may take before the device runs out (modemTxPrimeUsb).  At
// 50 ms two of the first nine overs on the air had a tick of 86 and 269 ms
// that emptied it, and the station listening lost the rest of the over
// (2026-12-28).
static constexpr int MODEM_USB_PREFILL_MS = 150;
#ifdef Q_OS_MACOS
// Qt's CoreAudio output has an 8192 byte buffer unless told otherwise, 85 ms
// of mono audio, and keeps the size it was first opened with.  A device
// that takes 43 ms at a time (a loopback device does) leaves that buffer
// swinging between full and empty under a steady writer: no room for a
// reserve, and an underrun stops the audio unit (2026-12-28).  Asked for as
// the device is created; the other platforms keep their backend's buffer.
static constexpr int MODEM_USB_MAC_BUFFER_MS = 200;
#endif

// Repeater duplex direction on the wire. The browser and the REST clients
// speak these three names; the parser only ever caches simplex / DUP- / DUP+,
// so the default arm is just a guard.
// The rig's make for the browser (its CW keyer model keys Icom timing).
static QString manufacturerName(manufacturersType_t m)
{
    switch (m) {
    case manufIcom: return QStringLiteral("Icom");
    case manufKenwood: return QStringLiteral("Kenwood");
    case manufYaesu: return QStringLiteral("Yaesu");
    case manufFlexRadio: return QStringLiteral("FlexRadio");
    }
    return QStringLiteral("Unknown");
}

static QString duplexModeName(duplexMode_t dm)
{
    switch (dm) {
    case dmDupMinus: return QStringLiteral("DUP-");
    case dmDupPlus:  return QStringLiteral("DUP+");
    default:         return QStringLiteral("OFF");
    }
}

// Inverse of duplexModeName(). Returns dmSimplex for anything unrecognised,
// which is the safe direction: it turns the repeater shift off.
static duplexMode_t duplexModeFromName(const QString &name)
{
    if (name.compare(QLatin1String("DUP-"), Qt::CaseInsensitive) == 0) return dmDupMinus;
    if (name.compare(QLatin1String("DUP+"), Qt::CaseInsensitive) == 0) return dmDupPlus;
    return dmSimplex;
}

// Repeater access tone on the wire. The names follow the labels Icom prints on
// the rig itself, so what the browser shows matches the front panel. The UI
// only offers the first four; the combined modes exist because a rig with the
// "Tone Squelch Type" register can be left in one from its front panel and we
// must be able to report that faithfully rather than lie about it.
static QString toneModeName(rptAccessTxRx_t m)
{
    switch (m) {
    case ratrTN: return QStringLiteral("TONE");
    case ratrNT: return QStringLiteral("TSQL");
    case ratrDD: return QStringLiteral("DTCS");
    case ratrDN: return QStringLiteral("DTCS(T)");
    case ratrTD: return QStringLiteral("TONE(T)/DTCS(R)");
    case ratrDT: return QStringLiteral("DTCS(T)/TSQL(R)");
    case ratrTT: return QStringLiteral("TONE(T)/TSQL(R)");
    default:     return QStringLiteral("OFF");
    }
}

// Inverse of toneModeName(). Anything unrecognised turns the tone off, which
// is the safe direction — it can only stop us keying a repeater, never start.
static rptAccessTxRx_t toneModeFromName(const QString &name)
{
    const QString n = name.trimmed().toUpper();
    if (n == QLatin1String("TONE"))            return ratrTN;
    if (n == QLatin1String("TSQL"))            return ratrNT;
    if (n == QLatin1String("DTCS"))            return ratrDD;
    if (n == QLatin1String("DTCS(T)"))         return ratrDN;
    if (n == QLatin1String("TONE(T)/DTCS(R)")) return ratrTD;
    if (n == QLatin1String("DTCS(T)/TSQL(R)")) return ratrDT;
    if (n == QLatin1String("TONE(T)/TSQL(R)")) return ratrTT;
    return ratrNN;
}

// Look a tone / DTCS register up in the rig's own table. The toneInfo we hand
// the queue carries the rig's label as well as the register, because the
// memory writer matches stored channels by name.
static bool findToneByReg(const std::vector<toneInfo> &table, ushort reg, toneInfo *out)
{
    for (const toneInfo &t : table) {
        if (t.tone == reg) { *out = t; return true; }
    }
    return false;
}

// Does the mode transmit a CTCSS tone / squelch on one?
static bool toneModeUsesTone(rptAccessTxRx_t m)
{
    return m == ratrTN || m == ratrTD || m == ratrTT;
}
static bool toneModeUsesTsql(rptAccessTxRx_t m)
{
    return m == ratrNT || m == ratrDT || m == ratrTT;
}
static bool toneModeUsesDtcs(rptAccessTxRx_t m)
{
    return m == ratrDD || m == ratrDN || m == ratrTD || m == ratrDT;
}

webServer::webServer(QObject *parent) :
    QObject(parent)
{
    // wfweb's own memory channels (issue #114), next to the generated TLS
    // cert. Opened unconditionally: whether it gets used is decided per rig
    // by memoryContentsSupported(), which needs rigCaps we don't have yet.
    memStore.open(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation)
                  + "/memories.json");
}

webServer::~webServer()
{
    wsjtxSendClose();
    // A digital over cut short by the shutdown: put the compressor back.
    // Same dispatch-before-close guarantee as the DATA MOD OFF restore below.
    releaseCompressorHold();
    // Restore DATA MOD OFF setting if mic was active.  ~servermain() waits
    // for the queue to dispatch this before it closes the rig port.
    if (dataOffModSaved && queue) {
        queue->addUnique(priorityImmediate, queueItem(funcDATAOffMod, QVariant::fromValue<rigInput>(savedDataOffMod), false, 0));
        dataOffModSaved = false;
        micActiveClient = nullptr;
        qInfo() << "Web: Restored DATA MOD OFF setting (server shutting down)";
    }
    if (statusTimer) {
        statusTimer->stop();
    }
    usbTxReset();
    if (usbAudioOutput) {
        usbAudioOutput->stop();
        delete usbAudioOutput;
        usbAudioOutput = nullptr;
        usbAudioOutputDevice = nullptr;
    }
    if (usbAudioPollTimer) {
        usbAudioPollTimer->stop();
        delete usbAudioPollTimer;
        usbAudioPollTimer = nullptr;
    }
    if (usbAudioInput) {
        usbAudioInput->stop();
        delete usbAudioInput;
        usbAudioInput = nullptr;
    }
    if (modemTxTimer) {
        modemTxTimer->stop();
    }
    // Each of these objects is deleted as its thread finishes (deleteLater
    // on QThread::finished), inside wait(): the pointer goes with it.
    if (dvThread) {
        if (dvModem) dvModem->stopRequested.store(true);
        dvThread->quit();
        dvThread->wait();
        dvModem = nullptr;
    }
    if (dwThread) {
        dwThread->quit();
        dwThread->wait();
        dwProc = nullptr;
    }
    if (txConverterThread) {
        txConverterThread->quit();
        txConverterThread->wait();
        txConverter = nullptr;
    }
    if (rxConverterThread) {
        rxConverterThread->quit();
        rxConverterThread->wait();
        rxConverter = nullptr;
    }
#ifdef Q_OS_MACOS
    if (tlsProxyWorker) {
        tlsProxyWorker->stop();
    }
    if (tlsProxyThread) {
        tlsProxyThread->quit();
        tlsProxyThread->wait();
    }
#endif
    if (wsServer) {
        wsServer->close();
    }
    if (restServer) {
        restServer->close();
    }
    if (httpServer) {
        httpServer->close();
    }
    audioClients.clear();
    // A QWebSocket's destructor closes its socket and emits disconnected.
    // Not to us: onWsDisconnected would run the seat and on-air bookkeeping
    // on a server half torn down (it reached the RADE processor deleted
    // above: SIGSEGV on every stop of a --shared server with a browser
    // connected, 2026-11-22).
    for (QWebSocket *c : qAsConst(wsClients))
        c->disconnect(this);
    if (access_) {
        for (QWebSocket *c : qAsConst(wsClients)) access_->noteSeen(wsInfo.value(c).who.userId, true);
        access_->expireSessions();   // writes what the last minute changed
    }
    qDeleteAll(wsClients);
    wsClients.clear();
}


#if defined(Q_OS_WIN) || defined(Q_OS_MACOS)
// Generate a self-signed PEM certificate and key using the OpenSSL C API.
// Returns true on success, writing PEM files to certPath and keyPath.
static bool generateSelfSignedCert(const QString &certPath, const QString &keyPath)
{
    bool ok = false;
    EVP_PKEY *pkey = nullptr;
    X509 *x509 = nullptr;
    BIO *certBio = nullptr;
    BIO *keyBio = nullptr;
    RSA *rsa = nullptr;
    BIGNUM *bn = nullptr;

    // Generate 2048-bit RSA key
    pkey = EVP_PKEY_new();
    if (!pkey) goto cleanup;

    rsa = RSA_new();
    bn = BN_new();
    if (!rsa || !bn) goto cleanup;
    if (!BN_set_word(bn, RSA_F4)) goto cleanup;
    if (!RSA_generate_key_ex(rsa, 2048, bn, nullptr)) goto cleanup;
    if (!EVP_PKEY_assign_RSA(pkey, rsa)) goto cleanup;
    rsa = nullptr; // now owned by pkey

    // Create X509 certificate
    x509 = X509_new();
    if (!x509) goto cleanup;

    ASN1_INTEGER_set(X509_get_serialNumber(x509), 1);
    X509_gmtime_adj(X509_get_notBefore(x509), 0);
    X509_gmtime_adj(X509_get_notAfter(x509), 365L * 10 * 24 * 3600); // 10 years
    X509_set_pubkey(x509, pkey);

    {
        // Own name object: OpenSSL 4 returns the certificate's as const
        X509_NAME *name = X509_NAME_new();
        if (!name) goto cleanup;
        X509_NAME_add_entry_by_txt(name, "CN", MBSTRING_ASC,
                                   reinterpret_cast<const unsigned char *>("wfweb"), -1, -1, 0);
        X509_set_subject_name(x509, name);
        X509_set_issuer_name(x509, name); // self-signed
        X509_NAME_free(name);
    }

    if (!X509_sign(x509, pkey, EVP_sha256())) goto cleanup;

    // Write certificate PEM
    certBio = BIO_new_file(certPath.toLocal8Bit().constData(), "wb");
    if (!certBio) goto cleanup;
    if (!PEM_write_bio_X509(certBio, x509)) goto cleanup;

    // Write private key PEM (unencrypted)
    keyBio = BIO_new_file(keyPath.toLocal8Bit().constData(), "wb");
    if (!keyBio) goto cleanup;
    if (!PEM_write_bio_PrivateKey(keyBio, pkey, nullptr, nullptr, 0, nullptr, nullptr)) goto cleanup;

    ok = true;

cleanup:
    if (certBio) BIO_free(certBio);
    if (keyBio) BIO_free(keyBio);
    if (x509) X509_free(x509);
    if (pkey) EVP_PKEY_free(pkey);
    if (rsa) RSA_free(rsa);
    if (bn) BN_free(bn);
    return ok;
}
#endif // Q_OS_WIN || Q_OS_MACOS

bool webServer::setupSsl()
{
    if (!QSslSocket::supportsSsl()) {
        qInfo() << "Web: SSL not supported on this system, using plain HTTP";
        return false;
    }

    QString dataDir = QStandardPaths::writableLocation(QStandardPaths::AppDataLocation);
    QDir().mkpath(dataDir);
    QString certPath = dataDir + "/wfweb-web.crt";
    QString keyPath = dataDir + "/wfweb-web.key";

    // --cert/--key: a certificate of the operator's own (Let's Encrypt, a
    // club CA).  A missing file is a configuration error, not a reason to
    // fall back to the generated one: the browser would warn and the
    // operator would blame the certificate they just installed.
    if (!tlsCertFile_.isEmpty() || !tlsKeyFile_.isEmpty()) {
        if (!QFile::exists(tlsCertFile_) || !QFile::exists(tlsKeyFile_)) {
            fatalConfig(QString("Web: certificate or key file not found (--cert %1 --key %2)")
                        .arg(tlsCertFile_, tlsKeyFile_));
            return false;
        }
        certPath = tlsCertFile_;
        keyPath = tlsKeyFile_;
        selfSigned_ = false;
    }

    // Generate self-signed cert if not present
    if (selfSigned_ && (!QFile::exists(certPath) || !QFile::exists(keyPath))) {
        qInfo() << "Web: Generating self-signed SSL certificate...";
#if defined(Q_OS_WIN) || defined(Q_OS_MACOS)
        // Use OpenSSL C API directly (openssl CLI not available on Windows,
        // avoids Secure Transport issues on macOS)
        if (!generateSelfSignedCert(certPath, keyPath)) {
            qWarning() << "Web: Failed to generate SSL certificate via OpenSSL API";
            return false;
        }
#else
        QProcess proc;
        proc.start("openssl", QStringList()
            << "req" << "-x509" << "-newkey" << "rsa:2048"
            << "-keyout" << keyPath << "-out" << certPath
            << "-days" << "3650" << "-nodes"
            << "-subj" << "/CN=wfweb");
        if (!proc.waitForFinished(10000) || proc.exitCode() != 0) {
            qWarning() << "Web: Failed to generate SSL certificate:" << proc.readAllStandardError();
            return false;
        }
#endif
        qInfo() << "Web: SSL certificate generated at" << certPath;
    }

#ifdef Q_OS_MACOS
    sslCertPath = certPath;
    sslKeyPath = keyPath;
    // On macOS, Qt5 uses Secure Transport which always sends CertificateRequest
    // to clients, causing Safari to prompt for a client certificate.
    // Use an OpenSSL-based TLS proxy instead.
    if (!QSslSocket::sslLibraryVersionString().contains("OpenSSL")) {
        useOpenSslProxy = true;
        qInfo() << "Web: Will use OpenSSL TLS proxy (Secure Transport workaround)";
        return true;
    }
#endif

    // Load certificate into Qt types (non-proxy path).  The file may carry
    // the chain (Let's Encrypt's fullchain.pem): the first certificate is
    // ours, the rest go out with it so browsers can build the path.
    QFile certFile(certPath);
    if (!certFile.open(QIODevice::ReadOnly)) {
        if (!selfSigned_) fatalConfig("Web: cannot read certificate " + certPath);
        else qWarning() << "Web: Cannot read SSL certificate";
        return false;
    }
    sslChain = QSslCertificate::fromDevice(&certFile, QSsl::Pem);
    certFile.close();
    sslCert = sslChain.isEmpty() ? QSslCertificate() : sslChain.first();
    if (sslCert.isNull()) {
        if (!selfSigned_) fatalConfig("Web: no certificate in " + certPath);
        else qWarning() << "Web: Invalid SSL certificate";
        return false;
    }

    // Load private key: RSA, or the EC keys Let's Encrypt issues by default.
    QFile keyFile(keyPath);
    if (!keyFile.open(QIODevice::ReadOnly)) {
        if (!selfSigned_) fatalConfig("Web: cannot read private key " + keyPath);
        else qWarning() << "Web: Cannot read SSL private key";
        return false;
    }
    const QByteArray keyPem = keyFile.readAll();
    keyFile.close();
    sslKey = QSslKey(keyPem, QSsl::Rsa, QSsl::Pem);
    if (sslKey.isNull()) sslKey = QSslKey(keyPem, QSsl::Ec, QSsl::Pem);
    if (sslKey.isNull()) {
        if (!selfSigned_) fatalConfig("Web: unreadable private key " + keyPath + " (PEM, RSA or EC, unencrypted)");
        else qWarning() << "Web: Invalid SSL private key";
        return false;
    }

    if (selfSigned_)
        qInfo() << "Web: SSL certificate loaded successfully";
    else
        qInfo().noquote() << "Web: using certificate" << certPath
                          << QString("(%1 in chain, expires %2)").arg(sslChain.size())
                             .arg(sslCert.expiryDate().toString(Qt::ISODate));
    return true;
}

void webServer::fatalConfig(const QString &message)
{
    qCritical().noquote() << message;
    // This runs on the web thread before the main loop may even have
    // started; a queued call reaches exit() once it has.
    QMetaObject::invokeMethod(QCoreApplication::instance(), [] { QCoreApplication::exit(2); },
                              Qt::QueuedConnection);
}

void webServer::init(quint16 httpPort, quint16 wsPort)
{
    webHttpsPort = httpPort; // remembered for the REST-port signpost (#69)
    this->setObjectName("Web Server");
    queue = cachingQueue::getInstance();
    rigCaps = queue->getRigCaps();

    connect(queue, SIGNAL(rigCapsUpdated(rigCapabilities*)), this, SLOT(receiveRigCaps(rigCapabilities*)));
    connect(queue, SIGNAL(cacheUpdated(cacheItem)), this, SLOT(receiveCache(cacheItem)));

    // A rig that keeps refusing the tuner-status read has nothing to tune (an
    // IC-705 declares the command for the optional AH-705 and answers FA
    // without one): pull the TUNE tile once the queue gives up on the read.
    // receiveCache() restores it the moment a real value arrives.
    connect(queue, &cachingQueue::cacheRejected, this, [this](cacheItem item) {
        if (item.command != funcTunerStatus || tunerRejected) return;
        tunerRejected = true;
        QJsonObject update;
        update["type"] = "update";
        update["hasTuner"] = false;
        sendJsonToAll(update);
    });

    sslEnabled = setupSsl();
    httpsActive_ = sslEnabled;

    if (sslEnabled) {
#ifdef Q_OS_MACOS
        if (useOpenSslProxy) {
            // macOS: plain HTTP server on localhost, TLS proxy on the real port
            httpServer = new QTcpServer(this);
            if (httpServer->listen(QHostAddress::LocalHost, 0)) {
                internalHttpPort = httpServer->serverPort();
                qInfo() << "Web: Internal HTTP server on localhost:" << internalHttpPort;
                connect(httpServer, &QTcpServer::newConnection, this, &webServer::onHttpConnection);
            } else {
                qWarning() << "Web: Internal HTTP server failed to listen";
            }

            // Start OpenSSL TLS proxy in its own thread
            tlsProxyWorker = new TlsProxyWorker(httpPort, internalHttpPort, sslCertPath, sslKeyPath);
            tlsProxyThread = new QThread(this);
            tlsProxyThread->setObjectName("TlsProxy");
            tlsProxyWorker->moveToThread(tlsProxyThread);
            connect(tlsProxyThread, &QThread::started, tlsProxyWorker, &TlsProxyWorker::start);
            connect(tlsProxyThread, &QThread::finished, tlsProxyWorker, &QObject::deleteLater);
            connect(tlsProxyWorker, &TlsProxyWorker::error, this, [this](const QString &msg) {
                qWarning() << "Web: TLS proxy error:" << msg;
                webListen_ = ListenFailed;
            });
            webListen_ = ListenOk;
            tlsProxyThread->start();
        } else
#endif
        {
            // HTTPS + WSS on a single port (Linux/Windows: QSslSocket with OpenSSL backend)
            SslTcpServer *sslServer = new SslTcpServer(this);
            sslServer->cert = sslCert;
            sslServer->chain = sslChain;
            sslServer->key = sslKey;
            httpServer = sslServer;

            if (httpServer->listen(QHostAddress::Any, httpPort)) {
                qInfo() << "Web HTTPS server listening on port" << httpPort;
                webListen_ = ListenOk;
                connect(httpServer, &QTcpServer::newConnection, this, &webServer::onHttpConnection);
            } else {
                qWarning() << "Web HTTPS server failed to listen on port" << httpPort;
                webListen_ = ListenFailed;
            }
        }

        // WebSocket server in NonSecureMode (SSL handled by SslTcpServer or TLS proxy)
        wsServer = new QWebSocketServer(QStringLiteral("wfweb Web"), QWebSocketServer::NonSecureMode, this);
        connect(wsServer, &QWebSocketServer::newConnection, this, &webServer::onWsNewConnection);

        // Plain HTTP server on wsPort for microcontrollers/scripts that don't support TLS
        restServer = new QTcpServer(this);
        if (restServer->listen(QHostAddress::Any, wsPort)) {
            qInfo() << "Web plain HTTP REST server listening on port" << wsPort
                    << "(use http:// on this port for scripts/microcontrollers)";
            restListen_ = ListenOk;
            connect(restServer, &QTcpServer::newConnection, this, &webServer::onHttpConnection);
        } else {
            qWarning() << "Web plain HTTP REST server failed to listen on port" << wsPort;
            restListen_ = ListenFailed;
        }
    } else {
        // Plain HTTP + WS on separate ports (fallback)
        httpServer = new QTcpServer(this);
        if (httpServer->listen(QHostAddress::Any, httpPort)) {
            qInfo() << "Web HTTP server listening on port" << httpPort;
            webListen_ = ListenOk;
            connect(httpServer, &QTcpServer::newConnection, this, &webServer::onHttpConnection);
        } else {
            qWarning() << "Web HTTP server failed to listen on port" << httpPort;
            webListen_ = ListenFailed;
        }

        wsServer = new QWebSocketServer(QStringLiteral("wfweb Web"), QWebSocketServer::NonSecureMode, this);
        if (wsServer->listen(QHostAddress::Any, wsPort)) {
            qInfo() << "Web WebSocket server listening on port" << wsPort;
            connect(wsServer, &QWebSocketServer::newConnection, this, &webServer::onWsNewConnection);
        } else {
            qWarning() << "Web WebSocket server failed to listen on port" << wsPort;
        }
    }

    // --shared needs a channel the session cookie cannot be read off: TLS
    // here, or a trusted proxy in front that terminates it.
    if (sharedMode_ && !sslEnabled && trustedProxies_.isEmpty())
        fatalConfig("Shared: --shared needs HTTPS (no TLS available on this host) or --trust-proxy "
                    "naming a TLS-terminating proxy in front of wfweb");
    if (sharedMode_ && restServer && restListen_.load() == ListenOk)
        qWarning() << "Shared: the plain-HTTP REST port" << wsPort
                   << "carries bearer tokens in clear text; keep it off the internet";
    if (webListen_.load() == ListenOk)
        checkPublicInterfaces(httpPort);

    // Connection hygiene for the hand-rolled HTTP side: see sweepHttpConnections().
    httpSweepTimer = new QTimer(this);
    connect(httpSweepTimer, &QTimer::timeout, this, &webServer::sweepHttpConnections);
    httpSweepTimer->start(1000);

    if (sharedMode_) {
        sharedTimer = new QTimer(this);
        connect(sharedTimer, &QTimer::timeout, this, &webServer::sharedHousekeeping);
        sharedTimer->start(60 * 1000);
        // A key held longer than the policy allows is released by us: the
        // backstop behind an operator asleep on the mic or a page that
        // never sent its key-up.
        txTimeoutTimer = new QTimer(this);
        txTimeoutTimer->setSingleShot(true);
        connect(txTimeoutTimer, &QTimer::timeout, this, [this] {
            forceUnkey(QString("TX time-out after %1 s").arg(txTimeoutSecs_));
        });
        // The seat's clocks: grace, offers, requests, idleness, time's up.
        seatTimer = new QTimer(this);
        connect(seatTimer, &QTimer::timeout, this, &webServer::seatTick);
        seatTimer->start(1000);
    }

    // Periodic status updates (meters, etc.) every 200ms
    statusTimer = new QTimer(this);
    connect(statusTimer, &QTimer::timeout, this, &webServer::sendPeriodicStatus);
    statusTimer->start(200);

    // Fingerprint the embedded SPA so an already-open tab can detect a
    // server upgrade.  The SPA's WebSocket auto-reconnects across server
    // restarts, so without this a tab keeps running pre-upgrade JS forever
    // (HTTP no-store only helps on a fresh page load).  The browser
    // compares this id on every getStatus reply and reloads itself when
    // it changes — see the 'status' handler in index.html.
    {
        QStringList paths;
        QDirIterator it(":/web", QDirIterator::Subdirectories);
        while (it.hasNext()) {
            it.next();
            if (it.fileInfo().isFile()) paths.append(it.filePath());
        }
        paths.sort();
        QCryptographicHash h(QCryptographicHash::Sha1);
        for (const QString &p : paths) {
            QFile f(p);
            if (f.open(QIODevice::ReadOnly)) h.addData(f.readAll());
        }
        spaBuildId = QString::fromLatin1(h.result().toHex().left(12));
        qInfo() << "Web: SPA build id" << spaBuildId;
    }
}

// Icom documents the IC-7600's power-on command (18 01) as accepted only at
// the [REMOTE] jack, and the rig leaves its USB interface unpowered in
// standby.  A wfweb session on the USB port can therefore switch that radio
// off but can never switch it back on — the user has to walk over and press
// POWER (issue #104).  Wired through [REMOTE] instead, power control works
// normally, and nothing on the wire tells the two cable paths apart, so this
// is a warning for the confirm dialog rather than a lost capability.
static bool powerOnNeedsRemoteJack(const rigCapabilities *caps)
{
    return caps != Q_NULLPTR && caps->modelName == QLatin1String("IC-7600");
}

void webServer::receiveRigCaps(rigCapabilities *caps)
{
    rigCaps = caps;
    if (hamdvReporter) hamdvFollowMode();   // on its map only while a radio is connected
    tunerRejected = false;   // new rig, new evidence
    agcModeSeen = -1;
    // Each rig keeps its own local channel list, so swapping radios doesn't
    // hand an IC-718's memories to an IC-706.
    memStore.setRig(rigCaps ? rigCaps->modelName : QString());
    // Notify connected clients that rig capabilities changed
    if (rigCaps) {
        QJsonObject obj;
        obj["type"] = "rigConnected";
        obj["model"] = rigCaps->modelName;
        obj["manufacturer"] = manufacturerName(rigCaps->manufacturer);
        obj["hasTransmit"] = rigCaps->hasTransmit;
        obj["hasSpectrum"] = rigCaps->hasSpectrum;
        obj["spectLenMax"] = rigCaps->spectLenMax;
        obj["spectAmpMax"] = rigCaps->spectAmpMax;
        obj["hasMainSub"] = rigCaps->hasCommand29;
        // Antenna tuner: only rigs whose .rig declares the ATU command have
        // something to tune, so the TUNE tile and the FUNC TUNER button
        // follow that capability instead of appearing on every rig.
        obj["hasTuner"] = rigCaps->commands.contains(funcTunerStatus);
        // CW break-in (OFF / SEMI / FULL): the BK-IN button in the CW bar.
        obj["hasBreakIn"] = rigCaps->commands.contains(funcBreakIn);
        // Speech compressor: the FUNC COMP tile and the GAIN COMP level row.
        obj["hasCompressor"] = rigCaps->commands.contains(funcCompressor);
        obj["hasCompLevel"] = rigCaps->commands.contains(funcCompressorLevel);
        // SSB transmit filter (WIDE / MID / NAR): the FUNC TBW tile.
        obj["hasTxBandwidth"] = rigCaps->commands.contains(funcSSBTXBandwidth);
        obj["hasPowerControl"] = rigCaps->commands.contains(funcPowerControl);
        obj["powerOnNeedsRemoteJack"] = powerOnNeedsRemoteJack(rigCaps);
        addAgcCaps(obj);
        addToneCaps(obj);
        addBandCaps(obj);
        addTxMeterCaps(obj);
        // A new rig may not have the meter the previous selection named.
        if (txMeterFunc != funcNone && !rigCaps->commands.contains(txMeterFunc))
            txMeterFunc = funcNone;
        applyTxMeterPoll();

        QJsonArray modes;
        for (const modeInfo &mi : rigCaps->modes) {
            modes.append(mi.name);
        }
        obj["modes"] = modes;
        obj["audioAvailable"] = audioConfigured;
        if (audioConfigured) {
            obj["audioSampleRate"] = (int)rigSampleRate;
        }
        obj["txAudioAvailable"] = txAudioConfigured;
        obj["rigAudioInputName"] = rigCaptureDeviceName;
        obj["freedvModes"] = QJsonArray::fromStringList(Dv::ids());
        if (!rigCaps->scopeCenterSpans.empty()) {
            QJsonArray spans;
            for (const centerSpanData &s : rigCaps->scopeCenterSpans) {
                QJsonObject span;
                span["reg"] = s.reg;
                span["name"] = s.name;
                span["freq"] = (int)s.freq;
                spans.append(span);
            }
            obj["spans"] = spans;
        }
        if (!rigCaps->scopeModes.empty()) {
            // The rig's scope modes (Center / Fixed / Scroll-C / Scroll-F) as the
            // rig file lists them; the browser picks which keys to show.
            QJsonArray scopeModes;
            for (const genericType &m : rigCaps->scopeModes) {
                if (m.num > 3) continue;
                QJsonObject sm;
                sm["num"] = (int)m.num;
                sm["name"] = m.name;
                scopeModes.append(sm);
            }
            obj["scopeModes"] = scopeModes;
        }
        // The browser may set the Fixed-mode window (setScopeEdges) only when the
        // rig file carries the 0x27 0x1E range table and both edge commands.
        obj["scopeFixedEdges"] = !rigCaps->scopeEdgeRanges.empty() &&
            rigCaps->commands.contains(funcScopeFixedEdgeFreq) && rigCaps->commands.contains(funcScopeEdge);
        if (!rigCaps->preamps.empty()) {
            QJsonArray preamps;
            for (const genericType &p : rigCaps->preamps) {
                QJsonObject po;
                po["num"] = p.num;
                po["name"] = p.name;
                // Band-limited entries (IC-705: PREAMP 2 is HF/50 MHz only).
                // Absent = valid across the rig's whole coverage.
                if (p.minFreq) po["minFreq"] = double(p.minFreq);
                if (p.maxFreq) po["maxFreq"] = double(p.maxFreq);
                preamps.append(po);
            }
            obj["preamps"] = preamps;
        }
        if (!rigCaps->attenuators.empty()) {
            QJsonArray attenuators;
            for (const genericType &a : rigCaps->attenuators) {
                QJsonObject ao;
                ao["num"] = a.num;
                ao["name"] = a.name;
                // Band-limited entries (IC-705: the attenuator is HF/50 MHz only).
                // Absent = valid across the rig's whole coverage.
                if (a.minFreq) ao["minFreq"] = double(a.minFreq);
                if (a.maxFreq) ao["maxFreq"] = double(a.maxFreq);
                attenuators.append(ao);
            }
            obj["attenuators"] = attenuators;
        }
        if (!rigCaps->antennas.empty()) {
            QJsonArray antennas;
            for (const genericType &a : rigCaps->antennas) {
                QJsonObject ao;
                ao["num"] = a.num;
                ao["name"] = a.name;
                antennas.append(ao);
            }
            obj["antennas"] = antennas;
            obj["hasRxAnt"] = rigCaps->commands.contains(funcRXAntenna);
        }
        if (!rigCaps->filters.empty()) {
            QJsonArray filters;
            for (const filterType &f : rigCaps->filters) {
                QJsonObject fo;
                fo["num"] = f.num;
                fo["name"] = f.name;
                filters.append(fo);
            }
            obj["filters"] = filters;
        }
        // Memory-group capabilities. memGroups is the highest group number
        // (IC-9700: 3, one per band); memStart is the lowest (1 on the 9700,
        // 0 on rigs whose groups are zero-based). Rigs with no groups report
        // memGroups < memStart and the browser keeps group 0.
        obj["memGroups"] = rigCaps->memGroups;
        obj["memStart"] = rigCaps->memStart;
        // Rig has a memory-mode toggle (V/M): the browser offers MEM in the
        // VFO cycle only when the rig can actually enter/leave memory mode.
        obj["hasMemoryMode"] = rigCaps->commands.contains(funcMemoryMode)
                            && memoryContentsSupported();
        // These channels are wfweb's, not the radio's (issue #114). The panel
        // says so, and hides anything that would act on the rig's own list.
        obj["memoriesLocal"] = !memoryContentsSupported();
        sendJsonToAll(obj);

        // Issue #76: rigs with an antenna selector but no periodic Antenna
        // poll (IC-746/9100/756-family, Kenwood) need one initial read so the
        // FUNC page shows the real selection. Harmless elsewhere: periodic-poll
        // rigs (IC-7610/785x) refresh it anyway and set-only rigs drop the get.
        if (!rigCaps->antennas.empty() && rigCaps->commands.contains(funcAntenna)) {
            queue->add(priorityImmediate, funcAntenna, false, 0);
        }

        // Issue #31: poll both VFOs on initial connect so the Sub VFO display
        // is populated without requiring user interaction. requestVfoUpdate()
        // schedules a 200ms-delayed read of freq/mode for VFO A and (on cmd29
        // rigs) VFO B; on non-cmd29 rigs the periodic status poll backfills
        // the inactive VFO once selected/unselected freqs are cached.
        requestVfoUpdate();
    }
}

// --- HTTP Static File Serving ---

void webServer::onHttpConnection()
{
    QTcpServer *srv = qobject_cast<QTcpServer *>(sender());
    if (!srv) return;
    QTcpSocket *socket = srv->nextPendingConnection();
    if (!socket) return;
    // Bounded: a flood of connections that never speak must not take every
    // file descriptor from the radio and the browsers already here.
    if (httpConns.size() >= kHttpMaxConnections) {
        qWarning() << "Web: too many HTTP connections, refusing" << socket->peerAddress().toString();
        socket->abort();
        socket->deleteLater();
        return;
    }
    HttpConn conn;
    conn.openedMs = conn.lastProgressMs = QDateTime::currentMSecsSinceEpoch();
    httpConns.insert(socket, conn);
    notePublicPeer(clientAddress(socket->peerAddress(), socket->peerPort(), socket->localPort()));
    // Tag connections arriving on the plain-HTTP REST port so onHttpReadyRead
    // can serve them the signpost page instead of the SPA (#69).
    if (srv == restServer)
        socket->setProperty("isRestPort", true);
    connect(socket, &QTcpSocket::readyRead, this, &webServer::onHttpReadyRead);
    connect(socket, &QTcpSocket::disconnected, this, &webServer::onHttpDisconnected);
}

// Once a second: cut connections that are going nowhere.  A request whose
// headers have not arrived in kHttpHeaderTimeoutMs (a slowloris, a TLS
// client that never finishes its handshake), and a response the client has
// not drained for kHttpDrainStallMs (a 27 MB model to a reader that
// stopped).  A slow but moving download is left alone.
void webServer::sweepHttpConnections()
{
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    QList<QTcpSocket *> dead;
    for (auto it = httpConns.begin(); it != httpConns.end(); ++it) {
        QTcpSocket *s = it.key();
        HttpConn &c = it.value();
        if (!c.requestDone) {
            // Headers: all of them within the time-out, from accept.  The
            // body after them: as long as it keeps arriving (the time-out
            // used to run to the response, so an upload slower than 10 s
            // was cut -- a log import over a weak link).  A whole request
            // waits for our answer, however long that takes us.
            if (!c.headersDone) {
                if (now - c.openedMs > kHttpHeaderTimeoutMs) dead.append(s);
            } else if (!c.requestComplete) {
                if (now - c.lastRxMs > kHttpBodyStallMs) dead.append(s);
            }
            continue;
        }
        const qint64 pending = pendingWriteBytes(s);
        if (pending < c.lastBytesToWrite) {
            c.lastBytesToWrite = pending;
            c.lastProgressMs = now;
        }
        if (pending > 0 && now - c.lastProgressMs > kHttpDrainStallMs) dead.append(s);
    }
    sweepWsClients();
    for (QTcpSocket *s : dead) {
        qInfo() << "Web: dropping stalled HTTP connection from" << s->peerAddress().toString();
        httpConns.remove(s);
        socketBuffers.remove(s);
        s->abort();
        s->deleteLater();
    }
}

qint64 webServer::httpPendingWriteBytes() const
{
    qint64 total = 0;
    for (auto it = httpConns.constBegin(); it != httpConns.constEnd(); ++it)
        if (it->requestDone) total += pendingWriteBytes(it.key());
    return total;
}

void webServer::httpRequestDone(QTcpSocket *socket)
{
    auto it = httpConns.find(socket);
    if (it == httpConns.end()) return;
    it->requestDone = true;
    it->lastProgressMs = QDateTime::currentMSecsSinceEpoch();
    it->lastBytesToWrite = pendingWriteBytes(socket);
}

qint64 webServer::pendingWriteBytes(QTcpSocket *socket)
{
    qint64 n = socket->bytesToWrite();
    if (QSslSocket *ssl = qobject_cast<QSslSocket *>(socket)) n += ssl->encryptedBytesToWrite();
    return n;
}

qint64 webServer::wsPendingBytes(QWebSocket *client) const
{
    const QPointer<QTcpSocket> raw = wsRawSocket_.value(client);
    return raw ? pendingWriteBytes(raw) : client->bytesToWrite();
}

QByteArray webServer::headerValue(const QByteArray &headerSection, const QByteArray &name)
{
    const QByteArray lower = headerSection.toLower();
    const QByteArray key = "\r\n" + name.toLower() + ":";
    int at = lower.indexOf(key);
    if (at < 0) {
        // The first header line has no CRLF in front of it.
        if (lower.startsWith(name.toLower() + ":")) at = -2;
        else return QByteArray();
    }
    const int start = at + key.size();
    int end = headerSection.indexOf("\r\n", start);
    if (end < 0) end = headerSection.size();
    return headerSection.mid(start, end - start).trimmed();
}

// Every line of a header, joined with commas as RFC 9110 reads them.  A
// proxy that adds its own X-Forwarded-For line instead of extending the
// client's (HAProxy's option forwardfor) puts it AFTER the client's: read
// alone, the first line is the client's to write.
QByteArray webServer::headerValues(const QByteArray &headerSection, const QByteArray &name)
{
    const QByteArray key = name.toLower() + ":";
    QByteArray out;
    const QList<QByteArray> lines = headerSection.split('\n');
    for (const QByteArray &raw : lines) {
        const QByteArray line = raw.trimmed();
        if (!line.toLower().startsWith(key)) continue;
        const QByteArray v = line.mid(key.size()).trimmed();
        if (v.isEmpty()) continue;
        if (!out.isEmpty()) out += ", ";
        out += v;
    }
    return out;
}

QByteArray webServer::redactedHeaders(const QByteArray &headerSection)
{
    QByteArray out;
    const QList<QByteArray> lines = headerSection.split('\n');
    for (const QByteArray &raw : lines) {
        const QByteArray lower = raw.toLower();
        if (lower.startsWith("cookie:") || lower.startsWith("authorization:"))
            out += raw.left(raw.indexOf(':') + 1) + " <redacted>\r";
        else
            out += raw;
        out += '\n';
    }
    return out;
}

// Host name of "host:port" or "scheme://host:port/..." (IPv6 brackets kept).
QString webServer::hostOf(const QString &hostOrOrigin)
{
    const QString s = hostOrOrigin.trimmed();
    const QUrl url(s.contains("://") ? s : "http://" + s);
    return url.host().toLower();
}

bool webServer::connectionIsSecure(QTcpSocket *socket) const
{
    if (qobject_cast<QSslSocket *>(socket)) return true;
#ifdef Q_OS_MACOS
    if (useOpenSslProxy && socket->localPort() == internalHttpPort) return true;
#endif
    return false;
}

// The address of whoever is at the other end.  On macOS the TLS proxy in
// front of the internal server makes that 127.0.0.1 for every browser; the
// proxy knows the real one (TlsProxyWorker::clientOf).
QHostAddress webServer::clientAddress(const QHostAddress &peer, quint16 peerPort, quint16 localPort) const
{
#ifdef Q_OS_MACOS
    if (useOpenSslProxy && localPort == internalHttpPort && peer.isLoopback()) {
        QHostAddress real;
        if (TlsProxyWorker::clientOf(peerPort, &real)) return real;
        // The proxy has already forgotten this connection (its client hung
        // up): an unknown address, and above all not 127.0.0.1, which
        // --trust-proxy may name as a proxy whose headers are believed.
        return QHostAddress();
    }
#else
    Q_UNUSED(peerPort)
    Q_UNUSED(localPort)
#endif
    return peer;
}

QString webServer::peerIp(const QHostAddress &addr)
{
    bool v4 = false;
    const quint32 ip4 = addr.toIPv4Address(&v4);
    if (v4) return QHostAddress(ip4).toString();   // "::ffff:1.2.3.4" -> "1.2.3.4"
    return addr.toString();
}

void webServer::onHttpReadyRead()
{
    QTcpSocket *socket = qobject_cast<QTcpSocket *>(sender());
    if (!socket) return;

    // One request per connection: every response says Connection: close
    // and the socket is on its way out once it is written.  Bytes that
    // arrive after that are not a second request -- without this, 200
    // requests for the page in one segment, never read, were 200 copies of
    // it (130 MB) in this socket's write buffer until the drain-stall cut.
    {
        auto it = httpConns.constFind(socket);
        // (requestComplete: a request whose answer is still being worked
        // out, a login waiting for its password check, is not followed by
        // a second one either -- each was a PBKDF2 thread of its own.)
        if (it != httpConns.constEnd() && (it->requestDone || it->requestComplete)) {
            socket->readAll();
            return;
        }
    }

    // WebSocket upgrade applies to SSL sockets or connections through the TLS
    // proxy.  Whether a request is one is decided on its whole header block,
    // read with peek() and left in the socket, since QWebSocketServer reads
    // the handshake from the socket itself.  The block may come in pieces:
    // cloudflared writes through a 4 KB buffer and with the Cloudflare Access
    // cookie and JWT the head is longer than that.  The first piece used to
    // be taken as an HTTP request and read into socketBuffers, the second,
    // holding "Upgrade:", was handed to the WebSocket server alone, which
    // closed it without an answer: no WebSocket behind Cloudflare Access
    // (2026-12-09).  So nothing is read from the socket before the end of
    // the head is in, or the head has passed kWsUpgradePeekBytes (a request
    // that long is HTTP's to handle, or refuse when it is an upgrade).
    // Header names are matched without regard to case (RFC 9110).
    const auto pendingBuf = socketBuffers.constFind(socket);
    if (connectionIsSecure(socket) && (pendingBuf == socketBuffers.constEnd() || pendingBuf->isEmpty())) {
        const QByteArray peek = socket->peek(kWsUpgradePeekBytes);
        const int end = peek.indexOf("\r\n\r\n");
        if (end < 0 && peek.size() < kWsUpgradePeekBytes) return;   // the rest of the head is on its way
        const QByteArray headers = end < 0 ? peek : peek.left(end);
        if (headerValue(headers, "Upgrade").toLower() == "websocket") {
            // The whole header block first, so the Origin check sees it.  A
            // block with no end in 16 KB is refused: a 4 KB one used to be
            // handed over unchecked, and a page chooses how long its
            // request line is, so it could push Origin out of what was read.
            if (end < 0) {
                sendHttpResponse(socket, 431, "Request Header Fields Too Large", "text/plain", "Request header too large");
                return;
            }
            // A page on another site can open a WebSocket here with this
            // browser's cookies attached.  Browsers always send Origin on an
            // upgrade; one naming another host is refused.  Scripts send no
            // Origin and pass.
            const QString origin = QString::fromLatin1(headerValue(headers, "Origin"));
            const QString host = QString::fromLatin1(headerValue(headers, "Host"));
            if (!origin.isEmpty() && !host.isEmpty() && hostOf(origin) != hostOf(host)) {
                qWarning() << "Web: WebSocket upgrade from origin" << origin << "refused (host" << host << ")";
                sendHttpResponse(socket, 403, "Forbidden", "text/plain", "Forbidden: cross-site WebSocket");
                return;
            }
            disconnect(socket, &QTcpSocket::readyRead, this, &webServer::onHttpReadyRead);
            disconnect(socket, &QTcpSocket::disconnected, this, &webServer::onHttpDisconnected);
            httpConns.remove(socket);
            wsHandover_.insert(peerKey(socket->peerAddress(), socket->peerPort()), QPointer<QTcpSocket>(socket));
            // Every X-Forwarded-For line of the upgrade, for onWsNewConnection.
            wsHandoverXff_.insert(peerKey(socket->peerAddress(), socket->peerPort()), headerValues(headers, "X-Forwarded-For"));
            wsServer->handleConnection(socket);
            return;
        }
    }

    // Accumulate — body may arrive in a later TCP segment than the headers
    socketBuffers[socket] += socket->readAll();
    const QByteArray &request = socketBuffers[socket];

    // Nothing this server takes is anywhere near this big (the largest
    // upload, an SSTV picture, is capped at 4 MB): refuse a bigger request
    // instead of buffering it for as long as the client keeps sending.
    static const int HTTP_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
    if (request.size() > HTTP_MAX_REQUEST_BYTES) {
        socketBuffers.remove(socket);
        sendRestResponse(socket, 413, QJsonObject{{"error", "Request too large"}});
        return;
    }

    // Wait until we have the complete headers
    int sepIdx = request.indexOf("\r\n\r\n");
    if (sepIdx < 0) return;
    const auto httpConn = httpConns.find(socket);
    if (httpConn != httpConns.end()) {
        httpConn->headersDone = true;
        httpConn->lastRxMs = QDateTime::currentMSecsSinceEpoch();
    }

    QByteArray headerSection = request.left(sepIdx);
    QByteArray lowerHeaders = headerSection.toLower();
    // (Cookie and Authorization are a session and an API token: a debug log
    // gets mailed with a bug report.)
    qDebug() << "REST headers:" << redactedHeaders(headerSection);

    // Shared Station: who is asking is in the headers, so whoever is going
    // to be refused is refused before a body is taken from them, and a body
    // is no bigger than its route needs.  Everything used to be buffered
    // first, 16 MB a connection, with or without an account.
    if (sharedMode_ && httpConn != httpConns.end() && !httpConn->preGated) {
        httpConn->preGated = true;
        const int lineEnd = headerSection.indexOf("\r\n");
        const QList<QByteArray> first = (lineEnd >= 0 ? headerSection.left(lineEnd) : headerSection).split(' ');
        QString p = first.size() >= 2 ? QString::fromUtf8(first[1]) : QString();
        if (p.indexOf('?') >= 0) p = p.left(p.indexOf('?'));
        if (p.startsWith("/api/v1/") && first[0] != "OPTIONS") {
            const bool authRoute = p.startsWith("/api/v1/auth/") || p == "/api/v1/auth";
            const RequestContext ctx = requestContext(socket, headerSection);
            const Access::Role role = ctx.who.authenticated ? ctx.who.role : sharedAnonymous_;
            if (!authRoute && role == Access::Role::None) {
                socketBuffers.remove(socket);
                httpConn->requestComplete = true;
                sendRestResponse(socket, 401, QJsonObject{{"error", "authentication required"}},
                                 "WWW-Authenticate: Bearer realm=\"wfweb\"\r\n");
                return;
            }
            int limit = 64 * 1024;
            if (!authRoute) {
                if (p.startsWith("/api/v1/logbook/adif")) limit = 16 * 1024 * 1024;        // a lifetime log
                else if (p.startsWith("/api/v1/logbook")) limit = 4 * 1024 * 1024;        // /exported: its ids
                else if (p.startsWith("/api/v1/sstv/images")) limit = 6 * 1024 * 1024;    // a 4 MB picture, in base64
                else if (p.startsWith("/api/v1/shared/users/import")) limit = 2 * 1024 * 1024;
                else if (p.startsWith("/api/v1/contest/clips/")) limit = 2 * 1024 * 1024;   // a recorded clip (contestClipWavMs)
                else if (p == "/api/v1/contest/keyer") limit = 256 * 1024;                // four sets of twelve messages
            }
            const int cl = lowerHeaders.indexOf("content-length:");
            if (cl >= 0) {
                const int clEnd = lowerHeaders.indexOf("\r\n", cl);
                if (headerSection.mid(cl + 15, (clEnd < 0 ? headerSection.size() : clEnd) - cl - 15).trimmed().toLongLong() > limit) {
                    socketBuffers.remove(socket);
                    httpConn->requestComplete = true;
                    sendRestResponse(socket, 413, QJsonObject{{"error", "Request too large"}});
                    return;
                }
            }
        }
    }

    // If there's a Content-Length, wait until the full body has arrived
    int clIdx = lowerHeaders.indexOf("content-length:");
    if (clIdx >= 0) {
        int clEnd = lowerHeaders.indexOf("\r\n", clIdx);
        int contentLength = headerSection.mid(clIdx + 15, clEnd - clIdx - 15).trimmed().toInt();
        if (contentLength > HTTP_MAX_REQUEST_BYTES) {
            socketBuffers.remove(socket);
            sendRestResponse(socket, 413, QJsonObject{{"error", "Request too large"}});
            return;
        }
        if (contentLength > 0 && request.length() < sepIdx + 4 + contentLength)
            return; // body not yet complete — wait for next readyRead
    }

    // Full request received — extract body then release the buffer
    if (httpConn != httpConns.end()) httpConn->requestComplete = true;
    QByteArray body;
    if (clIdx >= 0) {
        int clEnd = lowerHeaders.indexOf("\r\n", clIdx);
        int contentLength = headerSection.mid(clIdx + 15, clEnd - clIdx - 15).trimmed().toInt();
        if (contentLength > 0)
            body = request.mid(sepIdx + 4, contentLength);
    }
    socketBuffers.remove(socket);

    // Every response is buffered whole in its socket.  What the connections
    // already answered are still holding is bounded here: past the cap a
    // request is turned away (the browser's model fetch retries on its own)
    // rather than adding another 15 MB a client may never read.
    if (httpPendingWriteBytes() > kHttpMaxPendingWriteBytes) {
        qWarning() << "Web: refusing request from" << socket->peerAddress().toString()
                   << "- too much unsent response data pending";
        sendRestResponse(socket, 503, QJsonObject{{"error", "Server busy, try again"}}, "Retry-After: 5\r\n");
        return;
    }

    // Parse first line: METHOD /path HTTP/1.1
    int firstLineEnd = headerSection.indexOf("\r\n");
    QByteArray firstLine = (firstLineEnd >= 0) ? headerSection.left(firstLineEnd) : headerSection;
    QList<QByteArray> parts = firstLine.split(' ');
    if (parts.size() < 2) {
        // Not a request line.  Left unanswered it was never swept (the
        // request counted as complete, the answer as ours to give): 128 of
        // them held every connection slot.
        sendHttpResponse(socket, 400, "Bad Request", "text/plain", "Bad Request");
        return;
    }

    QString method = QString::fromUtf8(parts[0]);
    QString path = QString::fromUtf8(parts[1]);

    // Split off the query string; the logbook list endpoint takes parameters
    QUrlQuery query;
    int qIdx = path.indexOf('?');
    if (qIdx >= 0) {
        query.setQuery(path.mid(qIdx + 1));
        path = path.left(qIdx);
    }

    // OPTIONS preflight for CORS
    if (method == "OPTIONS") {
        sendRestResponse(socket, 200, QJsonObject());
        return;
    }

    // REST API routing.  Who is asking comes from the session cookie or a
    // bearer token; with --shared everything under /api/v1/ but the login
    // routes themselves needs an account.  Static files stay public: the
    // page has to load to show its login sheet.
    if (path.startsWith("/api/v1/")) {
        // One spelling per route, before anything is decided about it.  The
        // router used to drop a trailing slash after the gate had read the
        // path with it: "DELETE /api/v1/logbook/" was not the admin's
        // "DELETE /api/v1/logbook" to the gate and was to the router, so an
        // operate account cleared the log, and imported into it the same
        // way (2026-11-21).
        if (path.length() > 1 && path.endsWith('/')) path.chop(1);
        const RequestContext ctx = requestContext(socket, headerSection);
        // A write made with the session cookie comes from this station's
        // own page.  SameSite=Strict keeps other sites' requests from
        // carrying the cookie, but not a page on a sibling host of the same
        // site (www.club.org and radio.club.org): its plain-text POST needs
        // no preflight, and with the admin's cookie on it it made an admin
        // account.  Browsers name the page in Origin on every write; one
        // from another host is refused.  A script with a token sends none.
        if (sharedMode_ && ctx.who.authenticated && ctx.who.via == QLatin1String("session")
                && method.toUpper() != QLatin1String("GET") && method.toUpper() != QLatin1String("HEAD")) {
            const QString origin = QString::fromLatin1(headerValue(headerSection, "Origin"));
            const QString host = QString::fromLatin1(headerValue(headerSection, "Host"));
            if (!origin.isEmpty() && hostOf(origin) != hostOf(host)) {
                qWarning() << "Web: request from origin" << origin << "refused (host" << host << ")";
                sendRestResponse(socket, 403, QJsonObject{{"error", "cross-site request refused"}});
                return;
            }
        }
        if (path.startsWith("/api/v1/auth/") || path == "/api/v1/auth") {
            handleAuthRequest(socket, method, path, body, ctx);
            return;
        }
        if (sharedMode_) {
            // No session and no token: a visitor, with what the policy gives
            // visitors -- or nothing.
            const Access::Role role = ctx.who.authenticated ? ctx.who.role : sharedAnonymous_;
            if (role == Access::Role::None) {
                sendRestResponse(socket, 401, QJsonObject{{"error", "authentication required"}},
                                 "WWW-Authenticate: Bearer realm=\"wfweb\"\r\n");
                return;
            }
            // A shared station is operated from the page, by whoever has the
            // seat: over REST the radio is read, never set.  Not by a member,
            // not by an admin.  A token has no expiry and nobody at it, cannot
            // be asked for the seat and is not in the connection list, and
            // every rule made for a browser (level, seat, TX inhibit, audit)
            // needed a second, weaker copy for it.  (rigctld, the station's
            // own software on localhost, is the door for local programs.)
            if (Access::restReadOnly(method, path)) {
                sendRestResponse(socket, 403, QJsonObject{{"error", "a shared station is operated from the page: over REST the radio is read-only"}});
                return;
            }
            const Access::Cap cap = Access::restCapability(method, path);
            if (!Access::roleAllows(role, cap)) {
                const QString need = Access::roleName(Access::capRole(cap));
                sendRestResponse(socket, 403, QJsonObject{{"error", QString("needs %1 access").arg(need)}, {"need", need}});
                return;
            }
            // What is left of Control / Tx level here is the SSTV gallery and
            // logging a QSO, which is stamped with the call on the air: both
            // are the seat's while a browser of another account holds it.
            // Correcting the log (an edit, a delete, the export stamp) is not.
            const bool logEdit = path.startsWith("/api/v1/logbook/");
            if (seatEnabled_ && seat_.holder && (cap == Access::Cap::Control || cap == Access::Cap::Tx) && !logEdit
                && !seatHolderIs(ctx.who.authenticated ? ctx.who.userId : QString())) {
                sendRestResponse(socket, 409, QJsonObject{{"error", seatLabel(seat_.holder) + " has the seat"}, {"need", "seat"}});
                return;
            }
            if (path == "/api/v1/shared/seat") {
                handleSharedSeatRequest(socket, method, ctx);
                return;
            }
            if (path.startsWith("/api/v1/shared/reservations")) {
                handleSharedReservationsRequest(socket, method, path, body, ctx);
                return;
            }
            if (path.startsWith("/api/v1/shared/users")) {
                handleSharedUsersRequest(socket, method, path, body, ctx);
                return;
            }
            if (path == "/api/v1/shared/policy") {
                handleSharedPolicyRequest(socket, method, body, ctx);
                return;
            }
            if (path.startsWith("/api/v1/shared/connections")) {
                handleSharedConnectionsRequest(socket, method, path, ctx);
                return;
            }
            if (path == "/api/v1/shared/audit") {
                handleSharedAuditRequest(socket, method, query, ctx);
                return;
            }
            restPrincipal_ = &ctx.who;
            restIp_ = ctx.ip;
        }
        handleRestRequest(socket, method, path, query, body);
        restPrincipal_ = nullptr;
        restIp_.clear();
        return;
    }

    if (method != "GET") {
        sendHttpResponse(socket, 405, "Method Not Allowed", "text/plain", "Method Not Allowed");
        return;
    }

    // On the plain-HTTP REST port, a non-API GET is almost always a browser
    // that reached for the wrong port: serving the SPA here leaves it stuck
    // retrying a WebSocket that only lives on the HTTPS port.  Hand back a
    // signpost to the real web UI instead (#69).
    if (socket->property("isRestPort").toBool()) {
        serveRestInfoPage(socket, headerSection);
        return;
    }

    // Default to index.html
    if (path == "/") {
        path = "/index.html";
    }

    serveStaticFile(socket, path, headerSection);
}

void webServer::onHttpDisconnected()
{
    QTcpSocket *socket = qobject_cast<QTcpSocket *>(sender());
    if (socket) {
        socketBuffers.remove(socket);
        httpConns.remove(socket);
        socket->deleteLater();
    }
}

void webServer::serveStaticFile(QTcpSocket *socket, const QString &path, const QByteArray &headerSection)
{
    // The resource engine cleans the path (".." and "." segments, doubled
    // slashes), so "/models/../index.html" was the page under the model's
    // caching policy and "/.." reached the rest of the resource tree.  Only
    // the literal path of a file under :/web is served.
    if (path.contains(QLatin1String("..")) || path.contains(QLatin1String("//"))
            || path.contains(QLatin1String("/./")) || path.endsWith(QLatin1String("/."))) {
        sendHttpResponse(socket, 404, "Not Found", "text/plain", "Not Found");
        return;
    }

    // Serve from Qt resource system
    QString resourcePath = ":/web" + path;
    QFile file(resourcePath);

    if (!file.exists() || !file.open(QIODevice::ReadOnly)) {
        sendHttpResponse(socket, 404, "Not Found", "text/plain", "Not Found");
        return;
    }

    // The CW decoder's model and ONNX runtime (~27 MB together) only change
    // with a release, and the decoder fetches them on every page that opens
    // in CW.  Every other resource goes out no-store (see sendHttpResponse);
    // these two directories get a version+size ETag and "no-cache", which
    // lets the browser keep the bytes and revalidate with one small round
    // trip, answered 304 here.
    const bool revalidable = path.startsWith("/models/") || path.startsWith("/ort/");
    QByteArray extraHeaders;
    if (revalidable) {
        const QByteArray etag = "\"" WFWEB_VERSION "-" + QByteArray::number(file.size()) + "\"";
        extraHeaders = "ETag: " + etag + "\r\nCache-Control: no-cache\r\n";
        const QByteArray lower = headerSection.toLower();
        const int inm = lower.indexOf("if-none-match:");
        if (inm >= 0) {
            const int end = lower.indexOf("\r\n", inm);
            const QByteArray given = headerSection.mid(inm + 14, (end >= 0 ? end : headerSection.size()) - inm - 14).trimmed();
            if (given == etag || given == "*") {
                file.close();
                sendHttpResponse(socket, 304, "Not Modified", "application/octet-stream", QByteArray(), extraHeaders);
                return;
            }
        }
    }

    QByteArray body = file.readAll();
    file.close();

    // Determine content type
    QByteArray contentType = "application/octet-stream";
    if (path.endsWith(".html")) contentType = "text/html; charset=utf-8";
    else if (path.endsWith(".js")) contentType = "application/javascript; charset=utf-8";
    else if (path.endsWith(".mjs")) contentType = "application/javascript; charset=utf-8";
    else if (path.endsWith(".map")) contentType = "application/json; charset=utf-8";
    else if (path.endsWith(".css")) contentType = "text/css; charset=utf-8";
    else if (path.endsWith(".png")) contentType = "image/png";
    else if (path.endsWith(".svg")) contentType = "image/svg+xml";
    else if (path.endsWith(".ico")) contentType = "image/x-icon";
    else if (path.endsWith(".wasm")) contentType = "application/wasm"; // required for WebAssembly streaming compile
    else if (path.endsWith(".wav")) contentType = "audio/wav";
    else if (path.endsWith(".onnx")) contentType = "application/octet-stream";
    else if (path.endsWith("LICENSE")) contentType = "text/plain; charset=utf-8";

    sendHttpResponse(socket, 200, "OK", contentType, body, extraHeaders);
}

void webServer::serveRestInfoPage(QTcpSocket *socket, const QByteArray &headerSection)
{
    // Pull the hostname out of the Host: header so we can offer a best-effort
    // link to the web UI on the HTTPS port.  Strip any port the client sent
    // (this is the REST port) and handle bracketed IPv6 literals.
    QString host;
    const QList<QByteArray> lines = headerSection.split('\n');
    for (const QByteArray &line : lines) {
        if (line.toLower().startsWith("host:")) {
            host = QString::fromUtf8(line.mid(5)).trimmed();
            break;
        }
    }
    if (host.startsWith('[')) {
        // IPv6 literal: keep "[...]" intact, drop a trailing :port
        int close = host.indexOf(']');
        if (close >= 0) host = host.left(close + 1);
    } else {
        int colon = host.indexOf(':');
        if (colon >= 0) host = host.left(colon);
    }
    if (host.isEmpty()) host = "<host>";

    QString hostEsc = host.toHtmlEscaped();
    QString webUrl = QString("https://%1:%2/").arg(hostEsc).arg(webHttpsPort);

    QString html = QStringLiteral(
        "<!DOCTYPE html>\n"
        "<html lang=\"en\"><head><meta charset=\"utf-8\">\n"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
        "<title>wfweb REST API</title>\n"
        "<style>\n"
        "  body { font-family: system-ui, sans-serif; max-width: 40em; margin: 3em auto;\n"
        "         padding: 0 1em; line-height: 1.5; color: #222; background: #fafafa; }\n"
        "  h1 { font-size: 1.4em; } code { background: #eee; padding: 0 .3em; border-radius: 3px; }\n"
        "  a.btn { display: inline-block; margin: 1em 0; padding: .6em 1.1em; background: #2563eb;\n"
        "          color: #fff; text-decoration: none; border-radius: 5px; }\n"
        "  .note { color: #555; font-size: .9em; }\n"
        "</style></head><body>\n"
        "<h1>This is the wfweb REST API endpoint</h1>\n"
        "<p>You've reached the plain-HTTP REST/API port. The web user interface is served over\n"
        "HTTPS on a different port.</p>\n"
        "<p><a class=\"btn\" href=\"%1\">Open the web UI &rarr;</a></p>\n"
        "<p class=\"note\">If that link doesn't work, the inferred port may be wrong &mdash; for\n"
        "example if you remapped ports with Docker. The web UI is the HTTPS port you mapped to the\n"
        "container's web port (default <code>8080</code>), not this REST port.</p>\n"
        "<p class=\"note\">Programmatic clients should call <code>/api/v1/&hellip;</code> on this port.\n"
        "See <a href=\"https://github.com/adecarolis/wfweb/blob/master/REST_API.md\">REST_API.md</a>\n"
        "for the full API.</p>\n"
        "</body></html>\n").arg(webUrl);

    sendHttpResponse(socket, 200, "OK", "text/html; charset=utf-8", html.toUtf8());
}

void webServer::sendHttpResponse(QTcpSocket *socket, int statusCode, const QString &statusText,
                                  const QByteArray &contentType, const QByteArray &body,
                                  const QByteArray &extraHeaders)
{
    QByteArray response;
    response.append(QString("HTTP/1.1 %1 %2\r\n").arg(statusCode).arg(statusText).toUtf8());
    response.append("Content-Type: " + contentType + "\r\n");
    if (contentType.startsWith("application/x-adif"))
        response.append("Content-Disposition: attachment; filename=logbook.adi\r\n");
    response.append(QString("Content-Length: %1\r\n").arg(body.size()).toUtf8());
    response.append("Connection: close\r\n");
    response.append("Access-Control-Allow-Origin: *\r\n");
    response.append("X-Content-Type-Options: nosniff\r\n");
    response.append("Referrer-Policy: no-referrer\r\n");
    // HSTS only behind a certificate the browser trusts: pinned to the
    // self-signed one it would also take away the user's "proceed anyway".
    if (!selfSigned_.load() && connectionIsSecure(socket))
        response.append("Strict-Transport-Security: max-age=15552000\r\n");
    // The resources are embedded in the binary and change every build;
    // there's no CDN in front.  Tell browsers not to cache so a wfweb
    // rebuild never serves stale JS/CSS to a reloaded page.  A caller that
    // supplies its own Cache-Control (serveStaticFile, for the CW model and
    // runtime) replaces this block.
    if (!extraHeaders.contains("Cache-Control:")) {
        response.append("Cache-Control: no-store, no-cache, must-revalidate\r\n");
        response.append("Pragma: no-cache\r\n");
    }
    response.append(extraHeaders);
    response.append("\r\n");
    response.append(body);

    httpRequestDone(socket);
    socket->write(response);
    socket->flush();
    socket->disconnectFromHost();
}

void webServer::sendRestResponse(QTcpSocket *socket, int statusCode, const QJsonObject &json,
                                 const QByteArray &extraHeaders)
{
    QByteArray body;
    if (!json.isEmpty())
        body = QJsonDocument(json).toJson(QJsonDocument::Compact);

    QString statusText;
    switch (statusCode) {
    case 200: statusText = "OK"; break;
    case 201: statusText = "Created"; break;
    case 202: statusText = "Accepted"; break;
    case 400: statusText = "Bad Request"; break;
    case 401: statusText = "Unauthorized"; break;
    case 403: statusText = "Forbidden"; break;
    case 404: statusText = "Not Found"; break;
    case 405: statusText = "Method Not Allowed"; break;
    case 409: statusText = "Conflict"; break;
    case 413: statusText = "Payload Too Large"; break;
    case 429: statusText = "Too Many Requests"; break;
    case 500: statusText = "Internal Server Error"; break;
    case 503: statusText = "Service Unavailable"; break;
    default:  statusText = statusCode >= 500 ? "Error" : statusCode >= 400 ? "Error" : "OK"; break;
    }

    QByteArray response;
    response.append(QString("HTTP/1.1 %1 %2\r\n").arg(statusCode).arg(statusText).toUtf8());
    response.append("Content-Type: application/json\r\n");
    response.append(QString("Content-Length: %1\r\n").arg(body.size()).toUtf8());
    response.append("Connection: close\r\n");
    response.append("Cache-Control: no-store\r\n");
    response.append("X-Content-Type-Options: nosniff\r\n");
    response.append("Referrer-Policy: no-referrer\r\n");
    // Wide-open CORS is safe here because the API never acts on the cookie
    // across sites: a cross-origin caller carries no credentials (no
    // Allow-Credentials), and the cookie is SameSite=Strict besides.
    response.append("Access-Control-Allow-Origin: *\r\n");
    response.append("Access-Control-Allow-Methods: GET, PUT, POST, DELETE, OPTIONS\r\n");
    response.append("Access-Control-Allow-Headers: Content-Type, Authorization\r\n");
    response.append(extraHeaders);
    response.append("\r\n");
    response.append(body);

    httpRequestDone(socket);
    socket->write(response);
    socket->flush();
    socket->disconnectFromHost();
}

void webServer::handleRestRequest(QTcpSocket *socket, const QString &method,
                                   const QString &path, const QUrlQuery &query,
                                   const QByteArray &body)
{
    // The path comes without its trailing slash: onHttpReadyRead takes it
    // off before the Shared Station gate reads the route, so the gate and
    // this router always see the same one.  Do not normalize here again.
    const QString &p = path;

    // Helper: parse JSON body; returns empty object on empty/invalid input
    auto parseBody = [&]() -> QJsonObject {
        if (body.isEmpty()) return QJsonObject();
        QJsonParseError err;
        QJsonDocument doc = QJsonDocument::fromJson(body, &err);
        if (err.error != QJsonParseError::NoError || !doc.isObject()) return QJsonObject();
        return doc.object();
    };

    if (p.startsWith("/api/v1/sstv/images")) {
        handleSstvRequest(socket, method, p, query, body);
        return;
    }

    // --- Station identity: one callsign + grid for the whole server ---
    if (p == "/api/v1/station") {
        // callsign is the configured station call; with --shared, onAir is
        // the call in use right now (a guest holding the seat under their own).
        const auto stationOut = [this]() {
            QJsonObject o{{"callsign", reporterCallsign}, {"grid", reporterGrid}};
            if (sharedMode_) {
                o["onAir"] = onAirCall();
                addOnAirInfo(o);
            }
            return o;
        };
        if (method == "GET") {
            sendRestResponse(socket, 200, stationOut());
        } else if (method == "PUT" || method == "POST") {
            // A field left out keeps what is stored: a grid alone used to
            // clear the callsign.  An empty callsign still clears it.
            const QJsonObject in = parseBody();
            applyStationCallsign(in.contains("callsign") ? in.value("callsign").toString() : reporterCallsign,
                                 in.value("grid").toString(), true);
            sendRestResponse(socket, 200, stationOut());
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }

    // --- CW keyer macros: one set for every browser ---
    if (p == "/api/v1/cw/macros") {
        if (method == "GET") {
            sendRestResponse(socket, 200, QJsonObject{{"macros", cwMacrosJson()}, {"labels", cwMacroLabelsJson()}});
        } else if (method == "PUT" || method == "POST") {
            const QJsonObject in = parseBody();
            if (in.contains("macros"))
                applyCwMacros(in.value("macros").toObject(), in.value("labels"), "REST");
            else
                applyCwMacros(in, QJsonValue(), "REST");
            sendRestResponse(socket, 200, QJsonObject{{"macros", cwMacrosJson()}, {"labels", cwMacroLabelsJson()}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }

    // --- Contest sessions: a contest's callsign, exchange and its own log ---
    if (p == "/api/v1/contest/sessions" || p.startsWith("/api/v1/contest/sessions/") || p == "/api/v1/contest/active") {
        handleContestSessionsRequest(socket, method, p, body);
        return;
    }

    // --- Contest keyer: one configuration for every browser ---
    if (p == "/api/v1/contest/keyer") {
        if (method == "GET") {
            sendRestResponse(socket, 200, QJsonObject{{"keyer", contestKeyerJson()}});
        } else if (method == "PUT" || method == "POST") {
            const QJsonObject in = parseBody();
            applyContestKeyer(in.contains("keyer") ? in.value("keyer").toObject() : in, "REST");
            sendRestResponse(socket, 200, QJsonObject{{"keyer", contestKeyerJson()}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }

    // --- Contest clip library: <name>.wav files shared by every browser ---
    if (p == "/api/v1/contest/clips") {
        if (method == "GET") sendRestResponse(socket, 200, QJsonObject{{"clips", contestClipsIndex()}});
        else sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        return;
    }
    if (p.startsWith("/api/v1/contest/clips/")) {
        QString name = p.mid(QStringLiteral("/api/v1/contest/clips/").size());
        if (!name.endsWith(QLatin1String(".wav")) ) {
            sendRestResponse(socket, 404, QJsonObject{{"error", "Not found"}});
            return;
        }
        name.chop(4);
        if (!contestClipNameValid(name)) {
            sendRestResponse(socket, 404, QJsonObject{{"error", "No such clip"}});
            return;
        }
        if (method == "GET") {
            QFile f(QDir(contestClipsDir_).filePath(name + QLatin1String(".wav")));
            if (!contestClips_.contains(name) || !f.open(QIODevice::ReadOnly)) {
                sendRestResponse(socket, 404, QJsonObject{{"error", "No such clip"}});
                return;
            }
            sendHttpResponse(socket, 200, "OK", "audio/wav", f.readAll());
        } else if (method == "PUT" || method == "POST") {
            // The body is the WAV itself, not JSON.
            QString source = query.queryItemValue("source").toLower();
            if (source != QLatin1String("tts")) source = QStringLiteral("mic");
            QString error;
            if (!putContestClip(name, body, source, query.queryItemValue("voice"), &error)) {
                sendRestResponse(socket, error.startsWith("Cannot") ? 500 : 400, QJsonObject{{"error", error}});
                return;
            }
            sendRestResponse(socket, 200, QJsonObject{{"clips", contestClipsIndex()}});
        } else if (method == "DELETE") {
            if (!removeContestClip(name)) {
                sendRestResponse(socket, 404, QJsonObject{{"error", "No such clip"}});
                return;
            }
            sendRestResponse(socket, 200, QJsonObject{{"clips", contestClipsIndex()}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }

    // --- Station logbook (see logbook.h) ---
    // The log is never returned whole: GET pages newest-first with a cursor
    // so a lifetime log stays cheap for the browser and the Pi alike.
    // Shared Station: who is asking decides what of the log they get (see
    // logSees / logMayChange / logMayExport); `who` is nullptr without
    // --shared and every filter is then empty.
    const AccessPrincipal *who = restPrincipal_;
    const auto forbidden = [&](const QString &why) {
        sendRestResponse(socket, 403, QJsonObject{{"error", why}});
    };
    if (p == "/api/v1/logbook/adif") {
        if (method == "GET") {
            // ?new=1: only records without an export stamp, as plain ADIF
            // without wfweb's own fields (a file for other services).  A
            // client that wants to confirm the export uses /export instead,
            // which also returns the ids.
            if (query.queryItemValue("new") == "1") {
                sendHttpResponse(socket, 200, "OK", "application/x-adif; charset=utf-8",
                                 logbook_.toAdif(true, false, logExportFilter(who, query.queryItemValue("own") == "1")));
                return;
            }
            // Anyone but an admin gets the records they may see, not the file.
            if (who && who->role != Access::Role::Admin) {
                sendHttpResponse(socket, 200, "OK", "application/x-adif; charset=utf-8",
                                 logbook_.toAdif(false, true, logFilter(who)));
                return;
            }
            QFile file(logbook_.path());
            if (!file.open(QIODevice::ReadOnly)) {
                sendHttpResponse(socket, 500, "Internal Server Error", "text/plain",
                                 file.errorString().toUtf8());
                return;
            }
            sendHttpResponse(socket, 200, "OK", "application/x-adif; charset=utf-8", file.readAll());
        } else if (method == "POST") {
            // Import: merge every record of the posted ADIF document.  An
            // imported file normally comes from a log that already handled
            // its own uploads, so its records count as exported unless the
            // caller says ?new=1.  (Admins only with --shared: restCapability.)
            QList<QsoRecord> incoming = Logbook::parseAdif(body);
            if (query.queryItemValue("new") != "1") {
                const QString stamp = Logbook::exportStamp();
                for (QsoRecord &r : incoming)
                    if (r.exported.isEmpty()) r.exported = stamp;
            }
            const int added = logbook_.merge(incoming);
            qInfo() << "Logbook: imported" << added << "of" << incoming.size() << "QSOs over REST";
            if (added) logbookReset();
            if (who && access_) access_->audit("log-import", logWho(who), QString("%1 added of %2").arg(added).arg(incoming.size()));
            int count = 0, unexported = 0;
            logCounts(who, &count, &unexported);
            sendRestResponse(socket, 202, QJsonObject{{"added", added}, {"skipped", incoming.size() - added},
                                                     {"total", count}, {"unexported", unexported}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }
    if (p == "/api/v1/logbook/worked") {
        if (method != "GET") { sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}}); return; }
        if (!who) {
            sendRestResponse(socket, 200, QJsonObject{{"calls", logbook_.workedCalls()}, {"total", logbook_.count()}});
            return;
        }
        // Worked-before is per callsign: the answer is for the call this
        // viewer would transmit as -- their own if the account is set to
        // it (and the seat is in use), else the station's.
        const bool own = who->authenticated && who->onAirOwn && !who->callsign.isEmpty() && seatEnabled_;
        const QString myCall = own ? who->callsign : reporterCallsign;
        const bool club = isClubCall(myCall);
        int considered = 0;
        const QJsonObject calls = logbook_.workedCalls([&](const QsoRecord &r) {
            return logSees(who, r) && (club ? isClubCall(r.stationCall) : r.stationCall == myCall);
        }, &considered);
        sendRestResponse(socket, 200, QJsonObject{{"calls", calls}, {"total", considered}, {"callsign", myCall}});
        return;
    }
    if (p == "/api/v1/logbook/export") {
        // The "download new QSOs" document plus the ids it contains, taken
        // together so the client can confirm exactly what it saved.
        if (method != "GET") {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
            return;
        }
        const Logbook::Filter filter = logExportFilter(who, query.queryItemValue("own") == "1");
        const QStringList ids = logbook_.unexportedIds(filter);
        sendRestResponse(socket, 200, QJsonObject{{"count", ids.size()},
                                                 {"ids", QJsonArray::fromStringList(ids)},
                                                 {"adif", QString::fromUtf8(logbook_.toAdif(true, false, filter))}});
        return;
    }
    if (p == "/api/v1/logbook/exported") {
        // The client that saved a "new" download reports the ids it got.
        // Only records the caller may export are stamped.
        if (method != "POST") {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
            return;
        }
        QStringList ids;
        const QJsonArray arr = parseBody().value("ids").toArray();
        for (const QJsonValue &v : arr) ids.append(v.toString());
        Logbook::Filter filter;
        if (who) filter = [this, who](const QsoRecord &r) { return logMayExport(who, r, false) || logMayExport(who, r, true); };
        const int marked = logbook_.markExported(ids, filter);
        if (marked) {
            qInfo() << "Logbook:" << marked << "QSOs marked as exported";
            logbookReset();
        }
        int count = 0, unexported = 0;
        logCounts(who, &count, &unexported);
        sendRestResponse(socket, 200, QJsonObject{{"marked", marked}, {"unexported", unexported}});
        return;
    }
    if (p == "/api/v1/logbook") {
        if (method == "GET") {
            const Logbook::Page pg = logbook_.page(query.queryItemValue("limit").toInt(),
                                                   query.queryItemValue("before"),
                                                   query.queryItemValue("call"), logFilter(who));
            QJsonArray entries;
            for (const QsoRecord &r : pg.entries) entries.append(qsoJson(r));
            int count = 0, unexported = 0;
            logCounts(who, &count, &unexported);
            QJsonObject out{{"entries", entries}, {"total", count}, {"unexported", unexported}};
            if (!pg.next.isEmpty()) out["next"] = pg.next;
            sendRestResponse(socket, 200, out);
        } else if (method == "POST") {
            QsoRecord r = QsoRecord::fromJson(parseBody());
            if (!r.isValid()) {
                sendRestResponse(socket, 400, QJsonObject{{"error", "A valid call is required"}});
            } else if (!logbookAdd(r, who)) {
                sendRestResponse(socket, 500, QJsonObject{{"error", "Logbook is not writable"}});
            } else {
                sendRestResponse(socket, 202, qsoJson(r));
            }
        } else if (method == "DELETE") {
            // Admins only with --shared (restCapability).
            if (logbookClear("REST")) {
                if (who && access_) access_->audit("log-clear", logWho(who));
                sendRestResponse(socket, 202, QJsonObject{{"status", "cleared"}});
            }
            else sendRestResponse(socket, 500, QJsonObject{{"error", "Logbook is not writable"}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }
    if (p.startsWith("/api/v1/logbook/")) {
        const QString id = p.mid(QStringLiteral("/api/v1/logbook/").size());
        const QsoRecord *stored = logbook_.find(id);
        // A record the caller may not see does not exist for them.
        if (!stored || !logSees(who, *stored)) {
            sendRestResponse(socket, 404, QJsonObject{{"error", "QSO not found"}});
        } else if (method == "GET") {
            sendRestResponse(socket, 200, qsoJson(*stored));
        } else if ((method == "PUT" || method == "DELETE") && !logMayChange(who, *stored)) {
            forbidden(stored->userId.isEmpty() ? QStringLiteral("only an admin changes a QSO nobody is recorded as having logged")
                                               : QStringLiteral("only the operator who logged this QSO, or an admin, changes it"));
        } else if (method == "PUT") {
            const QsoRecord r = QsoRecord::fromJson(parseBody(), id);
            if (!r.isValid()) {
                sendRestResponse(socket, 400, QJsonObject{{"error", "A valid call is required"}});
            } else if (!logbookUpdate(id, r, who)) {
                sendRestResponse(socket, 500, QJsonObject{{"error", "Logbook is not writable"}});
            } else {
                sendRestResponse(socket, 200, qsoJson(*logbook_.find(id)));
            }
        } else if (method == "DELETE") {
            logbookRemove(id, who);
            sendRestResponse(socket, 202, QJsonObject{{"status", "deleted"}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }

    // --- GET /api/v1/radio ---
    if (p == "/api/v1/radio") {
        if (method != "GET") {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e); return;
        }
        QJsonObject resp;
        resp["info"] = restInfoJson();
        if (queue && rigCaps) {
            QJsonObject status = buildStatusJson();
            status.remove("type");
            resp["status"] = status;
        }
        sendRestResponse(socket, 200, resp);
        return;
    }

    // --- GET /api/v1/radio/info ---
    if (p == "/api/v1/radio/info") {
        if (method != "GET") {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e); return;
        }
        sendRestResponse(socket, 200, restInfoJson());
        return;
    }

    // --- GET /api/v1/radio/status ---
    if (p == "/api/v1/radio/status") {
        if (method != "GET") {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e); return;
        }
        if (!queue || !rigCaps) {
            QJsonObject e; e["error"] = "Rig not connected";
            sendRestResponse(socket, 503, e); return;
        }
        QJsonObject status = buildStatusJson();
        status.remove("type");
        sendRestResponse(socket, 200, status);
        return;
    }

    // --- GET/PUT /api/v1/radio/frequency ---
    if (p == "/api/v1/radio/frequency") {
        if (method == "GET") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, false);
            cacheItem freqCache = queue->getCache(t.freqFunc, t.receiver);
            QJsonObject resp;
            resp["hz"] = QJsonValue(QJsonValue::Null);
            resp["mhz"] = QJsonValue(QJsonValue::Null);
            if (freqCache.value.isValid()) {
                freqt f = freqCache.value.value<freqt>();
                if (f.Hz) {
                    resp["hz"] = (qint64)f.Hz;
                    resp["mhz"] = f.MHzDouble;
                }
            }
            sendRestResponse(socket, 200, resp);
        } else if (method == "PUT") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (!obj.contains("hz")) {
                QJsonObject e; e["error"] = "Missing field: hz";
                sendRestResponse(socket, 400, e); return;
            }
            quint64 hz = jsonHz(obj["hz"]);
            if (hz == 0) {
                QJsonObject e; e["error"] = "Invalid frequency";
                sendRestResponse(socket, 400, e); return;
            }
            freqt f;
            f.Hz = hz;
            f.MHzDouble = hz / 1.0E6;
            f.VFO = activeVFO;
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
            queue->addUnique(priorityImmediate, queueItem(t.freqFunc, QVariant::fromValue<freqt>(f), false, t.receiver));
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- GET/PUT /api/v1/radio/mode ---
    if (p == "/api/v1/radio/mode") {
        if (method == "GET") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, false);
            cacheItem modeCache = operatingModeCache(t);
            QJsonObject resp;
            resp["mode"] = QJsonValue(QJsonValue::Null);
            resp["filter"] = QJsonValue(QJsonValue::Null);
            if (modeCache.value.isValid()) {
                modeInfo m = modeCache.value.value<modeInfo>();
                resp["mode"] = modeJson(m);
                resp["filter"] = filterJson(m);
            }
            sendRestResponse(socket, 200, resp);
        } else if (method == "PUT") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (!obj.contains("mode")) {
                QJsonObject e; e["error"] = "Missing field: mode";
                sendRestResponse(socket, 400, e); return;
            }
            modeInfo m = stringToMode(obj["mode"].toString());
            if (m.mk == modeUnknown) {
                QJsonObject e; e["error"] = "Unknown mode";
                sendRestResponse(socket, 400, e); return;
            }
            if (obj.contains("filter")) {
                int filt = obj["filter"].toInt();
                if (filt >= 1 && filt <= 3) m.filter = filt;
            }
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
            queue->addUnique(priorityImmediate, queueItem(t.modeFunc, QVariant::fromValue<modeInfo>(m), false, t.receiver));
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- GET/PUT /api/v1/radio/vfo ---
    if (p == "/api/v1/radio/vfo") {
        if (method == "GET") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject resp;
            vfoCommandType tA = queue->getVfoCommand(vfoA, 0, false);
            cacheItem freqA = queue->getCache(tA.freqFunc, 0);
            if (freqA.value.isValid()) resp["vfoA"] = freqJson(freqA.value.value<freqt>());
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            vfoCommandType tB = queue->getVfoCommand(vfoB, cmd29 ? 1 : 0, false);
            cacheItem freqB = queue->getCache(tB.freqFunc, cmd29 ? 1 : 0);
            if (freqB.value.isValid()) resp["vfoB"] = freqJson(freqB.value.value<freqt>());
            sendRestResponse(socket, 200, resp);
        } else if (method == "PUT") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (obj.contains("action")) {
                QString action = obj["action"].toString();
                if (action == "swap") {
                    funcs swapFunc = funcNone;
                    if (rigCaps) {
                        if (rigCaps->commands.contains(funcVFOSwapAB))
                            swapFunc = funcVFOSwapAB;
                        else if (rigCaps->commands.contains(funcVFOSwapMS))
                            swapFunc = funcVFOSwapMS;
                    }
                    if (swapFunc != funcNone)
                        queue->add(priorityImmediate, swapFunc, false, 0);
                    requestVfoUpdate();
                    QJsonObject resp; resp["status"] = "accepted";
                    sendRestResponse(socket, 202, resp);
                } else if (action == "equalize") {
                    funcs eqFunc = funcNone;
                    if (rigCaps) {
                        if (rigCaps->commands.contains(funcVFOEqualAB))
                            eqFunc = funcVFOEqualAB;
                        else if (rigCaps->commands.contains(funcVFOEqualMS))
                            eqFunc = funcVFOEqualMS;
                    }
                    if (eqFunc != funcNone)
                        queue->add(priorityImmediate, eqFunc, false, 0);
                    requestVfoUpdate();
                    QJsonObject resp; resp["status"] = "accepted";
                    sendRestResponse(socket, 202, resp);
                } else {
                    QJsonObject e; e["error"] = "Unknown action (use swap or equalize)";
                    sendRestResponse(socket, 400, e);
                }
            } else if (obj.contains("active")) {
                QString vfoName = obj["active"].toString();
                bool wantB = (vfoName == "B");
                vfo_t v;
                if (rigCaps && rigCaps->hasCommand29)
                    v = wantB ? vfoSub : vfoMain;
                else
                    v = wantB ? vfoB : vfoA;
                activeVfoLocal = v;
                activeReceiver = wantB ? 1 : 0;
                queue->addUnique(priorityImmediate, queueItem(funcSelectVFO, QVariant::fromValue<vfo_t>(v), false));
                requestVfoUpdate();
                QJsonObject resp; resp["status"] = "accepted";
                sendRestResponse(socket, 202, resp);
            } else {
                QJsonObject e; e["error"] = "Missing field: active or action";
                sendRestResponse(socket, 400, e);
            }
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- GET/PUT /api/v1/radio/ptt ---
    if (p == "/api/v1/radio/ptt") {
        if (method == "GET") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            cacheItem txStatus = queue->getCache(funcTransceiverStatus, 0);
            QJsonObject resp;
            if (txStatus.value.isValid()) resp["transmitting"] = txStatus.value.toBool();
            sendRestResponse(socket, 200, resp);
        } else if (method == "PUT") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (!obj.contains("transmitting")) {
                QJsonObject e; e["error"] = "Missing field: transmitting";
                sendRestResponse(socket, 400, e); return;
            }
            // Through the setPTT branch, as rigctld does: queued straight to
            // the rig, a REST key had no audit line, no time-out, and TX
            // inhibit did not release it; RADE got no EOO on its unkey.
            handleCommand(nullptr, QJsonObject{{"cmd", "setPTT"}, {"value", obj["transmitting"].toBool()}});
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- GET /api/v1/radio/meters ---
    if (p == "/api/v1/radio/meters") {
        if (method != "GET") {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e); return;
        }
        if (!queue || !rigCaps) {
            QJsonObject e; e["error"] = "Rig not connected";
            sendRestResponse(socket, 503, e); return;
        }
        QJsonObject resp;
        cacheItem smeter = queue->getCache(funcSMeter, 0);
        if (smeter.value.isValid()) resp["sMeter"] = smeter.value.toDouble();
        cacheItem power = queue->getCache(funcPowerMeter, 0);
        if (power.value.isValid()) resp["powerMeter"] = power.value.toDouble();
        cacheItem swr = queue->getCache(funcSWRMeter, 0);
        if (swr.value.isValid()) resp["swrMeter"] = swr.value.toDouble();
        cacheItem alc = queue->getCache(funcALCMeter, 0);
        if (alc.value.isValid()) resp["alcMeter"] = alc.value.toDouble();
        addTxMeterReadings(resp);
        sendRestResponse(socket, 200, resp);
        return;
    }

    // --- GET/PUT /api/v1/radio/gains ---
    if (p == "/api/v1/radio/gains") {
        if (method == "GET") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject resp;
            cacheItem afGain = queue->getCache(funcAfGain, 0);
            if (afGain.value.isValid()) resp["afGain"] = afGain.value.toInt();
            cacheItem rfGain = queue->getCache(funcRfGain, 0);
            if (rfGain.value.isValid()) resp["rfGain"] = rfGain.value.toInt();
            cacheItem rfPower = queue->getCache(funcRFPower, 0);
            if (rfPower.value.isValid()) resp["rfPower"] = rfPower.value.toInt();
            cacheItem squelch = queue->getCache(funcSquelch, 0);
            if (squelch.value.isValid()) resp["squelch"] = squelch.value.toInt();
            cacheItem micGain = queue->getCache(micLevelFunc(), 0);
            if (micGain.value.isValid()) resp["micGain"] = micGain.value.toInt();
            sendRestResponse(socket, 200, resp);
        } else if (method == "PUT") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (obj.isEmpty()) {
                QJsonObject e; e["error"] = "Empty or invalid JSON body";
                sendRestResponse(socket, 400, e); return;
            }
            if (obj.contains("afGain")) {
                ushort val = static_cast<ushort>(qBound(0, obj["afGain"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(funcAfGain, QVariant::fromValue<ushort>(val), false, 0));
            }
            if (obj.contains("rfGain")) {
                ushort val = static_cast<ushort>(qBound(0, obj["rfGain"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(funcRfGain, QVariant::fromValue<ushort>(val), false, 0));
            }
            if (obj.contains("rfPower")) {
                ushort val = static_cast<ushort>(qBound(0, obj["rfPower"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(funcRFPower, QVariant::fromValue<ushort>(val), false, 0));
            }
            if (obj.contains("squelch")) {
                ushort val = static_cast<ushort>(qBound(0, obj["squelch"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(funcSquelch, QVariant::fromValue<ushort>(val), false, 0));
            }
            if (obj.contains("micGain")) {
                ushort val = static_cast<ushort>(qBound(0, obj["micGain"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(micLevelFunc(), QVariant::fromValue<ushort>(val), false, 0));
            }
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- GET/PUT /api/v1/radio/rx ---
    if (p == "/api/v1/radio/rx") {
        if (method == "GET") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject resp;
            cacheItem preamp = queue->getCache(funcPreamp, 0);
            if (preamp.value.isValid()) resp["preamp"] = preamp.value.toInt();
            cacheItem att = queue->getCache(funcAttenuator, 0);
            if (att.value.isValid()) resp["attenuator"] = att.value.toInt();
            cacheItem nb = queue->getCache(funcNoiseBlanker, 0);
            if (nb.value.isValid()) resp["nb"] = nb.value.toBool();
            cacheItem nr = queue->getCache(funcNoiseReduction, 0);
            if (nr.value.isValid()) resp["nr"] = nr.value.toBool();
            cacheItem agc = queue->getCache(funcAGC, 0);
            if (agc.value.isValid()) resp["agc"] = agc.value.toInt();
            cacheItem anf = queue->getCache(funcAutoNotch, 0);
            if (anf.value.isValid()) resp["autoNotch"] = anf.value.toBool();
            cacheItem fw = queue->getCache(funcFilterWidth, 0);
            if (fw.value.isValid()) resp["filterWidth"] = fw.value.toInt();
            sendRestResponse(socket, 200, resp);
        } else if (method == "PUT") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (obj.isEmpty()) {
                QJsonObject e; e["error"] = "Empty or invalid JSON body";
                sendRestResponse(socket, 400, e); return;
            }
            if (obj.contains("preamp")) {
                uchar val = static_cast<uchar>(qBound(0, obj["preamp"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(funcPreamp, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("attenuator")) {
                uchar val = static_cast<uchar>(qBound(0, obj["attenuator"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(funcAttenuator, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("nb")) {
                uchar val = obj["nb"].toBool() ? 1 : 0;
                queue->addUnique(priorityImmediate, queueItem(funcNoiseBlanker, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("nr")) {
                uchar val = obj["nr"].toBool() ? 1 : 0;
                queue->addUnique(priorityImmediate, queueItem(funcNoiseReduction, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("agc")) {
                uchar val = static_cast<uchar>(qBound(0, obj["agc"].toInt(), 255));
                queue->addUnique(priorityImmediate, queueItem(funcAGC, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("autoNotch")) {
                uchar val = obj["autoNotch"].toBool() ? 1 : 0;
                queue->addUnique(priorityImmediate, queueItem(funcAutoNotch, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("filterWidth")) {
                ushort val = static_cast<ushort>(qBound(0, obj["filterWidth"].toInt(), 10000));
                queue->addUnique(priorityImmediate, queueItem(funcFilterWidth, QVariant::fromValue<ushort>(val), false, 0));
            }
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- GET/PUT /api/v1/radio/tx ---
    if (p == "/api/v1/radio/tx") {
        if (method == "GET") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject resp;
            cacheItem split = queue->getCache(funcSplitStatus, 0);
            if (split.value.isValid()) resp["split"] = split.value.toBool();
            cacheItem tuner = queue->getCache(funcTunerStatus, 0);
            if (tuner.value.isValid()) resp["tuner"] = tuner.value.toInt();
            cacheItem comp = queue->getCache(funcCompressor, 0);
            if (comp.value.isValid()) resp["compressor"] = comp.value.toBool();
            cacheItem mon = queue->getCache(funcMonitor, 0);
            if (mon.value.isValid()) resp["monitor"] = mon.value.toBool();
            cacheItem duplex = queue->getCache(funcDuplexMode, 0);
            if (duplex.value.isValid())
                resp["duplex"] = duplexModeName(duplex.value.value<duplexMode_t>());
            if (rigCaps->commands.contains(funcReadFreqOffset)) {
                cacheItem dupOffset = queue->getCache(funcReadFreqOffset, 0);
                if (dupOffset.value.isValid())
                    resp["duplexOffset"] = (double)dupOffset.value.value<freqt>().Hz;
            }
            addToneStatus(resp);
            sendRestResponse(socket, 200, resp);
        } else if (method == "PUT") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (obj.isEmpty()) {
                QJsonObject e; e["error"] = "Empty or invalid JSON body";
                sendRestResponse(socket, 400, e); return;
            }
            if (obj.contains("split")) {
                uchar val = obj["split"].toBool() ? 1 : 0;
                queue->addUnique(priorityImmediate, queueItem(funcSplitStatus, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("tuner")) {
                uchar val = static_cast<uchar>(qBound(0, obj["tuner"].toInt(), 2));
                queue->addUnique(priorityImmediate, queueItem(funcTunerStatus, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("compressor")) {
                uchar val = obj["compressor"].toBool() ? 1 : 0;
                queue->add(priorityImmediate, queueItem(funcCompressor, QVariant::fromValue<uchar>(val), false, 0));
            }
            if (obj.contains("duplex")) {
                duplexMode_t dm = duplexModeFromName(obj["duplex"].toString());
                queue->addUnique(priorityImmediate, queueItem(funcSplitStatus, QVariant::fromValue<duplexMode_t>(dm), false, 0));
                queue->receiveValue(funcDuplexMode, QVariant::fromValue<duplexMode_t>(dm), 0);
            }
            if (obj.contains("duplexOffset")) {
                freqt off;
                off.Hz = static_cast<quint64>(qBound(0.0, obj["duplexOffset"].toDouble(), 99999900.0)) / 100 * 100;
                off.MHzDouble = off.Hz / 1000000.0;
                queue->addUnique(priorityImmediate, queueItem(funcSendFreqOffset, QVariant::fromValue<freqt>(off), false, 0));
                queue->receiveValue(funcReadFreqOffset, QVariant::fromValue<freqt>(off), 0);
            }
            if (obj.contains("toneMode") && toneCommandsAvailable()) {
                applyToneMode(toneModeFromName(obj["toneMode"].toString()));
            }
            for (const auto &pair : { std::make_pair(QStringLiteral("toneFreq"), funcToneFreq),
                                      std::make_pair(QStringLiteral("tsqlFreq"), funcTSQLFreq) }) {
                if (!obj.contains(pair.first) || !rigCaps->commands.contains(pair.second)) continue;
                toneInfo t;
                if (!findToneByReg(rigCaps->ctcss, static_cast<ushort>(obj[pair.first].toInt()), &t)) continue;
                queue->addUnique(priorityImmediate, queueItem(pair.second, QVariant::fromValue<toneInfo>(t), false, 0));
                queue->receiveValue(pair.second, QVariant::fromValue<toneInfo>(t), 0);
            }
            if (obj.contains("dtcsCode") && rigCaps->commands.contains(funcDTCSCode)) {
                toneInfo t;
                if (findToneByReg(rigCaps->dtcs, static_cast<ushort>(obj["dtcsCode"].toInt()), &t)) {
                    int pol = obj["dtcsPolarity"].toInt();
                    t.tinv = (pol & 2) != 0;
                    t.rinv = (pol & 1) != 0;
                    queue->addUnique(priorityImmediate, queueItem(funcDTCSCode, QVariant::fromValue<toneInfo>(t), false, 0));
                    queue->receiveValue(funcDTCSCode, QVariant::fromValue<toneInfo>(t), 0);
                }
            }
            if (obj.contains("monitor")) {
                uchar val = obj["monitor"].toBool() ? 1 : 0;
                queue->add(priorityImmediate, queueItem(funcMonitor, QVariant::fromValue<uchar>(val), false, 0));
            }
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- POST/DELETE /api/v1/radio/cw ---
    if (p == "/api/v1/radio/cw") {
        if (method == "POST") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            QJsonObject obj = parseBody();
            if (!obj.contains("text")) {
                QJsonObject e; e["error"] = "Missing field: text";
                sendRestResponse(socket, 400, e); return;
            }
            QString text = obj["text"].toString();
            if (text.isEmpty()) {
                QJsonObject e; e["error"] = "Empty CW text";
                sendRestResponse(socket, 400, e); return;
            }
            if (obj.contains("wpm")) {
                ushort wpm = static_cast<ushort>(qBound(6, obj["wpm"].toInt(), 48));
                queue->add(priorityImmediate, queueItem(funcKeySpeed, QVariant::fromValue<ushort>(wpm), false, 0));
            }
            queue->add(priorityImmediate, queueItem(funcSendCW, QVariant::fromValue<QString>(text)));
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else if (method == "DELETE") {
            if (!queue || !rigCaps) {
                QJsonObject e; e["error"] = "Rig not connected";
                sendRestResponse(socket, 503, e); return;
            }
            queue->add(priorityImmediate, queueItem(funcSendCW, QVariant::fromValue<QString>(QString())));
            QJsonObject resp; resp["status"] = "accepted";
            sendRestResponse(socket, 202, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- GET /api/v1/radio/memories ---
    if (p == "/api/v1/radio/memories") {
        if (method == "GET") {
            QJsonArray arr;
            if (!memoryContentsSupported()) {
                // wfweb's own channels (issue #114) — no rig scan behind this
                // one, so it answers straight away and is always complete.
                for (const localMemory &m : memStore.all()) arr.append(localMemoryToJson(m));
            } else {
                for (auto it = memories.constBegin(); it != memories.constEnd(); ++it) {
                    if (!it.value().del) {
                        arr.append(memoryToJson(it.value()));
                    }
                }
            }
            QJsonObject resp;
            resp["memories"] = arr;
            resp["count"] = arr.size();
            resp["local"] = !memoryContentsSupported();
            sendRestResponse(socket, 200, resp);
        } else {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e);
        }
        return;
    }

    // --- POST /api/v1/radio/memories/{channel}/recall ---
    if (p.startsWith("/api/v1/radio/memories/") && p.endsWith("/recall")) {
        if (method != "POST") {
            QJsonObject e; e["error"] = "Method not allowed";
            sendRestResponse(socket, 405, e); return;
        }
        if (!queue || !rigCaps) {
            QJsonObject e; e["error"] = "Rig not connected";
            sendRestResponse(socket, 503, e); return;
        }
        // Extract channel number from path; optional group in the JSON body.
        // Pre-existing off-by-one: "/api/v1/radio/memories/" is 23 characters,
        // so mid(22) kept the separator and every channel parsed as 0.
        QString mid = p.mid(23); // after "/api/v1/radio/memories/"
        mid.chop(7); // remove "/recall"
        int ch = mid.toInt();
        if (ch <= 0) {
            QJsonObject e; e["error"] = "Invalid channel number";
            sendRestResponse(socket, 400, e); return;
        }
        int group = parseBody().value("group").toInt(0);
        QString err;
        if (!memoryContentsSupported()) {
            if (!recallLocalMemory(ch, &err)) {
                QJsonObject e; e["error"] = err;
                sendRestResponse(socket, 400, e); return;
            }
            QJsonObject ok; ok["channel"] = ch; ok["local"] = true;
            sendRestResponse(socket, 200, ok); return;
        }
        if (!recallMemoryOnRig(ch, group, &err)) {
            QJsonObject e; e["error"] = err;
            sendRestResponse(socket, 400, e); return;
        }
        QJsonObject resp; resp["status"] = "accepted";
        sendRestResponse(socket, 202, resp);
        return;
    }

    // 404 for unknown paths
    QJsonObject e; e["error"] = "Unknown API endpoint";
    sendRestResponse(socket, 404, e);
}

// --- WebSocket ---

void webServer::onWsNewConnection()
{
    QWebSocket *pSocket = wsServer->nextPendingConnection();
    if (!pSocket) return;
#if QT_VERSION >= QT_VERSION_CHECK(5, 15, 0)
    // Qt's own limit is 2 GB per frame and per message, all of it buffered
    // before the handler sees a byte.
    pSocket->setMaxAllowedIncomingFrameSize(kWsMaxIncomingBytes);
    pSocket->setMaxAllowedIncomingMessageSize(kWsMaxIncomingBytes);
#endif
    // The socket this QWebSocket was upgraded from (see wsPendingBytes);
    // kept in wsRawSocket_ only for a client that is let in, below.
    // Hand-overs whose handshake never completed are dropped here too.
    const QPointer<QTcpSocket> rawSocket = wsHandover_.take(peerKey(pSocket->peerAddress(), pSocket->peerPort()));
    const bool haveXff = wsHandoverXff_.contains(peerKey(pSocket->peerAddress(), pSocket->peerPort()));
    const QByteArray handoverXff = wsHandoverXff_.take(peerKey(pSocket->peerAddress(), pSocket->peerPort()));
    for (auto it = wsHandover_.begin(); it != wsHandover_.end();) {
        if (it.value().isNull()) { wsHandoverXff_.remove(it.key()); it = wsHandover_.erase(it); }
        else ++it;
    }

    // Shared Station: the browser's session cookie rides on the upgrade
    // request.  Without a live session the socket gets one message saying
    // so (the page shows its login sheet on it) and is closed with 4401
    // before any state goes out.
    AccessPrincipal who;
    const QHostAddress wsPeer = clientAddress(pSocket->peerAddress(), pSocket->peerPort(), pSocket->localPort());
    QString ip = peerIp(wsPeer);
    notePublicPeer(wsPeer);
    if (sharedMode_ && access_) {
        const QNetworkRequest req = pSocket->request();
        if (trustedProxy(wsPeer))
            ip = peerIp(AccessControl::forwardedClient(wsPeer,
                                                       haveXff ? handoverXff : req.rawHeader("X-Forwarded-For"),
                                                       trustedProxies_));
        who = access_->resolveSession(AccessControl::cookieValue(req.rawHeader("Cookie"), "wfweb_session"));
        if (!who.authenticated) {
            if (sharedAnonymous_ == Access::Role::None) {
                connect(pSocket, &QWebSocket::disconnected, pSocket, &QObject::deleteLater);
                pSocket->sendTextMessage(QString::fromUtf8(QJsonDocument(QJsonObject{
                    {"type", "authRequired"}, {"setupRequired", access_->setupRequired()},
                    {"recovery", access_->recoveryMode()}}).toJson(QJsonDocument::Compact)));
                pSocket->close(static_cast<QWebSocketProtocol::CloseCode>(4401), "authentication required");
                qInfo() << "Web client refused (no session):" << ip;
                return;
            }
            // A visitor: what the policy gives visitors, under no name.
            who.role = sharedAnonymous_;
            who.via = QStringLiteral("anonymous");
        }
        // The room has a size; admins always get in.
        if (who.role != Access::Role::Admin && wsClients.size() >= maxClients_) {
            connect(pSocket, &QWebSocket::disconnected, pSocket, &QObject::deleteLater);
            pSocket->sendTextMessage(QString::fromUtf8(QJsonDocument(QJsonObject{
                {"type", "stationFull"}, {"max", maxClients_}}).toJson(QJsonDocument::Compact)));
            pSocket->close(static_cast<QWebSocketProtocol::CloseCode>(4503), "station full");
            qInfo() << "Web client refused (station full):" << ip;
            return;
        }
        WsClient info;
        info.who = who;
        info.id = AccessControl::randomId(4);
        info.ip = ip;
        info.sinceMs = QDateTime::currentMSecsSinceEpoch();
        wsInfo.insert(pSocket, info);
        access_->audit("connect", AccessControl::who(who.authenticated ? who.name : QStringLiteral("anonymous"), ip),
                       Access::roleName(who.role));
        access_->noteSeen(who.userId, true);
    }

    connect(pSocket, &QWebSocket::textMessageReceived, this, &webServer::onWsTextMessage);
    connect(pSocket, &QWebSocket::binaryMessageReceived, this, &webServer::onWsBinaryMessage);
    connect(pSocket, &QWebSocket::disconnected, this, &webServer::onWsDisconnected);

    wsRawSocket_.insert(pSocket, rawSocket);
    wsClients.append(pSocket);
    browserCount_ = wsClients.size();
    if (who.authenticated)
        qInfo().noquote() << "Web client connected:" << ip << QString("(%1, %2)").arg(who.name, Access::roleName(who.role));
    else if (sharedMode_)
        qInfo().noquote() << "Web client connected:" << ip << QString("(visitor, %1)").arg(Access::roleName(who.role));
    else
        qInfo() << "Web client connected:" << ip;

    // A holder coming back within the grace period gets the seat again.
    seatOnConnect(pSocket);

    // Who the page is comes first: it decides what the page shows.
    sendJsonTo(pSocket, accessJson(who));
    if (sharedMode_) sendJsonTo(pSocket, seatJson(pSocket));
    // Send current state to new client
    sendCurrentState(pSocket);
}

void webServer::onWsTextMessage(QString message)
{
    QWebSocket *pClient = qobject_cast<QWebSocket *>(sender());
    if (!pClient) return;

    QJsonParseError parseError;
    QJsonDocument doc = QJsonDocument::fromJson(message.toUtf8(), &parseError);
    if (parseError.error != QJsonParseError::NoError) {
        qWarning() << "Web: Invalid JSON from client:" << parseError.errorString();
        return;
    }

    QJsonObject cmd = doc.object();
    handleCommand(pClient, cmd);
}

void webServer::onWsDisconnected()
{
    QWebSocket *pClient = qobject_cast<QWebSocket *>(sender());
    if (pClient) {
        qInfo() << "Web client disconnected:" << pClient->peerAddress().toString();
        // A browser that keyed the rig and vanished (phone lost the network,
        // tab killed) must not leave it transmitting until the rig's own
        // time-out timer, if any, fires.
        const bool wasKeyer = pClient == pttClient;
        const bool wasMic = pClient == micActiveClient;
        if (wasKeyer) {
            pttClient = nullptr;
            if (queue) {
                queue->add(priorityImmediate, queueItem(funcTransceiverStatus, QVariant::fromValue<bool>(false), false, uchar(0)));
                queue->del(funcALCMeter, 0);
                releaseCompressorHold();
            }
            if (dvModem) QMetaObject::invokeMethod(dvModem, "abortOver", Qt::QueuedConnection);
            modemTxReset();     // what the pacer holds is not for an unkeyed rig
            dvOverEnded();
            pttAccounting(false, pClient);
            qInfo() << "Web: PTT released (keying client disconnected)";
        }
        if (wasMic) {
            micStatsLog("client disconnected");
            micDeviceLabel.clear();
            usbTxReset();
            modemTxReset();
            modemTxPacer.forgetCushion();
            if (dvModem) QMetaObject::invokeMethod(dvModem, "forgetMicLevel", Qt::QueuedConnection);
            // Restore DATA MOD OFF if this client had mic active
            if (dataOffModSaved && queue) {
                queue->addUnique(priorityImmediate, queueItem(funcDATAOffMod, QVariant::fromValue<rigInput>(savedDataOffMod), false, 0));
                dataOffModSaved = false;
                qInfo() << "Web: Restored DATA MOD OFF setting (client disconnected)";
            }
            micActiveClient = nullptr;
        }
        // Stop FreeDV/RADE TX drain to prevent ALSA underruns -- when the
        // browser that left is the one whose voice it was.  This block, and
        // one that stopped the packet drain, used to run for ANY socket that
        // closed: with a room of listeners, one of them shutting a tab put a
        // hole in the operator's RADE over, and in the middle of a packet
        // burst it stopped the drain that unkeys, leaving the rig keyed on a
        // dead carrier with packetTxBusy set (2026-11-21).  A packet burst
        // is the server's own and ends by itself, whoever leaves.
        if (freedvTxActive && (wasKeyer || wasMic)) {
            modemTxReset();
            freedvTxActive = false;
            txAudioActive = false;
            if (usbAudioOutput) {
                usbAudioOutput->stop();
                usbAudioOutputDevice = nullptr;
            }
        }
        audioClients.remove(pClient);
        AccessPrincipal gone;
        if (wsInfo.contains(pClient)) {
            const WsClient info = wsInfo.take(pClient);
            gone = info.who;
            if (access_) access_->audit("disconnect", AccessControl::who(
                info.who.authenticated ? info.who.name : QStringLiteral("anonymous"), info.ip));
            if (access_) access_->noteSeen(info.who.userId, true);
        }
        wsClients.removeAll(pClient);
        wsRawSocket_.remove(pClient);
        browserCount_ = wsClients.size();
        // After the removal: the seat must not be offered to a socket on
        // its way out.
        seatOnDisconnect(pClient, gone);
        pClient->deleteLater();
    }
}

void webServer::onWsBinaryMessage(QByteArray message)
{
    if (message.size() < 6) return;

    quint8 msgType = static_cast<quint8>(message[0]);

    if (msgType != 0x03) return; // Only handle TX audio (0x03)

    // Shared Station: TX audio is an operator's.  One 'denied' per stream,
    // not one per 20 ms frame.
    if (sharedMode_) {
        QWebSocket *pClient = qobject_cast<QWebSocket *>(sender());
        auto it = pClient ? wsInfo.find(pClient) : wsInfo.end();
        const Access::Role role = it != wsInfo.end() ? it->who.role : Access::Role::None;
        if (!Access::roleAllows(role, Access::Cap::Tx) || txInhibit_) {
            if (it != wsInfo.end() && !it->warnedTxAudio) {
                it->warnedTxAudio = true;
                deny(pClient, "txAudio", Access::Cap::Tx,
                     txInhibit_ ? QStringLiteral("transmitting is inhibited by the admin") : QString());
            }
            return;
        }
        if (seatEnabled_ && pClient != seat_.holder) {
            if (it != wsInfo.end() && !it->warnedTxAudio) {
                it->warnedTxAudio = true;
                denySeat(pClient, "txAudio");
            }
            return;
        }
    }

    if (!txAudioConfigured) return;

    // Extract PCM data after 6-byte header: [0x03][0x00][seq_u16LE][reserved_u16LE][PCM...]
    QByteArray pcmData = message.mid(6);
    if (pcmData.isEmpty()) return;

    // A packet burst owns the TX audio path (ALSA on USB, the TX converter
    // on LAN).  The browser keeps streaming mic frames regardless — mic
    // stays enabled across PTT cycles — and writing them here would
    // interleave mic samples with the modem audio in the same sink and
    // garble the packet on the air.  Drop mic audio until the burst
    // completes; the unkey path re-arms the mic pre-buffer.
    if (packetTxBusy || packetUsbTxActive) return;

    // Single-writer rule for browser TX audio: modem-generated frames
    // (FT8/JS8 pacers, TUNE) tag header byte 1 with 0x01; mic/voice frames
    // are untagged.  While a tagged stream is flowing, drop untagged frames
    // — this stops a mic left streaming (in this client or another tab or
    // device) from interleaving with the modem audio and garbling the
    // transmission.  300 ms covers pacer jitter without noticeably delaying
    // mic resumption after the modem stream ends.
    const bool modemTagged = (static_cast<quint8>(message[1]) & 0x01) != 0;
    if (!modemTagged) micStatsAccumulate(pcmData);
    const qint64 nowMs = QDateTime::currentMSecsSinceEpoch();
    if (modemTagged)
        lastModemAudioMs = nowMs;
    else if (nowMs - lastModemAudioMs < 300)
        return;

    // Modem audio must never enter the digital voice codec — if a DV mode
    // was left enabled (it survives mode changes between voice modes), route
    // tagged frames straight to the rig like normal digi TX.
    if (freedvEnabled && !modemTagged) {
        audioPacket pkt;
        pkt.data = pcmData;
        pkt.time = QTime::currentTime();
        pkt.sent = 0;
        pkt.volume = 1.0;
        emit sendToDvTx(pkt);
        return;
    }

    if (usbAudioOutput && txAudioConfigured) {
        // USB path.  preTxBuffer holds raw mono until the device starts;
        // from then on frames queue in usbTxPending and usbTxPump writes
        // them a period at a time.  Expansion to stereo (if needed)
        // happens inside txWritePcmFrame so the same writer serves the
        // mic, FT8 and PKT paths.
        if (preTxBuffering) {
            // Accumulate chunks until the buffer reaches the device's full capacity,
            // then start ALSA and dump them all at once.  This ensures ALSA begins
            // with a full buffer rather than an empty one, providing a real jitter
            // absorber instead of racing the drain rate from the first byte.
            preTxBuffer.append(pcmData);
            const int bufSize = 9600; // ~100ms at 48kHz mono 16-bit
            if (preTxBuffer.size() >= bufSize) {
                preTxBuffering = false;
                usbAudioOutputDevice = usbAudioOutput->start();
                if (usbAudioOutputDevice) {
                    txAudioActive = true;
                    usbTxPending = preTxBuffer;
                    usbTxLastFrameMs = QDateTime::currentMSecsSinceEpoch();
                    if (!usbTxPumpTimer) {
                        usbTxPumpTimer = new QTimer(this);
                        usbTxPumpTimer->setTimerType(Qt::PreciseTimer);
                        connect(usbTxPumpTimer, &QTimer::timeout, this, &webServer::usbTxPump);
                    }
                    usbTxPumpTimer->start(10);
                    qInfo() << "Web: TX audio device started, period=" << usbTxPeriodBytes()
                            << "bytes mono, bufSize=" << usbAudioOutput->bufferSize();
                    usbTxPump();
                } else {
                    qWarning() << "Web: TX audio ALSA start() failed after pre-buffer";
                }
                preTxBuffer.clear();
            }
        } else {
            usbTxPending.append(pcmData);
            usbTxLastFrameMs = QDateTime::currentMSecsSinceEpoch();
            usbTxPump();
        }
    } else if (txConverter) {
        // LAN path. The rig's UDP audio jitter buffer expects audio in ~20 ms
        // chunks at wall-clock cadence — exactly what wfview's mic and our own
        // packet modem deliver. The browser hands us tiny 128-sample (256-byte,
        // 2.67 ms) frames; forwarding each one immediately floods the rig with
        // ~378 packets/s and, on some rigs (IC-7610), keys the radio but
        // produces no modulation. Coalesce into 20 ms slices first. The browser
        // is a real-time source, so re-chunking preserves the cadence without a
        // separate pacer. (issue #72)
        if (micLanTxChunkBytes <= 0) {
            quint32 rate = rigSampleRate ? rigSampleRate : 48000;
            micLanTxChunkBytes = (int)(rate / 50) * (int)sizeof(qint16); // 20 ms mono
        }
        // One-shot confirmation that the LAN mic path engaged and browser
        // frames are being coalesced into 20 ms slices. (issue #72)
        if (!micLanTxLogged) {
            qInfo() << "Web: LAN mic TX - first PCM frame from browser," << pcmData.size() << "bytes, coalescing to" << micLanTxChunkBytes;
            micLanTxLogged = true;
        }
        micLanTxBuffer.append(pcmData);
        while (micLanTxBuffer.size() >= micLanTxChunkBytes) {
            audioPacket pkt;
            pkt.data = micLanTxBuffer.left(micLanTxChunkBytes);
            pkt.time = QTime::currentTime();
            pkt.sent = 0;
            pkt.volume = 1.0;
            micLanTxBuffer.remove(0, micLanTxChunkBytes);
            emit sendToTxConverter(pkt);
        }
    }
}

void webServer::onTxConverted(audioPacket audio)
{
    if (audio.data.isEmpty()) return;
    emit haveTxAudioData(audio);
}

void webServer::requestVfoUpdate()
{
    // After a VFO change, request fresh freq/mode from the radio.
    // Use a short delay to let the queue process the VFO command first,
    // then the normal receiveCache flow pushes the update to web clients.
    QTimer::singleShot(200, this, [this]() {
        if (!queue) return;
        bool cmd29 = rigCaps && rigCaps->hasCommand29;
        vfoCommandType tA = queue->getVfoCommand(vfoA, 0, false);
        if (tA.freqFunc != funcNone)
            queue->add(priorityImmediate, tA.freqFunc, false, 0);
        if (tA.modeFunc != funcNone)
            queue->add(priorityImmediate, tA.modeFunc, false, 0);
        // On cmd29 rigs also refresh the sub receiver (VFO B).
        if (cmd29) {
            vfoCommandType tB = queue->getVfoCommand(vfoB, 1, false);
            if (tB.freqFunc != funcNone)
                queue->add(priorityImmediate, tB.freqFunc, false, 1);
            if (tB.modeFunc != funcNone)
                queue->add(priorityImmediate, tB.modeFunc, false, 1);
        }
    });
}

static QString reporterDisplayState(SpotReporter::State s, bool enabled, bool modeActive);

// The sideband as the FreeDV reporter wants it: "" on anything but SSB.
static QString reporterSideband(const modeInfo &m)
{
    if (m.mk == modeUSB) return QStringLiteral("USB");
    if (m.mk == modeLSB) return QStringLiteral("LSB");
    return QString();
}

bool webServer::isFreeDVCompatibleMode(rigMode_t mk) const
{
    // FreeDV/RADE modulates audio that the rig transmits as SSB/AM/FM.
    // Modes that carry their own digital signalling (CW, RTTY, PSK, FT8-in-data)
    // are mutually exclusive with FreeDV.
    switch (mk) {
    case modeLSB:
    case modeUSB:
    case modeAM:
    case modeFM:
    case modeLSB_D:
    case modeUSB_D:
    case modeAMN:
    case modeWFM:
    case modeDATAFM:
    case modeDATAFMN:
        return true;
    default:
        return false;
    }
}

void webServer::disableFreeDV()
{
    if (!freedvEnabled) return;
    freedvEnabled = false;
    freedvSync = false;
    freedvSNR = 0.0f;
    freedvTxActive = false;
    modemTxReset();
    freedvFreqOffset = 0.0f;
    freedvMistune = 0;
    dvRxCallsign.clear();
    dvRxGrid.clear();
    if (dvModem) {
        dvModem->stopRequested.store(true);  // immediate cross-thread halt
        QMetaObject::invokeMethod(dvModem, "cleanup", Qt::QueuedConnection);
    }
    if (freedvReporter && reporterEnabled) {
        freedvReporter->disconnectFromService();
        qInfo() << "Web: Reporter disconnected (FreeDV disabled)";
    }
    // Reporter checkbox may still be on — flip the displayed state from
    // "connected" to "waiting" so the UI stops looking active.
    notifyFreedvReporterStatus();
    hamdvFollowMode();
    qInfo() << "Web: digital voice off";
}

// Is the browser's mic label the rig's own capture device?  Same name on
// Windows (both come from the endpoint's friendly name; Chromium appends
// the USB id).  On Linux and macOS Qt's ALSA/pulse names and the browser's
// labels differ, but the Icom codec calls itself "USB Audio CODEC" in both.
static bool labelIsRigCapture(const QString &label, const QString &rigName)
{
    if (label.isEmpty() || rigName.isEmpty()) return false;
    if (label.contains(rigName, Qt::CaseInsensitive)) return true;
    static const QString codec = QStringLiteral("USB Audio CODEC");
    return label.contains(codec, Qt::CaseInsensitive) && rigName.contains(codec, Qt::CaseInsensitive);
}

// A frequency in Hz from a JSON number: 0 for anything that is not a
// finite non-negative number below 1 THz.  A double straight into a
// quint64 is undefined past 2^64 (UBSan, "lower": 1e30 from a fuzzed
// client) and QVariant's own conversion rounds through qint64 first.
static quint64 jsonHz(const QJsonValue &v)
{
    const double d = v.toDouble();
    return (std::isfinite(d) && d >= 0.0 && d < 1.0e12) ? static_cast<quint64>(d) : 0;
}

// An AX.25 address as text: one to six letters and digits, and an SSID of
// 0 to 15.  The terminal's calls are shown in every page (a tab's title)
// and handed to the link layer: anything else is refused at the door.
static bool ax25CallOk(const QString &call)
{
    static const QRegularExpression re(QStringLiteral("\\A[A-Z0-9]{1,6}(-(1[0-5]|[0-9]))?\\z"));
    return re.match(call).hasMatch();
}

void webServer::handleCommand(QWebSocket *client, const QJsonObject &cmd)
{
    QString type = cmd["cmd"].toString();

    // Shared Station: the gate.  A browser is checked against its role on
    // every command; nullptr is rigctld (local) or REST, checked before it
    // got here.  Nothing below this line runs for a command the role lacks.
    if (client && sharedMode_) {
        const Access::Cap cap = Access::commandCapability(type);
        if (!Access::roleAllows(clientRole(client), cap)) {
            deny(client, type, cap);
            return;
        }
        // Switching one's own microphone off is always taken, like one's own
        // key-up: refused (the seat gone, TX inhibit on), the page went on
        // streaming and DATA MOD OFF was never put back.
        const bool ownMicOff = type == "enableMic" && !cmd["value"].toBool() && client == micActiveClient;
        if (cap == Access::Cap::Tx && txInhibit_ && type != "setPTT" && !ownMicOff && !Access::txInhibitExempt(type)) {
            // setPTT answers for itself below, for rigctld and REST too.
            // The log and the keyer's STOP put nothing on the air.
            deny(client, type, cap, QStringLiteral("transmitting is inhibited by the admin"));
            return;
        }
        // A band nobody transmits on: what puts a signal on the air is
        // refused there, the rest of an operator's commands (the log, the
        // mic, STOP, the tuner's ON / OFF) is not.
        static const QSet<QString> onAir{"sendCW", "packetTx", "aprsTxBeacon", "termConnect", "termSend",
                                         "termFileSend", "termXferAccept"};
        // (setTuner clamps its value to 0..2: anything from 2 up is a tune.)
        const bool tunes = type == "setTuner" && cmd["value"].toInt() >= 2;
        if (onAir.contains(type) || tunes) {
            if (!inhibitedBand().isEmpty()) {
                deny(client, type, cap, txBlockedReason());
                return;
            }
        }
        // The seat: asked for, given up, handed over here; needed for
        // everything that acts on the radio.
        if (type.startsWith("seat")) {
            seatCommand(client, type, cmd);
            return;
        }
        // A key-up from the browser that holds the key is never refused: the
        // seat switched on, or passed on, under a latched PTT left a key its
        // owner could not release.
        const bool ownKeyUp = type == "setPTT" && !cmd["value"].toBool() && client == pttClient;
        if (!ownKeyUp && !ownMicOff && seatRequired(client, type, cap)) {
            denySeat(client, type);
            return;
        }
        // What the page sends on its own (a spot per FT8 decode, the TX
        // meter it shows) is not the holder touching the radio: it kept an
        // unattended FT8 panel in the seat for good.
        if (client == seat_.holder && (cap == Access::Cap::Control || cap == Access::Cap::Tx) && !Access::seatExempt(type)) {
            seat_.lastActivityMs = QDateTime::currentMSecsSinceEpoch();
            seat_.warnedIdle = false;   // the next idle spell gets its own warning
        }
    }

    // On the air with no key of its own to account for (CW through the
    // rig's keyer, packet and APRS frames, a tune): a 'tx' line in the audit
    // log, written by each handler below where it takes the command.  It
    // used to be written here, before the handler had a say, so a beacon
    // refused for its callsign or a frame the modem never sent was in the
    // log as a transmission, and the one-a-minute throttle then left the
    // real one out (2026-11-21).
    const auto onAirAudit = [this, client](const char *kind) {
        if (client && sharedMode_) auditOnAir(QString::fromLatin1(kind), wsWho(client), wsInfo.value(client).who.userId);
    };

    // The account behind a browser's log command (shared mode only).
    const AccessPrincipal *logWhoPtr = nullptr;
    if (client && sharedMode_) {
        const auto it = wsInfo.constFind(client);
        if (it != wsInfo.constEnd()) logWhoPtr = &it->who;
    }
    // A contest session's log: the same three commands with its id.
    const QString contestLogId = cmd["contest"].toString();
    if (!contestLogId.isEmpty() && (type == "qsoLogged" || type == "updateQso" || type == "deleteQso")) {
        Logbook *log = contestLog(contestLogId);
        if (!log) {
            sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", type}, {"need", "contest"}, {"reason", "no such contest"}});
            return;
        }
        if (type == "qsoLogged") {
            QsoRecord r = QsoRecord::fromJson(cmd["qso"].toObject());
            if (!contestQsoAdd(contestLogId, r, logWhoPtr))
                qWarning() << "Web: contest qsoLogged ignored (invalid record or log not writable)";
            return;
        }
        const QString id = cmd["id"].toString();
        const QsoRecord *stored = log->find(id);
        if (stored && logWhoPtr && !logMayChange(logWhoPtr, *stored)) {
            sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", type}, {"need", "owner"},
                {"reason", "only the operator who logged this QSO, or an admin, changes it"}});
            return;
        }
        if (type == "updateQso") contestQsoUpdate(contestLogId, id, QsoRecord::fromJson(cmd["qso"].toObject(), id), logWhoPtr);
        else contestQsoRemove(contestLogId, id, logWhoPtr);
        return;
    }
    if (type == "qsoLogged") {
        QsoRecord r = QsoRecord::fromJson(cmd["qso"].toObject());
        if (!logbookAdd(r, logWhoPtr))
            qWarning() << "Web: qsoLogged ignored (invalid record or logbook not writable)";
    }
    else if (type == "updateQso" || type == "deleteQso") {
        const QString id = cmd["id"].toString();
        const QsoRecord *stored = logbook_.find(id);
        if (stored && logWhoPtr && (!logSees(logWhoPtr, *stored) || !logMayChange(logWhoPtr, *stored))) {
            sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", type}, {"need", "owner"},
                {"reason", "only the operator who logged this QSO, or an admin, changes it"}});
            return;
        }
        if (type == "updateQso") logbookUpdate(id, QsoRecord::fromJson(cmd["qso"].toObject(), id), logWhoPtr);
        else logbookRemove(id, logWhoPtr);
    }
    else if (type == "mergeLogbook") {
        // Migration of a browser-local (localStorage) log.  The browser drops
        // its copy only when this reply says the merge is on persistent
        // storage; otherwise it keeps it and re-sends on every connect.
        // (Admins only with --shared, by the capability table: the records
        // have no account behind them.)
        QList<QsoRecord> incoming;
        const QJsonArray entries = cmd["entries"].toArray();
        for (const QJsonValue &v : entries) {
            QsoRecord r = QsoRecord::fromJson(v.toObject());
            if (r.stationCall.isEmpty()) r.stationCall = reporterCallsign;   // logged at this station
            incoming.append(r);
        }
        const int added = logbook_.merge(incoming);
        if (added) {
            qInfo() << "Logbook: merged" << added << "of" << incoming.size() << "browser-local QSOs";
            logbookReset();
        }
        if (logWhoPtr && access_) access_->audit("log-merge", logWho(logWhoPtr), QString("%1 added of %2").arg(added).arg(incoming.size()));
        int count = 0, unexported = 0;
        logCounts(logWhoPtr, &count, &unexported);
        sendJsonTo(client, QJsonObject{{"type", "logbookMerged"}, {"added", added},
                                       {"total", count}, {"persistent", logbookPersistent_},
                                       {"unexported", unexported}});
    }
    else if (type == "setFrequency") {
        quint64 hz = jsonHz(cmd["value"]);
        if (hz > 0) {
            freqt f;
            f.Hz = hz;
            f.MHzDouble = hz / 1.0E6;
            f.VFO = activeVFO;
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
            queue->addUnique(priorityImmediate, queueItem(t.freqFunc, QVariant::fromValue<freqt>(f), false, t.receiver));
        }
    }
    else if (type == "setBand") {
        // BAND key: recall the rig's band stacking register (CI-V 1A 01).
        // `bsr` is the rig file's Bands\N\BSR code the page got in
        // rigInfo.bands[].bsr, `reg` 1..3 the slot (1 = most recent). The
        // reply lands in receiveCache() -> applyMemoryToVfo(). Rigs without
        // the command advertise bsr 0 and the page sends setFrequency instead.
        const int bsr = cmd["bsr"].toInt();
        const int reg = qBound(1, cmd["reg"].toInt(1), 3);
        bool known = false;
        if (rigCaps && rigCaps->manufacturer == manufIcom
                && rigCaps->commands.contains(funcBandStackReg) && bsr > 0) {
            for (const bandType &b : rigCaps->bands) {
                if (b.bsr == bsr) { known = true; break; }
            }
        }
        if (!known) {
            qCWarning(logWebServer) << "setBand: no band stacking register" << bsr << "on this rig";
            return;
        }
        // The rig only stores the VFO into a register from its own BAND key
        // (bench IC-7300: CI-V tuning never touches the stack), so do what
        // the key does first: store the current VFO in the register of the
        // band being left (`save`: its bsr + the slot last recalled there).
        // Read-modify-write — the reply handler below swaps in freq / mode /
        // filter and writes the record back with its tone bytes intact.
        pendingBsrSave = {};
        const QJsonObject save = cmd["save"].toObject();
        const int saveBsr = save["bsr"].toInt();
        const int saveReg = qBound(1, save["reg"].toInt(1), 3);
        if (saveBsr > 0 && !(saveBsr == bsr && saveReg == reg)) {
            bool cmd29 = rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
            const cacheItem fc = queue->getCache(t.freqFunc, t.receiver);
            const cacheItem mc = queue->getCache(t.modeFunc, t.receiver);
            if (fc.value.isValid() && mc.value.isValid()) {
                const freqt f = fc.value.value<freqt>();
                const modeInfo m = mc.value.value<modeInfo>();
                if (f.Hz > 0 && m.reg != 0xff) {
                    pendingBsrSave.bsr = saveBsr;
                    pendingBsrSave.reg = saveReg;
                    pendingBsrSave.hz = qint64(f.Hz);
                    pendingBsrSave.mode = m.reg;
                    pendingBsrSave.filter = (m.filter > 0 && m.filter != 0xff) ? m.filter : 1;
                    queue->add(priorityImmediate, queueItem(funcBandStackReg,
                               QVariant::fromValue<bandStackType>(bandStackType(uchar(saveBsr), uchar(saveReg))), false, 0));
                }
            }
        }
        // add(), not addUnique(): a bandStackType with freq 0 is the read
        // request; icomcommander skips the post-set read-back for this func.
        queue->add(priorityImmediate, queueItem(funcBandStackReg,
                   QVariant::fromValue<bandStackType>(bandStackType(uchar(bsr), uchar(reg))), false, 0));
    }
    else if (type == "setMode") {
        QString modeName = cmd["value"].toString();
        modeInfo m = stringToMode(modeName);
        if (m.mk != modeUnknown) {
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
            // Preserve the current filter from cache instead of resetting to FIL1
            cacheItem modeCache = operatingModeCache(t);
            if (modeCache.value.isValid()) {
                modeInfo cached = modeCache.value.value<modeInfo>();
                m.filter = cached.filter;
            }
            // An explicit filter rides in the same command: the panel-close
            // restore needs mode + filter as one set, a trailing setFilter
            // would rebuild from the cache before the mode reply lands.
            const int wantFilter = cmd["filter"].toInt(0);
            if (wantFilter >= 1 && wantFilter <= 3) m.filter = wantFilter;
            qCDebug(logWebServer) << "setMode:" << modeName << "mk=" << m.mk << "reg=" << m.reg
                                  << "name=" << m.name << "filter=" << m.filter << "func=" << t.modeFunc;
            queue->addUnique(priorityImmediate, queueItem(t.modeFunc, QVariant::fromValue<modeInfo>(m), false, t.receiver));
        } else {
            qCWarning(logWebServer) << "setMode: unknown mode name:" << modeName;
        }
    }
    else if (type == "selectVFO") {
        QString vfoName = cmd["value"].toString();
        // On cmd29 rigs (IC-7610/785x/9700/905) selecting a VFO means Main/Sub,
        // not A/B. funcSelectVFO in icomcommander maps vfo_t to the right command.
        if (vfoName == "MEM") {
            // Memory mode — the front-panel V/M (bare CI-V 08 / FR2). Leave
            // activeVfoLocal alone so a later switch back to VFO returns here.
            if (rigCaps && rigCaps->commands.contains(funcMemoryMode)) {
                memModeLocal = true;
                queue->addUnique(priorityImmediate, queueItem(funcSelectVFO, QVariant::fromValue<vfo_t>(vfoMem), false));
                requestVfoUpdate();
            }
            return;
        }
        bool wantB = (vfoName == "B");
        vfo_t v;
        if (rigCaps && rigCaps->hasCommand29)
            v = wantB ? vfoSub : vfoMain;
        else
            v = wantB ? vfoB : vfoA;
        // Leaving memory mode on a cmd29 rig needs a real VFO-mode select
        // (bare CI-V 07): Main/Sub select alone does not exit memory mode.
        // On A/B rigs the VFO A/B select (07 00/01) exits it by itself.
        if (rigCaps && rigCaps->hasCommand29
                && (queue->getState().vfoMode == vfoModeMem || queue->getState().vfo == vfoMem)
                && rigCaps->commands.contains(funcVFOModeSelect)) {
            queue->add(priorityImmediate, funcVFOModeSelect, false, 0);
        }
        activeVfoLocal = v;
        activeReceiver = wantB ? 1 : 0;
        memModeLocal = false;
        queue->addUnique(priorityImmediate, queueItem(funcSelectVFO, QVariant::fromValue<vfo_t>(v), false));
        requestVfoUpdate();
    }
    else if (type == "swapVFO") {
        // IC-7300/7100/705/etc use VFO Swap A/B; IC-7610/785x/9700/905 use Swap M/S.
        funcs swapFunc = funcNone;
        if (rigCaps) {
            if (rigCaps->commands.contains(funcVFOSwapAB))
                swapFunc = funcVFOSwapAB;
            else if (rigCaps->commands.contains(funcVFOSwapMS))
                swapFunc = funcVFOSwapMS;
        }
        if (swapFunc != funcNone)
            queue->add(priorityImmediate, swapFunc, false, 0);
        requestVfoUpdate();
    }
    else if (type == "equalizeVFO") {
        funcs eqFunc = funcNone;
        if (rigCaps) {
            if (rigCaps->commands.contains(funcVFOEqualAB))
                eqFunc = funcVFOEqualAB;
            else if (rigCaps->commands.contains(funcVFOEqualMS))
                eqFunc = funcVFOEqualMS;
        }
        if (eqFunc != funcNone)
            queue->add(priorityImmediate, eqFunc, false, 0);
        requestVfoUpdate();
    }
    else if (type == "setPTT") {
        bool on = cmd["value"].toBool();
        // TX inhibit holds for every path, rigctld and REST included.
        const QString blocked = on ? txBlockedReason() : QString();
        if (!blocked.isEmpty()) {
            qInfo().noquote() << "Web: PTT refused," << blocked;
            if (client) deny(client, type, Access::Cap::Tx, blocked);
            return;
        }
        // Who keyed, when, for how long: the audit log and the time-out.
        pttAccounting(on, client);
        // What wfweb modulates itself is a digital signal: the page flags
        // FT8/FT4, JS8 and TUNE, and digital voice is a modem too.
        // The compressor goes out before the key, in queue order.
        if (on && (cmd["digital"].toBool() || freedvEnabled))
            holdCompressorForDigitalTx(freedvEnabled ? "digital voice" : "digital");
        // Digital voice: the modem encodes the microphone only between the
        // key going down and going up.
        if (on && freedvEnabled && dvModem) {
            QMetaObject::invokeMethod(dvModem, "beginOver", Qt::QueuedConnection);
            dvOverMeters = true;
            dvOverClock.start();
            dvMicLevel = dvMicLoudest = LevelMeter::kNothing;
            dvMicClipping = false;
            dvOverPower = dvOverAlc = 0.0;
        }
        // On PTT-off the mode sends its end-of-over signal (RADE's EOO frame,
        // which tells the receiver the over is finished), and the radio's
        // unkey waits until that has played out.  endOver() emits txReady;
        // onDvTxReady routes it through the same USB-or-LAN path as the
        // voice frames, so this works for USB and LAN rigs alike.
        const bool dvUnkey = !on && freedvEnabled && dvModem;
        const bool hasTxOut = (usbAudioOutput && txAudioConfigured) || txConverter;
        if (dvUnkey && hasTxOut) {
            QMetaObject::invokeMethod(dvModem, "endOver", Qt::BlockingQueuedConnection);
            const int tailMs = dvModem->tailMs();
            if (tailMs > 0) {
                // The tail goes out in real time behind what the pacer still
                // holds, and behind what the sound device or the rig has
                // buffered.  An unkey that comes before the end-of-over
                // signal is out leaves the other station in sync on noise
                // for seconds (NORA V2: 4.6 to 6 s).
                modemTxPacer.overEnds();
                modemTxPacer.tailComing();      // posted to this thread, not pushed yet
                pttClient = nullptr;   // the key is on its way up: nobody's to release any more
                const int keyDowns = modemTxKeyDowns;
                // Reckoned once the pacer has it all: the last voice frames
                // and the end-of-over signal were posted to this thread
                // before endOver() returned and are ahead of this call.
                QMetaObject::invokeMethod(this, [this, keyDowns, tailMs]() {
                    modemTxPacer.tailIn();
                    const int unkeyMs = modemTxUnkeyMs();
                    qInfo() << "Web: digital voice end-of-over queued (" << tailMs << "ms ), unkey in" << unkeyMs << "ms";
                    QTimer::singleShot(unkeyMs, this, [this, keyDowns]() {
                        queue->add(priorityImmediate, queueItem(funcTransceiverStatus, QVariant::fromValue<bool>(false), false, uchar(0)));
                        queue->del(funcALCMeter, 0);
                        releaseCompressorHold();
                        qInfo() << "Web: digital voice delayed unkey sent";
                        dvOverEnded();
                        // The over is out: what the pacer still holds is not
                        // sent by an unkeyed rig, and the next over starts a
                        // cushion behind like the first (#167).  Not if the
                        // operator keyed again meanwhile.
                        if (keyDowns == modemTxKeyDowns)
                            modemTxReset();
                    });
                }, Qt::QueuedConnection);
                return;
            }
        }
        if (on) {
            modemTxKeyDowns++;
            modemTxPacer.overBegins();
        }
        queue->add(priorityImmediate, queueItem(funcTransceiverStatus, QVariant::fromValue<bool>(on), false, uchar(0)));
        if (!on) {
            releaseCompressorHold();
            dvOverEnded();      // an over with no end-of-over signal to wait for
        }
        // Remember who keyed the rig so onWsDisconnected can unkey it if that
        // browser drops mid-over (a latched touch PTT can hold an over for
        // minutes, #144). nullptr for rigctld, which has its own lifetime.
        // rigctld's key-down (client == nullptr) during a browser's over does
        // not take the key from it: its disconnect and a seat change must
        // still find it.
        if (!on) pttClient = nullptr;
        else if (client || !pttClient) pttClient = client;
        // Start/stop ALC meter polling for web clients
        if (on) {
            queue->addUnique(priorityHighest, queueItem(funcALCMeter, true, 0));
        } else {
            queue->del(funcALCMeter, 0);
        }
    }
    else if (type == "setAfGain") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcAfGain, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setRfGain") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcRfGain, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setRfPower") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcRFPower, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setSquelch") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcSquelch, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setMicGain") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(micLevelFunc(), QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setAttenuator") {
        uchar val = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcAttenuator, QVariant::fromValue<uchar>(val), false, 0));
    }
    else if (type == "setPreamp") {
        uchar val = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcPreamp, QVariant::fromValue<uchar>(val), false, 0));
    }
    else if (type == "setAntenna") {
        // Issue #76: one command carries both the antenna selector and the
        // RX-antenna flag — they travel in a single CI-V 0x12 frame.
        antennaInfo ant;
        ant.antenna = static_cast<quint8>(qBound(0, cmd["antenna"].toInt(), 7));
        ant.rx = cmd["rx"].toBool();
        queue->addUnique(priorityImmediate, queueItem(funcAntenna, QVariant::fromValue<antennaInfo>(ant), false, 0));
    }
    else if (type == "setNoiseBlanker") {
        bool on = cmd["value"].toBool();
        queue->addUnique(priorityImmediate, queueItem(funcNoiseBlanker, QVariant::fromValue<uchar>(on ? 1 : 0), false, 0));
        QTimer::singleShot(200, this, [this]() {
            if (queue) queue->add(priorityImmediate, funcNoiseBlanker, false, 0);
        });
    }
    else if (type == "setBreakIn") {
        // 0 = OFF, 1 = SEMI, 2 = FULL break-in; read back so the CW bar's
        // BK-IN button shows what the rig took.
        uchar val = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 2));
        queue->addUnique(priorityImmediate, queueItem(funcBreakIn, QVariant::fromValue<uchar>(val), false, 0));
        QTimer::singleShot(200, this, [this]() {
            if (queue) queue->add(priorityImmediate, funcBreakIn, false, 0);
        });
    }
    else if (type == "setNoiseReduction") {
        bool on = cmd["value"].toBool();
        queue->addUnique(priorityImmediate, queueItem(funcNoiseReduction, QVariant::fromValue<uchar>(on ? 1 : 0), false, 0));
        QTimer::singleShot(200, this, [this]() {
            if (queue) queue->add(priorityImmediate, funcNoiseReduction, false, 0);
        });
    }
    else if (type == "setAGC") {
        // value = one of the rig's agcModes nums (rigInfo). Read back: in FM
        // the rig keeps FAST and refuses the set, and the tile must say so.
        uchar val = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcAGC, QVariant::fromValue<uchar>(val), false, 0));
        QTimer::singleShot(200, this, [this]() {
            if (queue) queue->add(priorityImmediate, funcAGC, false, 0);
        });
    }
    else if (type == "setCompressor") {
        bool on = cmd["value"].toBool();
        // The operator's word wins over a digital-TX hold: the end of the
        // over must not put the old state back on top of it.
        if (compHeld) compRestoreOn = false;
        // The rig keeps one TBW setting with COMP on and one with it off: a
        // held one goes back where it came from before COMP changes, and the
        // other is held in its place.
        const bool tbwAgain = tbwHeld && !tbwAwait;
        releaseTxBandwidth();
        queue->add(priorityImmediate, queueItem(funcCompressor, QVariant::fromValue<uchar>(on ? 1 : 0), false, 0));
        if (tbwAgain) holdTxBandwidth("digital");
    }
    else if (type == "setTxBandwidth") {
        // FUNC TBW tile: 0 WIDE / 1 MID / 2 NAR, the setting of the current
        // COMP state. The operator's word wins over a digital-TX hold: the
        // end of the over leaves it. Read back like AGC.
        if (!rigCaps || !rigCaps->commands.contains(funcSSBTXBandwidth)) return;
        uchar val = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 2));
        if (tbwHeld) { tbwAwait = false; tbwRestore = -1; }
        queue->addUnique(priorityImmediate, queueItem(funcSSBTXBandwidth, QVariant::fromValue<uchar>(val), false, 0));
        QTimer::singleShot(200, this, [this]() {
            if (queue) queue->add(priorityImmediate, funcSSBTXBandwidth, false, 0);
        });
    }
    else if (type == "setCompLevel") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcCompressorLevel, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setMonitor") {
        bool on = cmd["value"].toBool();
        queue->add(priorityImmediate, queueItem(funcMonitor, QVariant::fromValue<uchar>(on ? 1 : 0), false, 0));
    }
    else if (type == "setMonitorGain") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcMonitorGain, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setTuner") {
        // value: 0=off, 1=on, 2=start tuning
        uchar val = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 2));
        queue->addUnique(priorityImmediate, queueItem(funcTunerStatus, QVariant::fromValue<uchar>(val), false, 0));
        if (val == 2) onAirAudit("tune");
        // Query status to trigger cache update
        QTimer::singleShot(200, this, [this]() {
            if (queue) queue->add(priorityImmediate, funcTunerStatus, false, 0);
        });
    }
    else if (type == "setTxMeter") {
        // Which reading the browser's second TX bar is showing. Only Comp/Vd/Id
        // need a poll of their own — SWR and ALC are already polled.
        QString kind = cmd["value"].toString();
        funcs f = (kind == "comp") ? funcCompMeter
                : (kind == "vd")   ? funcVdMeter
                : (kind == "id")   ? funcIdMeter : funcNone;
        if (f != txMeterFunc) {
            txMeterFunc = f;
            applyTxMeterPoll();
        }
    }
    else if (type == "setAutoNotch") {
        bool on = cmd["value"].toBool();
        queue->addUnique(priorityImmediate, queueItem(funcAutoNotch, QVariant::fromValue<uchar>(on ? 1 : 0), false, 0));
        QTimer::singleShot(200, this, [this]() {
            if (queue) queue->add(priorityImmediate, funcAutoNotch, false, 0);
        });
    }
    else if (type == "setFilterWidth") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 10000));
        queue->addUnique(priorityImmediate, queueItem(funcFilterWidth, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setPBTInner") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcPBTInner, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setPBTOuter") {
        ushort val = static_cast<ushort>(qBound(0, cmd["value"].toInt(), 255));
        queue->addUnique(priorityImmediate, queueItem(funcPBTOuter, QVariant::fromValue<ushort>(val), false, 0));
    }
    else if (type == "setFilterShape") {
        int shape = qBound(0, cmd["value"].toInt(), 1);  // 0=sharp, 1=soft
        // Get current filter from mode cache
        int filter = 1;
        vfoCommandType t = queue->getVfoCommand(vfoA, 0, false);
        cacheItem modeCache = operatingModeCache(t);
        if (modeCache.value.isValid()) {
            modeInfo m = modeCache.value.value<modeInfo>();
            filter = qBound(1, (int)m.filter, 3);
        }
        uchar val = uchar(shape + (filter * 10));
        queue->addUnique(priorityImmediate, queueItem(funcFilterShape, QVariant::fromValue<uchar>(val), false, 0));
    }
    else if (type == "setFilter") {
        int filterNum = cmd["value"].toInt();
        if (filterNum >= 1 && filterNum <= 3) {
            // Same targeting as setMode: the filter rides in the mode command,
            // which is the Selected one in VFO mode and the plain 06 in memory
            // mode (the per-VFO caches say nothing there, see operatingModeCache).
            bool cmd29 = rigCaps && rigCaps->hasCommand29;
            uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
            vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
            cacheItem modeCache = operatingModeCache(t);
            if (modeCache.value.isValid()) {
                modeInfo m = modeCache.value.value<modeInfo>();
                m.filter = filterNum;
                queue->addUnique(priorityImmediate, queueItem(t.modeFunc, QVariant::fromValue<modeInfo>(m), false, t.receiver));
                // Width and shape are stored per filter; re-read both so the
                // FILTER window shows the new filter's values.
                bool hasShape = rigCaps && rigCaps->commands.contains(funcFilterShape);
                QTimer::singleShot(200, this, [this, hasShape]() {
                    if (!queue) return;
                    queue->add(priorityImmediate, funcFilterWidth, false, 0);
                    if (hasShape) queue->add(priorityImmediate, funcFilterShape, false, 0);
                });
            }
        }
    }
    else if (type == "setSplit") {
        bool on = cmd["value"].toBool();
        bool supported = rigCaps && rigCaps->commands.contains(funcSplitStatus);
        qCInfo(logWebServer) << "setSplit:" << on << "supported=" << supported
                             << "hasCmd29=" << (rigCaps && rigCaps->hasCommand29);
        if (supported) {
            queue->addUnique(priorityImmediate, queueItem(funcSplitStatus, QVariant::fromValue<uchar>(on ? 1 : 0), false, 0));
        }
    }
    else if (type == "setDuplex") {
        // Repeater shift direction. Shares CI-V 0x0F with split, so it is sent
        // as a duplexMode_t (the encoder appends the raw sub-command byte)
        // rather than the uchar setSplit uses.
        duplexMode_t dm = duplexModeFromName(cmd["value"].toString());
        bool supported = rigCaps && rigCaps->commands.contains(funcSendFreqOffset);
        qCInfo(logWebServer) << "setDuplex:" << cmd["value"].toString() << "supported=" << supported;
        if (supported) {
            queue->addUnique(priorityImmediate, queueItem(funcSplitStatus, QVariant::fromValue<duplexMode_t>(dm), false, 0));
            // The rig echoes 0x0F back through the periodic poll, but push the
            // new direction now so the tile doesn't lag a poll interval.
            queue->receiveValue(funcDuplexMode, QVariant::fromValue<duplexMode_t>(dm), 0);
        }
    }
    else if (type == "setToneMode") {
        if (!queue || !rigCaps || !toneCommandsAvailable()) return;
        applyToneMode(toneModeFromName(cmd["value"].toString()));
    }
    else if (type == "setToneFreq" || type == "setTsqlFreq") {
        if (!queue || !rigCaps) return;
        funcs f = (type == "setToneFreq") ? funcToneFreq : funcTSQLFreq;
        if (!rigCaps->commands.contains(f)) return;
        toneInfo t;
        if (!findToneByReg(rigCaps->ctcss, static_cast<ushort>(cmd["value"].toInt()), &t)) {
            qCWarning(logWebServer) << type << "unknown tone" << cmd["value"].toInt();
            return;
        }
        queue->addUnique(priorityImmediate, queueItem(f, QVariant::fromValue<toneInfo>(t), false, 0));
        queue->receiveValue(f, QVariant::fromValue<toneInfo>(t), 0);
    }
    else if (type == "setDtcsCode") {
        if (!queue || !rigCaps || !rigCaps->commands.contains(funcDTCSCode)) return;
        toneInfo t;
        if (!findToneByReg(rigCaps->dtcs, static_cast<ushort>(cmd["value"].toInt()), &t)) {
            qCWarning(logWebServer) << "setDtcsCode: unknown code" << cmd["value"].toInt();
            return;
        }
        // Polarity is one field on the wire: bit 1 inverts TX, bit 0 inverts RX.
        int pol = cmd["polarity"].toInt();
        t.tinv = (pol & 2) != 0;
        t.rinv = (pol & 1) != 0;
        queue->addUnique(priorityImmediate, queueItem(funcDTCSCode, QVariant::fromValue<toneInfo>(t), false, 0));
        queue->receiveValue(funcDTCSCode, QVariant::fromValue<toneInfo>(t), 0);
    }
    else if (type == "setDuplexOffset") {
        // Offset in Hz. The rig takes 3 BCD bytes from the 100 Hz digit up,
        // so anything finer than 100 Hz cannot be represented.
        freqt off;
        off.Hz = static_cast<quint64>(qBound(0.0, cmd["value"].toDouble(), 99999900.0)) / 100 * 100;
        off.MHzDouble = off.Hz / 1000000.0;
        if (rigCaps && rigCaps->commands.contains(funcSendFreqOffset)) {
            queue->addUnique(priorityImmediate, queueItem(funcSendFreqOffset, QVariant::fromValue<freqt>(off), false, 0));
            queue->receiveValue(funcReadFreqOffset, QVariant::fromValue<freqt>(off), 0);
        }
    }
    else if (type == "setSpan") {
        int idx = cmd["value"].toInt();
        if (rigCaps && idx >= 0 && idx < (int)rigCaps->scopeCenterSpans.size()) {
            centerSpanData span = rigCaps->scopeCenterSpans.at(idx);
            queue->addUnique(priorityImmediate, queueItem(funcScopeSpan, QVariant::fromValue<centerSpanData>(span), false, 0));
        }
    }
    else if (type == "setScopeRef") {
        // Scope reference level in tenths of a dB (-200..+200). The browser
        // renders the REF shift itself (the streamed wave data doesn't move
        // with it); this mirrors the value to the rig so its screen matches.
        // The Icom encoder takes an int in tenths: 25 -> BCD 02 50 -> +2.5 dB.
        int tenths = qBound(-200, cmd["value"].toInt(), 200);
        if (rigCaps && rigCaps->commands.contains(funcScopeRef))
            queue->addUnique(priorityImmediate, queueItem(funcScopeRef, QVariant::fromValue<int>(tenths), false, 0));
    }
    else if (type == "setScopeSpeed") {
        // Scope sweep speed (0x27 0x1A): 0 = FAST, 1 = MID, 2 = SLOW. The
        // browser scrolls its own waterfall at the matching rows-per-sweep.
        uchar speed = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 2));
        if (rigCaps && rigCaps->commands.contains(funcScopeSpeed))
            queue->addUnique(priorityImmediate, queueItem(funcScopeSpeed, QVariant::fromValue<uchar>(speed), false, 0));
    }
    else if (type == "setScopeMode") {
        // Scope mode (0x27 0x14): 0 = Center, 1 = Fixed, 2 = Scroll-C,
        // 3 = Scroll-F. The browser draws whichever the rig reports (the mode
        // rides in every spectrum frame) and re-commands its last pick on
        // connect, so nothing forces Center any more (issue #113).
        uchar mode = static_cast<uchar>(qBound(0, cmd["value"].toInt(), 3));
        if (rigCaps && rigCaps->commands.contains(funcScopeMode))
            queue->addUnique(priorityImmediate, queueItem(funcScopeMode, QVariant::fromValue<uchar>(mode), false, 0));
    }
    else if (type == "setScopeEdges") {
        // Fixed-mode window, lower/upper in Hz (issue #113). Written into edge
        // set 3 of the frequency range that holds it (0x27 0x1E), leaving sets
        // 1 and 2 as the operator set them on the rig, then that set is
        // selected (0x27 0x16). Rigs without a range table in their rig file
        // don't get here: rigInfo reports scopeFixedEdges=false.
        quint64 lower = jsonHz(cmd["lower"]);
        quint64 upper = jsonHz(cmd["upper"]);
        if (rigCaps && upper > lower && rigCaps->commands.contains(funcScopeFixedEdgeFreq) && rigCaps->commands.contains(funcScopeEdge)) {
            scopeEdgeSetting e;
            for (const genericType &r : rigCaps->scopeEdgeRanges) {
                if (lower >= r.minFreq && upper <= r.maxFreq) { e.range = r.num; break; }
            }
            if (e.range) {
                e.edge = 3;
                e.lower = lower;
                e.upper = upper;
                queue->addUnique(priorityImmediate, queueItem(funcScopeFixedEdgeFreq, QVariant::fromValue<scopeEdgeSetting>(e), false, 0));
                queue->addUnique(priorityImmediate, queueItem(funcScopeEdge, QVariant::fromValue<uchar>(e.edge), false, 0));
            } else {
                qCInfo(logWebServer) << "setScopeEdges: no fixed-edge range holds" << lower << "-" << upper << "Hz";
            }
        }
    }
    else if (type == "enableAudio") {
        bool enable = cmd["value"].toBool();
        if (enable) {
            if (audioConfigured) {
                audioClients.insert(client);
                qInfo() << "Web: Audio enabled for client" << client->peerAddress().toString();
                QJsonObject resp;
                resp["type"] = "audioStatus";
                resp["enabled"] = true;
                resp["sampleRate"] = (int)rigSampleRate;
                sendJsonTo(client, resp);
            } else {
                QJsonObject resp;
                resp["type"] = "audioStatus";
                resp["enabled"] = false;
                resp["reason"] = "Audio not available (USB rig or not configured)";
                sendJsonTo(client, resp);
            }
        } else {
            audioClients.remove(client);
            qInfo() << "Web: Audio disabled for client" << client->peerAddress().toString();
            QJsonObject resp;
            resp["type"] = "audioStatus";
            resp["enabled"] = false;
            sendJsonTo(client, resp);
        }
    }
    else if (type == "enableMic") {
        bool enable = cmd["value"].toBool();
        if (enable) {
            // Save current DATA MOD OFF setting and switch it to the input that
            // matches our audio transport. LAN-attached rigs carry mic audio over
            // the Icom UDP audio stream, so their DATA MOD OFF must be "LAN";
            // USB-attached rigs use "USB". Forcing USB on a LAN rig (e.g. IC-7610,
            // IC-7300 MK2, IC-9700) keys the radio with no modulation. (issue #72)
            // Save the baseline once per mic session.  TUNE and the FT8/JS8
            // TX path send enableMic unconditionally, so a second enable can
            // arrive while the mic is already on; by then the periodic poll
            // has refreshed the cache to the input we switched to, and saving
            // that would make the later restore leave the rig on USB/LAN (#95).
            if (!dataOffModSaved) {
                cacheItem cache = queue->getCache(funcDATAOffMod, 0);
                if (cache.value.isValid()) {
                    savedDataOffMod = cache.value.value<rigInput>();
                    dataOffModSaved = true;
                }
            }
            // Reset the LAN mic-session state so each session coalesces and
            // logs afresh.
            micLanTxLogged = false;
            micLanTxBuffer.clear();
            modemTxLogged = false;
            // Pick the mod input from rig capabilities: LAN when LAN-connected,
            // otherwise USB (shared with the packet TX path).
            rigInput modInput;
            if (pickDataModInput(modInput)) {
                queue->addUnique(priorityImmediate, queueItem(funcDATAOffMod, QVariant::fromValue<rigInput>(modInput), false, 0));
                qInfo() << "Web: Set DATA MOD OFF to" << modInput.name << "for web mic";
            } else {
                qInfo() << "Web: No suitable mod input found in rig capabilities";
            }
            micActiveClient = client;
            // TUNE and the FT8/JS8 TX path repeat enableMic without a
            // device while the mic is already on; only a real mic start
            // names one, and only that resets the session diagnostics.
            if (cmd.contains("device")) {
                micDeviceLabel = cmd["device"].toString();
                micStatBytes = 0;
                micStatPeak = 0;
                micStatLastLogMs = QDateTime::currentMSecsSinceEpoch();
                const QString from = cmd["autoSwitchedFrom"].toString();
                qInfo().noquote() << "Web: browser mic device:" << micDeviceLabel
                        << (from.isEmpty() ? QString()
                                           : QStringLiteral("(browser default was the rig codec %1, switched automatically)").arg(from))
                        << "(rig capture device:" << rigCaptureDeviceName << ")";
                if (labelIsRigCapture(micDeviceLabel, rigCaptureDeviceName)) {
                    const QString why = QStringLiteral("The browser is capturing the radio's own USB audio codec (")
                            + micDeviceLabel
                            + QStringLiteral("): that is the receiver audio, not a microphone, so the transmission "
                                             "will be silent. Choose another input device in the browser's "
                                             "microphone settings.");
                    qWarning().noquote() << "Web:" << why;
                    QJsonObject warn;
                    warn["type"] = "micWarning";
                    warn["message"] = why;
                    sendJsonTo(client, warn);
                }
            }
            if (usbAudioOutput) {
                // Stop any previous session cleanly, then arm the pre-buffer.
                // ALSA will be started only once the pre-buffer is full, so it
                // never begins with an empty buffer and races the drain rate.
                if (usbAudioOutput->state() != QAudio::StoppedState)
                    usbAudioOutput->stop();
                usbAudioOutputDevice = nullptr;
                usbTxReset();
                preTxBuffer.clear();
                preTxBuffering = true;
                // Digital voice starts the device again for its first over.
                freedvTxActive = false;
                modemTxReset();
            }
        } else {
            // Restore previous DATA MOD OFF setting
            if (dataOffModSaved && queue) {
                queue->addUnique(priorityImmediate, queueItem(funcDATAOffMod, QVariant::fromValue<rigInput>(savedDataOffMod), false, 0));
                qInfo() << "Web: Restored DATA MOD OFF setting";
            }
            dataOffModSaved = false;
            micStatsLog("session end");
            micDeviceLabel.clear();
            micActiveClient = nullptr;
            preTxBuffering = false;
            preTxBuffer.clear();
            freedvTxActive = false;
            modemTxReset();
            modemTxPacer.forgetCushion();
            if (dvModem) QMetaObject::invokeMethod(dvModem, "forgetMicLevel", Qt::QueuedConnection);
            txAudioActive = false;
            micLanTxBuffer.clear();
            usbTxReset();
            if (usbAudioOutput) {
                usbAudioOutput->stop();
                usbAudioOutputDevice = nullptr;
            }
        }
    }
    else if (type == "clientLog") {
        // A breadcrumb from the page (voice keyer TX path): the operator's
        // browser is often a phone or a Mac on the LAN whose console nobody
        // sees, so the page writes what it did into this log.
        // One line whatever the page sent: no line break, no control byte.
        QString text = cmd["text"].toString().left(300);
        for (QChar &ch : text) if (ch.unicode() < 0x20 || ch.unicode() == 0x7f) ch = QLatin1Char(' ');
        qInfo().noquote() << "Web: client" << (client ? client->peerAddress().toString() : QStringLiteral("-")) << ":" << text;
    }
    else if (type == "getStatus") {
        sendCurrentState(client);
    }
    else if (type == "sendCW") {
        QString text = cmd["text"].toString();
        if (!text.isEmpty()) {
            queue->add(priorityImmediate, queueItem(funcSendCW, QVariant::fromValue<QString>(text)));
            onAirAudit("cw");
            qCDebug(logWebServer) << "sendCW:" << text;
        }
    }
    else if (type == "setCWSpeed") {
        ushort wpm = static_cast<ushort>(qBound(6, cmd["wpm"].toInt(), 48));
        queue->add(priorityImmediate, queueItem(funcKeySpeed, QVariant::fromValue<ushort>(wpm), false, 0));
        qCDebug(logWebServer) << "setCWSpeed:" << wpm << "WPM";
    }
    else if (type == "stopCW") {
        // Send empty string to stop CW transmission
        queue->add(priorityImmediate, queueItem(funcSendCW, QVariant::fromValue<QString>(QString())));
        qCDebug(logWebServer) << "stopCW";
    }
    else if (type == "setPower") {
        bool on = cmd["value"].toBool();
        if (on) {
            emit requestPowerOn();
        } else {
            emit requestPowerOff();
        }
    }
    else if (type == "disconnectLan") {
        emit requestLanDisconnect();
    }
    else if (type == "reconnectLan") {
        emit requestLanReconnect();
    }
    else if (type == "getMemories") {
        if (!queue || !rigCaps) {
            QJsonObject err;
            err["type"] = "memoryScanComplete";
            err["count"] = 0;
            err["error"] = "Rig not connected";
            sendJsonTo(client, err);
            return;
        }
        // Radios that can't report a channel's contents get wfweb's own list
        // instead of an error (issue #114).
        if (!memoryContentsSupported()) {
            sendLocalMemories(client);
            return;
        }
        int start = cmd.contains("start") ? cmd["start"].toInt() : 1;
        int end = cmd.contains("end") ? cmd["end"].toInt() : 99;
        int group = cmd.contains("group") ? cmd["group"].toInt() : 0;
        // The cached channels stay put while the rig is re-read: a rename
        // during the scan still finds its source and a client that connects
        // mid-scan gets the previous picture. Whatever the scan does not
        // report again is dropped when it completes (scanNextMemory) (#108).
        memoryScanSeen.clear();
        memoryScanActive = true;
        memoryScanCurrent = start;
        memoryScanEnd = end;
        memoryScanGroup = group;
        // Initialize scan timer on first use
        if (!memoryScanTimer) {
            memoryScanTimer = new QTimer(this);
            memoryScanTimer->setSingleShot(true);
            memoryScanTimer->setInterval(500);
            connect(memoryScanTimer, &QTimer::timeout, this, &webServer::scanNextMemory);
        }
        // Request first channel. Memory reads and writes are addressed by
        // channel, so two of them are never duplicates of each other: plain
        // add(), not addUnique(), which compares command and receiver only
        // and would evict a queued request for a *different* channel (#108).
        uint val = (uint(group) << 16) | uint(start);
        queue->add(priorityImmediate, queueItem(funcMemoryContents, QVariant::fromValue<uint>(val), false, 0));
        memoryScanTimer->start();
    }
    else if (type == "recallMemory") {
        // Recall the channel on the radio itself so tone / tone squelch /
        // duplex offset apply. Wire protocol is {channel, group} only — the
        // rig's stored contents are authoritative, never client-supplied.
        if (!queue || !rigCaps) return;
        if (!cmd.contains("channel")) return;
        int ch = cmd["channel"].toInt(-1);
        int group = cmd.contains("group") ? cmd["group"].toInt() : 0;
        QString err;
        if (!memoryContentsSupported()) {
            if (!recallLocalMemory(ch, &err))
                sendMemoryError(client, err);
            else
                qCInfo(logWebServer) << "recallMemory (local): channel=" << ch;
            return;
        }
        if (!recallMemoryOnRig(ch, group, &err)) {
            qCWarning(logWebServer) << "recallMemory: channel=" << ch << "group=" << group << ":" << err;
        } else {
            qCInfo(logWebServer) << "recallMemory: channel=" << ch << "group=" << group;
        }
    }
    else if (type == "writeMemory") {
        if (!queue || !rigCaps) return;
        int ch = cmd["channel"].toInt();
        int group = cmd.contains("group") ? cmd["group"].toInt() : 0;
        // Channel 0 is real on zero-based rigs (IC-705/905)
        if (ch < 0 || (ch == 0 && rigCaps->memStart != 0)) return;
        // Radios that cannot store a channel themselves keep wfweb's own list
        // (issue #114). Checked before the Main/Sub cache plumbing below,
        // which only matters on the rig path.
        if (!memoryContentsSupported()) {
            QString err;
            if (!writeLocalMemory(ch, cmd["name"].toString(), &err))
                sendMemoryError(client, err);
            else
                qCInfo(logWebServer) << "writeMemory (local): channel=" << ch;
            return;
        }
        // Everything below is captured from the band the operator is actually
        // on. On a Main/Sub rig (IC-7600/7610/785x/7760) the two bands have
        // their own caches, indexed by receiver, so a write from SUB that
        // reads receiver 0 stores MAIN's frequency and mode instead (#108).
        // A/B rigs have one receiver and reach the selected VFO through
        // funcSelectedFreq/Mode, so rx stays 0 and nothing changes for them.
        bool memCmd29 = rigCaps->hasCommand29;
        uchar memRx = memCmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
        // A cache is only keyed by receiver when the rig scopes that command
        // with the 0x29 prefix. Commands it does not scope — every command on
        // the IC-7600, which has no 0x29 at all — always answer under
        // receiver 0, so asking for receiver 1 would miss them entirely.
        auto memCacheRx = [&](funcs f) -> uchar {
            if (!memCmd29 || memRx == 0) return 0;
            auto it = rigCaps->commands.find(f);
            return (it != rigCaps->commands.end() && it.value().cmd29) ? memRx : 0;
        };
        // Build memoryType from current VFO state
        memoryType mem;
        mem.channel = ch;
        mem.group = group;
        mem.del = false;
        mem.skip = 0;
        mem.scan = 0;
        memset(mem.name, ' ', sizeof(mem.name) - 1);
        mem.name[sizeof(mem.name) - 1] = '\0';
        if (cmd.contains("name")) {
            QByteArray nb = cmd["name"].toString().toLatin1().left(int(sizeof(mem.name)) - 1);
            memcpy(mem.name, nb.constData(), size_t(nb.size()));
        }
        // The DV callsign buffers and duplex offsets have no default
        // initializers. Rigs whose MemFormat includes them (IC-705 t/u/v
        // fields) serialize whatever is in there — uninitialized garbage gets
        // the whole write rejected (FA). The IC-7300 never showed this only
        // because its format has no DV fields.
        memset(mem.UR, 0, sizeof(mem.UR));
        memset(mem.URB, 0, sizeof(mem.URB));
        memset(mem.R1, 0, sizeof(mem.R1));
        memset(mem.R1B, 0, sizeof(mem.R1B));
        memset(mem.R2, 0, sizeof(mem.R2));
        memset(mem.R2B, 0, sizeof(mem.R2B));
        mem.duplexOffset.Hz = 0;
        mem.duplexOffset.MHzDouble = 0.0;
        mem.split = 0;
        // Repeater tone and shift, captured from the live caches so the
        // channel stores what you are actually hearing. These are not
        // optional extras: the 'j'/'J' MemFormat specs pack the duplex
        // direction and the tone mode into a single byte, so writing one
        // without the other silently clears the repeater shift.
        mem.tonemode = static_cast<quint8>(currentToneMode());
        cacheItem toneCache = queue->getCache(funcToneFreq, memCacheRx(funcToneFreq));
        if (toneCache.value.isValid()) mem.tone = toneCache.value.value<toneInfo>().name;
        cacheItem tsqlCache = queue->getCache(funcTSQLFreq, memCacheRx(funcTSQLFreq));
        if (tsqlCache.value.isValid()) mem.tsql = tsqlCache.value.value<toneInfo>().name;
        cacheItem dtcsCache = queue->getCache(funcDTCSCode, memCacheRx(funcDTCSCode));
        if (dtcsCache.value.isValid()) {
            // Only a code the rig actually lists: the struct's own default is a
            // CTCSS value, and a memory carrying it is rejected outright.
            toneInfo dt = dtcsCache.value.value<toneInfo>();
            toneInfo known;
            if (findToneByReg(rigCaps->dtcs, dt.tone, &known)) {
                mem.dtcs = dt.tone;
                mem.dtcsp = (dt.tinv ? 2 : 0) | (dt.rinv ? 1 : 0);
            } else {
                qCWarning(logWebServer) << "writeMemory: ignoring unknown DTCS code" << dt.tone;
            }
        }
        // The stored duplex is the low nibble of duplexMode_t (0 simplex,
        // 1 DUP-, 2 DUP+), not the 0x1x register value.
        cacheItem dupCache = queue->getCache(funcDuplexMode, memCacheRx(funcDuplexMode));
        if (dupCache.value.isValid())
            mem.duplex = static_cast<quint8>(dupCache.value.value<duplexMode_t>()) & 0x0f;
        if (rigCaps->commands.contains(funcReadFreqOffset)) {
            cacheItem offCache = queue->getCache(funcReadFreqOffset, memCacheRx(funcReadFreqOffset));
            if (offCache.value.isValid()) mem.duplexOffset = offCache.value.value<freqt>();
        }
        // A channel that says "shift down" with no shift transmits on its own
        // receive frequency. Refuse rather than store that.
        if (mem.duplex != 0 && mem.duplexOffset.Hz == 0) {
            qCWarning(logWebServer) << "writeMemory: refusing channel" << ch
                                    << "- duplex set with no offset";
            if (client) {
                QJsonObject err;
                err["type"] = "error";
                err["message"] = "Memory not saved: repeater shift is set but the offset is unknown";
                sendJsonTo(client, err);
            }
            return;
        }
        mem.duplexOffsetB = mem.duplexOffset;
        // Get the current operating frequency and mode. getVfoCommand only
        // routes to funcSelectedFreq/Mode while the rig is in VFO mode, and
        // rigs differ in which cache the periodic poll fills — so fall back
        // through the same sources buildStatusJson uses. In memory mode the
        // selected-freq cache carries the recalled channel's frequency, so a
        // write from MEM captures what you're actually listening to.
        vfoCommandType tA = queue->getVfoCommand(vfoA, memRx, false);
        cacheItem freqCache = queue->getCache(tA.freqFunc, tA.receiver);
        if (!freqCache.value.isValid()) freqCache = queue->getCache(funcSelectedFreq, 0);
        if (!freqCache.value.isValid()) freqCache = queue->getCache(funcFreq, memCacheRx(funcFreq));
        if (freqCache.value.isValid()) {
            mem.frequency = freqCache.value.value<freqt>();
        }
        if (mem.frequency.Hz == 0) {
            // Never send the rig a 0 Hz channel — it NGs the write (FA).
            qCWarning(logWebServer) << "writeMemory: no cached frequency, refusing to write channel" << ch;
            if (client) {
                QJsonObject err;
                err["type"] = "error";
                err["message"] = "Memory write failed: no known frequency";
                sendJsonTo(client, err);
            }
            return;
        }
        cacheItem modeCache = queue->getCache(tA.modeFunc, tA.receiver);
        if (!modeCache.value.isValid()) modeCache = queue->getCache(funcSelectedMode, 0);
        if (!modeCache.value.isValid()) modeCache = queue->getCache(funcMode, memCacheRx(funcMode));
        if (modeCache.value.isValid()) {
            modeInfo m = modeCache.value.value<modeInfo>();
            mem.mode = m.reg;
            mem.filter = m.filter > 0 ? m.filter : 1;
            mem.datamode = m.data == 0xff ? 0 : m.data;
        } else {
            mem.mode = 1; // USB
            mem.filter = 1;
            mem.datamode = 0;
        }
        // Copy VFO A to B fields (no split support)
        mem.frequencyB = mem.frequency;
        mem.modeB = mem.mode;
        mem.filterB = mem.filter;
        mem.datamodeB = mem.datamode;
        mem.tonemodeB = mem.tonemode;
        mem.toneB = mem.tone;
        mem.tsqlB = mem.tsql;
        mem.dtcsB = mem.dtcs;
        mem.dtcspB = mem.dtcsp;
        mem.duplexB = mem.duplex;
        queue->add(priorityImmediate, queueItem(funcMemoryContents, QVariant::fromValue<memoryType>(mem), false, 0));
    }
    else if (type == "renameMemory") {
        // Rewrite an existing channel with a new name. The rest of the
        // contents come from the server's cached copy of the channel, so
        // tone / duplex / split written from the rig's front panel survive.
        if (!queue || !rigCaps) return;
        int ch = cmd["channel"].toInt();
        int group = cmd.contains("group") ? cmd["group"].toInt() : 0;
        if (ch <= 0 && !(ch == 0 && rigCaps->memStart == 0)) return;
        if (!memoryContentsSupported()) {
            if (!memStore.rename(ch, cmd["name"].toString())) {
                sendMemoryError(client, "Could not rename that memory");
                return;
            }
            QJsonObject msg;
            msg["type"] = "memoryChannel";
            msg["memory"] = localMemoryToJson(memStore.get(ch));
            sendJsonToAll(msg);
            return;
        }
        quint32 key = (quint32(group) << 16) | quint32(ch);
        auto it = memories.find(key);
        if (it == memories.end()) {
            qCWarning(logWebServer) << "renameMemory: channel" << ch << "group" << group << "not cached";
            return;
        }
        memoryType mem = it.value();
        memset(mem.name, ' ', sizeof(mem.name) - 1);
        mem.name[sizeof(mem.name) - 1] = '\0';
        QByteArray nb = cmd["name"].toString().toLatin1().left(int(sizeof(mem.name)) - 1);
        memcpy(mem.name, nb.constData(), size_t(nb.size()));
        mem.del = false;
        memories[key] = mem;
        queue->add(priorityImmediate, queueItem(funcMemoryContents, QVariant::fromValue<memoryType>(mem), false, 0));
        // Let every client refresh the row without a rescan
        QJsonObject memUpdate;
        memUpdate["type"] = "memoryChannel";
        memUpdate["memory"] = memoryToJson(mem);
        sendJsonToAll(memUpdate);
    }
    else if (type == "clearMemory") {
        if (!queue || !rigCaps) return;
        int ch = cmd["channel"].toInt();
        int group = cmd.contains("group") ? cmd["group"].toInt() : 0;
        if (ch <= 0) return;
        if (!memoryContentsSupported()) {
            memStore.remove(ch);
            QJsonObject msg;
            msg["type"] = "memoryChannel";
            QJsonObject m;
            m["channel"] = ch;
            m["group"] = 0;
            m["del"] = true;
            m["local"] = true;
            msg["memory"] = m;
            sendJsonToAll(msg);
            qCInfo(logWebServer) << "clearMemory (local): channel=" << ch;
            return;
        }
        // Write a deleted/empty memory via funcMemoryContents (same path as writeMemory)
        memoryType mem;
        mem.channel = ch;
        mem.group = group;
        mem.del = true;
        mem.split = 0;
        mem.skip = 0;
        mem.scan = 0;
        memset(mem.name, 0, sizeof(mem.name));
        memset(mem.UR, 0, sizeof(mem.UR));
        memset(mem.URB, 0, sizeof(mem.URB));
        memset(mem.R1, 0, sizeof(mem.R1));
        memset(mem.R2, 0, sizeof(mem.R2));
        memset(mem.R1B, 0, sizeof(mem.R1B));
        memset(mem.R2B, 0, sizeof(mem.R2B));
        qCInfo(logWebServer) << "clearMemory: channel=" << ch << "group=" << group;
        queue->add(priorityImmediate, queueItem(funcMemoryContents, QVariant::fromValue<memoryType>(mem), false, 0));
        quint32 key = (quint32(group) << 16) | ch;
        memories.remove(key);
    }
    else if (type == "setFreeDV") {
        bool enable = cmd["enabled"].toBool();
        QString modeName = cmd["mode"].toString();
        if (enable && audioConfigured) {
            // FreeDV/RADE rides on SSB. If the user is parked on a mode that
            // isn't USB/LSB (e.g. CW/RTTY/FM left over from a previous session),
            // force to the right sideband for the current frequency — USB on
            // bands >= 10 MHz, LSB below. This matches HF ham convention.
            if (queue) {
                vfoCommandType t = queue->getVfoCommand(vfoA, 0, true);
                cacheItem modeCache = operatingModeCache(t);
                cacheItem freqCache = operatingFreqCache(t);
                if (modeCache.value.isValid()) {
                    modeInfo cur = modeCache.value.value<modeInfo>();
                    if (cur.mk != modeUSB && cur.mk != modeLSB) {
                        quint64 hz = 0;
                        if (freqCache.value.isValid())
                            hz = freqCache.value.value<freqt>().Hz;
                        QString forced = (hz >= 10000000ULL) ? QStringLiteral("USB")
                                                             : QStringLiteral("LSB");
                        modeInfo m = stringToMode(forced);
                        m.filter = cur.filter;
                        qCInfo(logWebServer) << "FreeDV enable: forcing mode from"
                                             << modeToString(cur) << "to" << forced
                                             << "at" << (double)hz/1e6 << "MHz";
                        queue->addUnique(priorityImmediate,
                                         queueItem(t.modeFunc,
                                                   QVariant::fromValue<modeInfo>(m),
                                                   false, 0));
                    }
                }
            }
            const DvMode *want = Dv::find(modeName);
            if (want && dvModem) {
                // Under its table name: "RADE", which pages loaded before
                // the upgrade and old links still send, is RADE V2 now.
                freedvModeName = QString::fromLatin1(want->id);
                freedvEnabled = true;
                freedvSync = false;
                freedvSNR = 0.0f;
                freedvFreqOffset = 0.0f;
                freedvMistune = 0;
                // From one mode straight to another: the station the old
                // one heard goes from the pages with it.
                if (dvCallsignClearTimer) dvCallsignClearTimer->stop();
                if (!dvRxCallsign.isEmpty()) setDvRxStation(QString(), QString());
                dvRxGrid.clear();
                QMetaObject::invokeMethod(dvModem, "setTxId", Qt::QueuedConnection,
                                          Q_ARG(QString, onAirCall()), Q_ARG(QString, reporterGrid));
                emit setupDv(freedvModeName, rigSampleRate);
                qInfo().noquote() << "Web: digital voice on, mode" << want->label;
            } else if (!want) {
                qInfo().noquote() << "Web: setFreeDV for a mode this build does not have:" << modeName;
            }
            // The FreeDV Reporter follows the mode: connected in one it knows,
            // gone in any other (a switch from RADE V2 to a mode of another
            // service must take the station off its map).
            if (freedvReporter && reporterEnabled) {
                if (dvOnFreedvReporter()) {
                    freedvReporter->connectToService();
                } else {
                    freedvReporter->disconnectFromService();
                }
            }
            // Even without a connect, flip "waiting" → "connecting" / "connected"
            // (or back the other way for disable) for the UI right away.
            notifyFreedvReporterStatus();
            hamdvFollowMode();
        } else {
            disableFreeDV();
        }
        sendJsonToAll(dvStatusJson());
    }
    else if (type == "setDvReceiver") {
        setDvReceiver(cmd["value"].toString());
    }
    else if (type == "setFreeDVMonitor") {
        freedvMonitor = cmd["value"].toBool();
    }
    else if (type == "packetEnable") {
        packetEnabled = cmd["value"].toBool();
        if (dwProc) {
            QMetaObject::invokeMethod(dwProc, "setEnabled", Qt::QueuedConnection,
                                      Q_ARG(bool, packetEnabled));
        }
        packetSaveSettings();
        QJsonObject notify;
        notify["type"] = "packetStatus";
        notify["enabled"] = packetEnabled;
        notify["mode"] = packetMode;
        sendJsonToAll(notify);
    }
    else if (type == "packetSetMode") {
        int baud = cmd["value"].toInt(-1);
        if (baud == 300 || baud == 1200 || baud == 9600) {
            // Changing the baud rate invalidates the physical-layer timing
            // any live AX.25 session is calibrated for.  t1v evolves from
            // the observed srt once a session is open; switching 1200→300
            // leaves T1 far too short, so the sender retries long before
            // the peer can even finish TXing an ACK at the new speed.
            // Tear down active sessions so a fresh Connect picks up the
            // new frack/retry values cleanly.
            if (axProc) {
                for (TerminalSession *s : termSessions) {
                    if (s->state == TerminalSession::Connected
                        || s->state == TerminalSession::Connecting) {
                        QByteArray info = QStringLiteral("*** Mode change — link closed").toUtf8();
                        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
                        termAppendScrollback(s, e);
                        termBroadcastData(s->sid, e);
                        s->state = TerminalSession::Disconnecting;
                        termBroadcastSession(s);
                        QMetaObject::invokeMethod(axProc, "disconnectRequest", Qt::QueuedConnection,
                                                  Q_ARG(int, TERM_FIXED_CLIENT),
                                                  Q_ARG(int, s->chan),
                                                  Q_ARG(QString, s->ownCall),
                                                  Q_ARG(QString, s->peerCall),
                                                  Q_ARG(QStringList, s->digis));
                    }
                }
            }

            packetMode = baud;
            if (dwProc) {
                QMetaObject::invokeMethod(dwProc, "setMode", Qt::QueuedConnection,
                                          Q_ARG(int, baud));
            }
            if (axProc) {
                QMetaObject::invokeMethod(axProc, "setLinkParamsForBaud", Qt::QueuedConnection,
                                          Q_ARG(int, baud));
            }
            packetSaveSettings();
            QJsonObject notify;
            notify["type"] = "packetStatus";
            notify["enabled"] = packetEnabled;
            notify["mode"] = packetMode;
            sendJsonToAll(notify);
        }
    }
    else if (type == "packetTx") {
        // {src, dst, info}  required;  path: [ "WIDE1-1", ... ]  optional
        QString src  = cmd["src"].toString().trimmed().toUpper();
        QString dst  = cmd["dst"].toString().trimmed().toUpper();
        QString info = cmd["info"].toString();
        QStringList pathList;
        if (cmd.value("path").isArray()) {
            QJsonArray arr = cmd["path"].toArray();
            for (int i = 0; i < arr.size(); i++) {
                QString p = arr[i].toString().trimmed().toUpper();
                if (!p.isEmpty()) pathList.append(p);
            }
        }
        // The source call of a frame the server builds is the call on the
        // air, like a beacon's and the terminal's.
        if (!src.isEmpty() && onAirDenies(client, type, src)) return;

        QString failReason;
        if (!packetEnabled || !dwProc) {
            failReason = "packet modem not enabled";
        } else if (src.isEmpty() || dst.isEmpty() || info.isEmpty()) {
            failReason = "src, dst, and info are required";
        } else if (!(txAudioConfigured && usbAudioOutput) && !txConverter) {
            // Either USB mode (usbAudioOutput + txAudioConfigured both set
            // by setupUsbAudio) or LAN mode (txConverter set by setupAudio).
            failReason = "TX audio not configured";
        } else if (packetTxBusy || freedvTxActive) {
            failReason = "TX already in progress";
        }

        if (!failReason.isEmpty()) {
            QJsonObject notify;
            notify["type"] = "packetTxFailed";
            notify["reason"] = failReason;
            sendJsonToAll(notify);
        } else {
            QString monitor = src + ">" + dst;
            if (!pathList.isEmpty()) monitor += "," + pathList.join(",");
            monitor += ":" + info;

            // Claim the TX slot now — without this flag, a second packetTx
            // that arrives before the queued encode completes would slip
            // past the "already in progress" guard.  Cleared by the drain
            // timer on completion, or by onPacketTxFailed on error.
            packetTxBusy = true;

            // Key the radio immediately so it's settled by the time the
            // encoded burst arrives via onPacketTxReady.
            queuePacketModInput();
            queue->add(priorityImmediate,
                       queueItem(funcTransceiverStatus,
                                 QVariant::fromValue<bool>(true), false, uchar(0)));
            queue->addUnique(priorityHighest,
                             queueItem(funcALCMeter, true, 0));

            QMetaObject::invokeMethod(dwProc, "transmitFrame", Qt::QueuedConnection,
                                      Q_ARG(QString, monitor));
            onAirAudit("packet");

            QJsonObject notify;
            notify["type"] = "packetTxStarted";
            notify["monitor"] = monitor;
            sendJsonToAll(notify);
            qInfo().noquote() << "Web: Packet TX queued:" << monitor;
        }
    }
    // ---- APRS ----
    else if (type == "aprsRequestSnapshot") {
        if (aprsProc) {
            QJsonObject snap = aprsProc->snapshot();
            sendJsonTo(client, snap);
        }
    }
    else if (type == "aprsClearStations") {
        if (aprsProc) {
            QMetaObject::invokeMethod(aprsProc, "clearStations", Qt::QueuedConnection);
        }
    }
    else if (type == "aprsTxBeacon") {
        // {src, lat, lon, symTable, symCode, comment, path?: ["WIDE1-1",...]}
        QString src      = cmd["src"].toString().trimmed().toUpper();
        if (!src.isEmpty() && onAirDenies(client, type, src)) return;
        if (!aprsProc) return;
        double  lat      = cmd["lat"].toDouble();
        double  lon      = cmd["lon"].toDouble();
        QString symTable = cmd.value("symTable").toString();
        QString symCode  = cmd.value("symCode").toString();
        QString comment  = cmd.value("comment").toString();
        QStringList path;
        if (cmd.value("path").isArray()) {
            QJsonArray arr = cmd["path"].toArray();
            for (int i = 0; i < arr.size(); i++) {
                QString p = arr[i].toString().trimmed().toUpper();
                if (!p.isEmpty()) path.append(p);
            }
        }
        if (src.isEmpty()) {
            QJsonObject notify;
            notify["type"] = "packetTxFailed";
            notify["reason"] = "APRS beacon needs source callsign";
            sendJsonToAll(notify);
            return;
        }
        QChar st = symTable.isEmpty() ? QChar('/') : symTable.at(0);
        QChar sc = symCode.isEmpty()  ? QChar('.') : symCode.at(0);
        onAirAudit("aprs");
        QMetaObject::invokeMethod(aprsProc, "txBeaconNow", Qt::QueuedConnection,
                                  Q_ARG(QString, src),
                                  Q_ARG(double, lat),
                                  Q_ARG(double, lon),
                                  Q_ARG(QChar, st),
                                  Q_ARG(QChar, sc),
                                  Q_ARG(QString, comment),
                                  Q_ARG(QStringList, path));
    }
    else if (type == "aprsBeaconConfig") {
        // {enabled, intervalSec, src, lat, lon, symTable, symCode, comment, path}
        if (!aprsProc) return;
        bool   enabled  = cmd.value("enabled").toBool();
        int    interval = cmd.value("intervalSec").toInt(600);
        QString src     = cmd["src"].toString().trimmed().toUpper();
        double  lat     = cmd["lat"].toDouble();
        double  lon     = cmd["lon"].toDouble();
        QString symTable= cmd.value("symTable").toString();
        QString symCode = cmd.value("symCode").toString();
        QString comment = cmd.value("comment").toString();
        QStringList path;
        if (cmd.value("path").isArray()) {
            QJsonArray arr = cmd["path"].toArray();
            for (int i = 0; i < arr.size(); i++) {
                QString p = arr[i].toString().trimmed().toUpper();
                if (!p.isEmpty()) path.append(p);
            }
        }
        QChar st = symTable.isEmpty() ? QChar('/') : symTable.at(0);
        QChar sc = symCode.isEmpty()  ? QChar('.') : symCode.at(0);
        QMetaObject::invokeMethod(aprsProc, "setBeaconConfig", Qt::QueuedConnection,
                                  Q_ARG(bool, enabled),
                                  Q_ARG(int, interval),
                                  Q_ARG(QString, src),
                                  Q_ARG(double, lat),
                                  Q_ARG(double, lon),
                                  Q_ARG(QChar, st),
                                  Q_ARG(QChar, sc),
                                  Q_ARG(QString, comment),
                                  Q_ARG(QStringList, path));
    }
    // ---- AX.25 connected-mode terminal sessions ----
    else if (type == "termList") {
        QJsonArray sessions;
        for (const TerminalSession *s : termSessions) {
            sessions.append(termSessionToJson(s));
        }
        QJsonObject reply;
        reply["type"] = "termList";
        reply["sessions"] = sessions;
        // termList is per-client; reply only to the requesting socket if we
        // can identify it.  For now broadcast (cheap, idempotent).
        sendJsonToAll(reply);
    }
    else if (type == "termHistory") {
        QString sid = cmd["sid"].toString();
        TerminalSession *s = termSessions.value(sid, nullptr);
        QJsonObject reply;
        reply["type"] = "termHistory";
        reply["sid"] = sid;
        QJsonArray entries;
        if (s) {
            for (const QJsonObject &e : s->scrollback) entries.append(e);
        }
        reply["entries"] = entries;
        sendJsonToAll(reply);
    }
    else if (type == "termConnect") {
        QString own  = cmd["ownCall"].toString().trimmed().toUpper();
        QString peer = cmd["peerCall"].toString().trimmed().toUpper();
        int chan = cmd.value("chan").toInt(0);
        QStringList digis;
        if (cmd.value("digis").isArray()) {
            QJsonArray arr = cmd["digis"].toArray();
            for (int i = 0; i < arr.size(); i++) {
                QString d = arr[i].toString().trimmed().toUpper();
                if (!d.isEmpty()) digis.append(d);
            }
        }
        if (!own.isEmpty() && onAirDenies(client, type, own)) return;
        QString failReason;
        TerminalSession *existing = termFindByEndpoints(chan, own, peer);
        bool callsOk = ax25CallOk(own) && ax25CallOk(peer) && digis.size() <= 8;
        for (const QString &d : qAsConst(digis)) callsOk = callsOk && ax25CallOk(d);
        if (!packetEnabled || !dwProc || !axProc) failReason = "packet modem not enabled";
        else if (own.isEmpty() || peer.isEmpty()) failReason = "ownCall and peerCall are required";
        else if (!callsOk) failReason = "not an AX.25 callsign (letters and digits, six at most, SSID 0-15)";
        else if (existing && existing->state != TerminalSession::Disconnected)
            failReason = "session already in progress";

        if (!failReason.isEmpty()) {
            QJsonObject notify;
            notify["type"] = "termError";
            notify["reason"] = failReason;
            sendJsonToAll(notify);
        } else {
            TerminalSession *s = existing;
            if (!s) {
                s = new TerminalSession();
                s->sid = termMakeSid();
                s->chan = chan;
                s->ownCall = own;
                s->peerCall = peer;
                s->createdMs = QDateTime::currentMSecsSinceEpoch();
                termSessions.insert(s->sid, s);
            }
            s->digis = digis;
            s->state = TerminalSession::Connecting;
            s->lastActivityMs = QDateTime::currentMSecsSinceEpoch();
            // Make sure we'll accept inbound to this own_call too.
            termEnsureRegistered(chan, own);
            {
                QJsonObject e = termScrollbackEntry(QStringLiteral("info"),
                    QString("Connecting to %1...").arg(peer).toUtf8());
                termAppendScrollback(s, e);
                termBroadcastSession(s);
                termBroadcastData(s->sid, e);
            }
            QMetaObject::invokeMethod(axProc, "connectRequest", Qt::QueuedConnection,
                                      Q_ARG(int, TERM_FIXED_CLIENT),
                                      Q_ARG(int, chan),
                                      Q_ARG(QString, own),
                                      Q_ARG(QString, peer),
                                      Q_ARG(QStringList, digis));
            onAirAudit("packet");
            qInfo().noquote() << "Web: termConnect" << s->sid << own << "->" << peer;
        }
    }
    else if (type == "termDisconnect") {
        QString sid = cmd["sid"].toString();
        TerminalSession *s = termSessions.value(sid, nullptr);
        if (s && axProc) {
            bool force = (s->state == TerminalSession::Disconnecting);
            // ax25_link's state_2_awaiting_release handler (dl_disconnect_request
            // with S->state == state_2_awaiting_release) treats a second
            // disconnect as the "impatient application" case: send DM
            // (expedited), stop T1, go straight to state_0_disconnected, and
            // fire server_link_terminated.  So re-issuing the same dlq event
            // here gets us instant tear-down for free.
            s->state = TerminalSession::Disconnecting;
            {
                QJsonObject e = termScrollbackEntry(QStringLiteral("info"),
                    force ? QStringLiteral("Forcing disconnect...").toUtf8()
                          : QStringLiteral("Disconnecting...").toUtf8());
                termAppendScrollback(s, e);
                termBroadcastSession(s);
                termBroadcastData(s->sid, e);
            }
            QMetaObject::invokeMethod(axProc, "disconnectRequest", Qt::QueuedConnection,
                                      Q_ARG(int, TERM_FIXED_CLIENT),
                                      Q_ARG(int, s->chan),
                                      Q_ARG(QString, s->ownCall),
                                      Q_ARG(QString, s->peerCall),
                                      Q_ARG(QStringList, s->digis));
        }
    }
    else if (type == "termSend") {
        QString sid = cmd["sid"].toString();
        QString text = cmd["data"].toString();
        TerminalSession *s = termSessions.value(sid, nullptr);
        if (s && axProc && s->state == TerminalSession::Connected) {
            QByteArray data = text.toUtf8();
            QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                                      Q_ARG(int, TERM_FIXED_CLIENT),
                                      Q_ARG(int, s->chan),
                                      Q_ARG(QString, s->ownCall),
                                      Q_ARG(QString, s->peerCall),
                                      Q_ARG(QStringList, s->digis),
                                      Q_ARG(int, 0xF0),
                                      Q_ARG(QByteArray, data));
            onAirAudit("packet");
            QJsonObject entry = termScrollbackEntry(QStringLiteral("tx"), data);
            termAppendScrollback(s, entry);
            termBroadcastData(s->sid, entry);
        }
    }
    else if (type == "termClose") {
        // Force-remove a session record from the server.  Sends a disconnect
        // first if the link is still up; the resulting linkTerminated will
        // also clean up but this lets a stuck session be wiped immediately.
        QString sid = cmd["sid"].toString();
        TerminalSession *s = termSessions.take(sid);
        if (s) {
            if (axProc && s->state != TerminalSession::Disconnected) {
                QMetaObject::invokeMethod(axProc, "disconnectRequest", Qt::QueuedConnection,
                                          Q_ARG(int, TERM_FIXED_CLIENT),
                                          Q_ARG(int, s->chan),
                                          Q_ARG(QString, s->ownCall),
                                          Q_ARG(QString, s->peerCall),
                                          Q_ARG(QStringList, s->digis));
            }
            QJsonObject notify;
            notify["type"] = "termClose";
            notify["sid"] = sid;
            sendJsonToAll(notify);
            delete s;
        }
    }
    else if (type == "termRegister") {
        // Standalone callsign registration so the server accepts inbound
        // connections without the operator first making an outbound call.
        QString own = cmd["ownCall"].toString().trimmed().toUpper();
        int chan = cmd.value("chan").toInt(0);
        if (!own.isEmpty() && onAirDenies(client, type, own)) return;
        if (!own.isEmpty() && ax25CallOk(own)) termEnsureRegistered(chan, own);
        else if (!own.isEmpty() && client)
            sendJsonTo(client, QJsonObject{{"type", "termError"},
                {"reason", "not an AX.25 callsign (letters and digits, six at most, SSID 0-15)"}});
    }
    else if (type == "termUnregister") {
        QString own = cmd["ownCall"].toString().trimmed().toUpper();
        int chan = cmd.value("chan").toInt(0);
        if (!own.isEmpty() && axProc && termRegisteredOwnCalls.remove(own)) {
            QMetaObject::invokeMethod(axProc, "unregisterCallsign", Qt::QueuedConnection,
                                      Q_ARG(int, TERM_FIXED_CLIENT),
                                      Q_ARG(int, chan),
                                      Q_ARG(QString, own));
        }
    }
    else if (type == "termFileSend") {
        QString sid  = cmd["sid"].toString();
        QString name = cmd["name"].toString();
        QByteArray data = QByteArray::fromBase64(cmd["dataB64"].toString().toLatin1());
        TerminalSession *s = termSessions.value(sid, nullptr);
        if (s && !name.isEmpty() && !data.isEmpty()
            && s->state == TerminalSession::Connected
            && !s->xfer.active) {
            yappSendFile(s, name, data);
            onAirAudit("packet");
        } else {
            QJsonObject notify;
            notify["type"] = "termError";
            notify["reason"] = !s ? "unknown session"
                : (s->xfer.active ? "transfer already in progress"
                                  : "session not connected");
            sendJsonToAll(notify);
        }
    }
    else if (type == "termFileAbort") {
        QString sid = cmd["sid"].toString();
        TerminalSession *s = termSessions.value(sid, nullptr);
        if (s && s->xfer.active) yappAbortSend(s);
    }
    else if (type == "termXferAccept") {
        QString sid = cmd["sid"].toString();
        TerminalSession *s = termSessions.value(sid, nullptr);
        if (s && s->xfer.active && s->xfer.phase == "awaiting_accept") {
            yappSendRR(s);
            s->xfer.phase = QStringLiteral("active");
            onAirAudit("packet");
            qInfo().noquote() << "Web: YAPP accept → RR sent" << s->sid;
        }
    }
    else if (type == "termXferReject") {
        QString sid = cmd["sid"].toString();
        TerminalSession *s = termSessions.value(sid, nullptr);
        if (s && s->xfer.active && s->xfer.phase == "awaiting_accept") {
            yappSendAB(s);
            xferBroadcastEnd(s, /*aborted=*/true);
            QByteArray info = QStringLiteral("*** Rejected").toUtf8();
            QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
            termAppendScrollback(s, e);
            termBroadcastData(s->sid, e);
            s->xfer = XferState{};
            qInfo().noquote() << "Web: YAPP reject → AB sent" << s->sid;
        }
    }
    else if (type == "setReporter") {
        // Only the on/off flags: the station callsign and grid are server
        // state (see applyStationCallsign), not something each browser
        // re-asserts.
        // "enabled" is the legacy field (FreeDV reporter); "freedvEnabled"
        // is the explicit name now that PSK Reporter is also configured here.
        reporterEnabled = cmd.contains("freedvEnabled")
                            ? cmd["freedvEnabled"].toBool()
                            : cmd["enabled"].toBool();
        bool wantPsk = cmd["pskEnabled"].toBool();

        // ---- FreeDV Reporter ----
        if (reporterEnabled) {
            if (!freedvReporter) {
                freedvReporter = new FreeDVReporter(this);
                connect(freedvReporter, &FreeDVReporter::stateChanged,
                        this, &webServer::onReporterStateChanged);
            }
            seedDvReporter(freedvReporter);

            // Only connect while a mode the FreeDV Reporter knows is on
            if (dvOnFreedvReporter()) {
                freedvReporter->updateTx(dvReporterMode(), false);
                freedvReporter->connectToService();
            }
        } else {
            if (freedvReporter)
                freedvReporter->disconnectFromService();
        }

        // ---- hamdv.rfcake.com (Mondrian, NORA, PACE) ----
        // A switch of its own: that map is public, and the FreeDV Reporter
        // being on is not the operator's word for it.
        const bool wantHamdv = cmd["hamdvEnabled"].toBool();
        if (wantHamdv != hamdvReporterEnabled)
            qInfo().noquote() << "Web: reporting to hamdv.rfcake.com" << (wantHamdv ? "on" : "off");
        hamdvReporterEnabled = wantHamdv;
        if (hamdvReporterEnabled) {
            if (!hamdvReporter) {
                hamdvReporter = new FreeDVReporter(FreeDVReporter::hamdv(), this);
                connect(hamdvReporter, &FreeDVReporter::stateChanged,
                        this, &webServer::onHamdvReporterStateChanged);
            }
            seedDvReporter(hamdvReporter);
        }
        hamdvFollowMode();

        // ---- PSK Reporter (FT8/FT4) ----
        pskReporterEnabled = wantPsk;
        if (pskReporterEnabled) {
            if (!pskReporter) {
                pskReporter = new PskReporter(this);
                connect(pskReporter, &PskReporter::stateChanged,
                        this, &webServer::onPskReporterStateChanged);
            }
            pskReporter->setStation(onAirCall(), reporterGrid);

            if (queue) {
                vfoCommandType t = queue->getVfoCommand(vfoA, 0, false);
                cacheItem freqCache = queue->getCache(t.freqFunc, 0);
                if (freqCache.value.isValid()) {
                    freqt f = freqCache.value.value<freqt>();
                    if (f.Hz > 0) pskReporter->updateFrequency(f.Hz);
                }
            }

            // Connect only if a digital mode panel (FT8/FT4) is currently active.
            if (digiActive) {
                pskReporter->updateTx(digiMode, false);
                pskReporter->connectToService();
            }
        } else {
            if (pskReporter)
                pskReporter->disconnectFromService();
        }

        // The station ID the digital voice modes send
        if (dvModem)
            QMetaObject::invokeMethod(dvModem, "setTxId", Qt::QueuedConnection,
                                      Q_ARG(QString, onAirCall()), Q_ARG(QString, reporterGrid));

        notifyFreedvReporterStatus();
        notifyPskReporterStatus();
    }
    else if (type == "setStationCallsign") {
        // A browser changed the station callsign (or grid) in one of its
        // panels.  Persist it and push it to every other browser; an empty
        // grid leaves the stored one alone (a panel without the grid input
        // in view sends none).
        applyStationCallsign(cmd["callsign"].toString(), cmd["grid"].toString(), true);
    }
    else if (type == "setCWMacros") {
        // A browser edited a CW macro: the whole set comes back and
        // replaces the server's (persisted, pushed to every browser).
        applyCwMacros(cmd["macros"].toObject(), cmd["labels"], "browser");
    }
    else if (type == "setContestKeyer") {
        // A browser edited the contest keyer (a message, the exchange, the
        // next serial after a logged QSO, an option): the object merges
        // over the server's set, is persisted and pushed to every browser.
        applyContestKeyer(cmd["keyer"].toObject(), "browser");
    }
    else if (type == "setDigiActive") {
        // Browser opens / closes the FT8/FT4 panel.  PSK Reporter only
        // connects while a digital mode is actually being decoded.
        digiActive = cmd["active"].toBool();
        QString m = cmd["mode"].toString().toUpper();
        if (m == "FT8" || m == "FT4") digiMode = m;

        if (pskReporter && pskReporterEnabled) {
            if (digiActive) {
                pskReporter->updateTx(digiMode, false);
                pskReporter->connectToService();
            } else {
                // Flush whatever's queued before going dormant.
                pskReporter->disconnectFromService();
            }
        }
        // Even if no reporter object exists yet, the displayed state can flip
        // between "waiting" and "disconnected" based on digiActive — refresh.
        notifyPskReporterStatus();
    }
    else if (type == "reportDigiSpot") {
        // Browser-side FT8/FT4 decode → forward to PSK Reporter.  The browser
        // computes the on-air RF frequency (rig dial + audio offset) so the
        // backend doesn't need to know the rig's USB/LSB sense.
        // Shared Station: a spot goes out under the station's name, so it
        // is taken from an account, not from a visitor without a login
        // (dropped without a word: the page sends one per decode).
        if (client && sharedMode_ && !wsInfo.value(client).who.authenticated) return;
        if (pskReporter && pskReporterEnabled && digiActive) {
            QString call = cmd["callsign"].toString().toUpper().trimmed();
            QString grid = cmd["grid"].toString().toUpper().trimmed();
            QString mode = cmd["mode"].toString().toUpper().trimmed();
            if (mode != "FT8" && mode != "FT4") mode = digiMode;
            int snr = cmd["snr"].toInt();
            quint64 freqHz = jsonHz(cmd["freq"]);
            if (freqHz > 0) pskReporter->updateFrequency(freqHz);
            pskReporter->updateRxSpotWithGrid(call, grid, mode, snr);
        }
        if (wsjtxEnabled_ && wsjtxDecodes_) wsjtxSendDecode(cmd);
    }
    else {
        qWarning() << "Web: Unknown command:" << type;
        QJsonObject err;
        err["type"] = "error";
        err["message"] = QString("Unknown command: %1").arg(type);
        sendJsonTo(client, err);
    }
}

// buildInfoJson() for a REST caller: on a shared station the path of the
// logbook file is for an admin.
QJsonObject webServer::restInfoJson() const
{
    QJsonObject info = buildInfoJson();
    if (sharedMode_ && !(restPrincipal_ && restPrincipal_->role == Access::Role::Admin)) info.remove("logbookPath");
    if (!contestSees(restPrincipal_)) {
        info["contestSessions"] = QJsonArray();
        info["contestActive"] = QString();
    }
    return info;
}

QJsonObject webServer::buildInfoJson() const
{
    QJsonObject info;
    // Where the station log lives, so scripts (and the test suite on any
    // platform) can find the file without guessing the data directory.
    info["logbookPath"] = logbook_.path();
    info["logbookPersistent"] = logbookPersistent_;
    info["stationCallsign"] = onAirCall();
    info["stationGrid"] = reporterGrid;
    addOnAirInfo(info);
    info["cwMacros"] = cwMacrosJson();
    info["cwMacroLabels"] = cwMacroLabelsJson();
    info["contestKeyer"] = contestKeyerJson();
    info["contestClips"] = contestClipsIndex();
    {
        const QJsonObject cs = contestSessionsJson();
        info["contestSessions"] = cs.value("sessions");
        info["contestActive"] = cs.value("active");
    }
    info["version"] = QString(wfwebVersion());
    // Instance tag from --name; empty means "show the rig model".
    info["name"] = instanceName_;

    // The digital voice modes do not depend on the rig, so the list is
    // sent whether or not rigCaps is populated yet.
    info["freedvModes"] = QJsonArray::fromStringList(Dv::ids());
    info["dvReceiver"] = dvReceiver_;

    info["isLan"] = lanMode;
    info["lanConnected"] = lanConnected;

    if (rigCaps) {
        info["connected"] = true;
        info["model"] = rigCaps->modelName;
        info["manufacturer"] = manufacturerName(rigCaps->manufacturer);
        info["hasTransmit"] = rigCaps->hasTransmit;
        info["hasSpectrum"] = rigCaps->hasSpectrum;
        info["spectLenMax"] = rigCaps->spectLenMax;
        info["spectAmpMax"] = rigCaps->spectAmpMax;

        QJsonArray modes;
        for (const modeInfo &mi : rigCaps->modes) {
            modes.append(mi.name);
        }
        info["modes"] = modes;
        info["audioAvailable"] = audioConfigured;
        if (audioConfigured) {
            info["audioSampleRate"] = (int)rigSampleRate;
        }
        info["txAudioAvailable"] = txAudioConfigured;
        info["rigAudioInputName"] = rigCaptureDeviceName;
        info["hasFilterSettings"] = rigCaps->commands.contains(funcPBTInner);
        info["hasPowerControl"] = rigCaps->commands.contains(funcPowerControl);
        info["powerOnNeedsRemoteJack"] = powerOnNeedsRemoteJack(rigCaps);
        info["hasMainSub"] = rigCaps->hasCommand29;
        // Repeater duplex: only the rigs whose .rig declares the offset
        // command (IC-705/9700/905/785x) can shift the TX frequency, so the
        // DUP tile follows that capability rather than a model list.
        info["hasDuplex"] = rigCaps->commands.contains(funcSendFreqOffset);
        // Antenna tuner (see receiveRigCaps): tuner-less rigs (IC-9700/905,
        // the receivers, the older HF rigs) never declare the ATU command.
        // The IC-705 declares it for the optional AH-705 and refuses the
        // status read without one — tunerRejected tracks that.
        info["hasTuner"] = rigCaps->commands.contains(funcTunerStatus) && !tunerRejected;
        info["hasBreakIn"] = rigCaps->commands.contains(funcBreakIn);
        info["hasCompressor"] = rigCaps->commands.contains(funcCompressor);
        info["hasCompLevel"] = rigCaps->commands.contains(funcCompressorLevel);
        info["hasTxBandwidth"] = rigCaps->commands.contains(funcSSBTXBandwidth);
        addAgcCaps(info);
        addToneCaps(info);
        addBandCaps(info);
        addTxMeterCaps(info);
        if (!rigCaps->scopeCenterSpans.empty()) {
            QJsonArray spans;
            for (const centerSpanData &s : rigCaps->scopeCenterSpans) {
                QJsonObject span;
                span["reg"] = s.reg;
                span["name"] = s.name;
                span["freq"] = (int)s.freq;
                spans.append(span);
            }
            info["spans"] = spans;
        }
        if (!rigCaps->scopeModes.empty()) {
            // The rig's scope modes (Center / Fixed / Scroll-C / Scroll-F) as the
            // rig file lists them; the browser picks which keys to show.
            QJsonArray scopeModes;
            for (const genericType &m : rigCaps->scopeModes) {
                if (m.num > 3) continue;
                QJsonObject sm;
                sm["num"] = (int)m.num;
                sm["name"] = m.name;
                scopeModes.append(sm);
            }
            info["scopeModes"] = scopeModes;
        }
        // The browser may set the Fixed-mode window (setScopeEdges) only when the
        // rig file carries the 0x27 0x1E range table and both edge commands.
        info["scopeFixedEdges"] = !rigCaps->scopeEdgeRanges.empty() &&
            rigCaps->commands.contains(funcScopeFixedEdgeFreq) && rigCaps->commands.contains(funcScopeEdge);
        if (!rigCaps->preamps.empty()) {
            QJsonArray preamps;
            for (const genericType &p : rigCaps->preamps) {
                QJsonObject po;
                po["num"] = p.num;
                po["name"] = p.name;
                // Band-limited entries (IC-705: PREAMP 2 is HF/50 MHz only).
                // Absent = valid across the rig's whole coverage.
                if (p.minFreq) po["minFreq"] = double(p.minFreq);
                if (p.maxFreq) po["maxFreq"] = double(p.maxFreq);
                preamps.append(po);
            }
            info["preamps"] = preamps;
        }
        if (!rigCaps->attenuators.empty()) {
            QJsonArray attenuators;
            for (const genericType &a : rigCaps->attenuators) {
                QJsonObject ao;
                ao["num"] = a.num;
                ao["name"] = a.name;
                // Band-limited entries (IC-705: the attenuator is HF/50 MHz only).
                // Absent = valid across the rig's whole coverage.
                if (a.minFreq) ao["minFreq"] = double(a.minFreq);
                if (a.maxFreq) ao["maxFreq"] = double(a.maxFreq);
                attenuators.append(ao);
            }
            info["attenuators"] = attenuators;
        }
        if (!rigCaps->antennas.empty()) {
            QJsonArray antennas;
            for (const genericType &a : rigCaps->antennas) {
                QJsonObject ao;
                ao["num"] = a.num;
                ao["name"] = a.name;
                antennas.append(ao);
            }
            info["antennas"] = antennas;
            info["hasRxAnt"] = rigCaps->commands.contains(funcRXAntenna);
        }
        if (!rigCaps->filters.empty()) {
            QJsonArray filters;
            for (const filterType &f : rigCaps->filters) {
                QJsonObject fo;
                fo["num"] = f.num;
                fo["name"] = f.name;
                filters.append(fo);
            }
            info["filters"] = filters;
        }
        info["memGroups"] = rigCaps->memGroups;
        info["memStart"] = rigCaps->memStart;
        info["hasMemoryMode"] = rigCaps->commands.contains(funcMemoryMode)
                             && memoryContentsSupported();
        info["memoriesLocal"] = !memoryContentsSupported();
    } else {
        info["connected"] = false;
    }
    return info;
}

void webServer::onRigCtlPtt(bool on)
{
    // Funnel rigctld PTT through the same setPTT branch that WebSocket
    // clients use. handleCommand() does not dereference the QWebSocket*
    // for setPTT, so passing nullptr is safe and avoids broadcasting a
    // synthetic client object.
    QJsonObject cmd;
    cmd["cmd"] = "setPTT";
    cmd["value"] = on;
    handleCommand(nullptr, cmd);
}

// rigctld's send_morse.  The rig's keyer transmits it with no key for
// setPTT to refuse: under a shared station's TX inhibit (or on a band
// nobody transmits on) it is dropped here, and what goes out is a 'tx'
// line in the audit log, one a minute.  An empty text is stop_morse.
void webServer::onRigCtlCw(QString text)
{
    if (!queue || !rigCaps || !rigCaps->commands.contains(funcSendCW)) return;
    if (!text.isEmpty()) {
        const QString blocked = txBlockedReason();   // empty without --shared
        if (!blocked.isEmpty()) {
            qInfo().noquote() << "Web: rigctld CW refused," << blocked;
            return;
        }
        auditOnAir(QStringLiteral("cw"), QStringLiteral("rigctld@127.0.0.1"));
    }
    queue->add(priorityImmediate, queueItem(funcSendCW, QVariant::fromValue<QString>(text)));
}

// rigctld's set_powerstat: the same setPower branch as the page's power
// button (servermain::powerRigOn / powerRigOff).
void webServer::onRigCtlPower(bool on)
{
    QJsonObject cmd;
    cmd["cmd"] = "setPower";
    cmd["value"] = on;
    handleCommand(nullptr, cmd);
}

void webServer::sendCurrentState(QWebSocket *client)
{
    QJsonObject info = buildInfoJson();
    info["type"] = "rigInfo";
    if (!audioConfigured && !audioErrorReason.isEmpty()) {
        info["audioError"] = audioErrorReason;
    }
    info["remoteLogEnabled"] = wsjtxEnabled_;
    info["remoteLogTarget"] = wsjtxTarget_;
    info["remoteLogDecodes"] = wsjtxDecodes_;
    info["logbookPath"] = logbook_.path();
    // Where the server keeps its files and where it sends its log is the
    // admin's to know, not every visitor's.
    if (sharedMode_ && clientRole(client) != Access::Role::Admin) {
        info.remove("logbookPath");
        info.remove("remoteLogTarget");
    }
    const AccessPrincipal *viewer = nullptr;
    if (sharedMode_) {
        const auto wi = wsInfo.constFind(client);
        if (wi != wsInfo.constEnd()) viewer = &wi->who;
    }
    if (!contestSees(viewer)) {
        info["contestSessions"] = QJsonArray();
        info["contestActive"] = QString();
    }
    const QJsonObject summary = logbookSummary(viewer);
    info["logbookCount"] = summary.value("count");
    info["logbookPersistent"] = logbookPersistent_;
    // The browser adopts these on connect instead of pushing its own copy.
    info["stationCallsign"] = onAirCall();
    info["stationGrid"] = reporterGrid;
    addOnAirInfo(info);
    sendJsonTo(client, info);
    // The log itself is paged over REST; this only tells the browser to fetch page 1.
    sendJsonTo(client, summary);

    // Send current status
    if (rigCaps) {
        sendJsonTo(client, buildStatusJson());
    }

    // APRS station database — push the full set so the panel renders
    // immediately on reload instead of waiting for the next beacon to
    // arrive over the air.
    if (aprsProc) {
        sendJsonTo(client, aprsProc->snapshot());
    }
}

// Operating freq / mode with the memory-mode fallbacks (#138); the chain
// lives in cachingQueue so rigctld reads the same values as the web status.
cacheItem webServer::operatingFreqCache(const vfoCommandType &t)
{
    return queue ? queue->operatingFreqCache(t) : cacheItem();
}

cacheItem webServer::operatingModeCache(const vfoCommandType &t)
{
    return queue ? queue->operatingModeCache(t) : cacheItem();
}

QJsonObject webServer::buildStatusJson()
{
    QJsonObject status;
    status["type"] = "status";
    // SPA fingerprint — lets a tab that survived a server upgrade (the
    // WebSocket auto-reconnects) notice the mismatch and reload itself.
    if (!spaBuildId.isEmpty())
        status["buildId"] = spaBuildId;

    vfoCommandType t = queue->getVfoCommand(vfoA, 0, false);

    // Frequency - keep current VFO frequency for backwards compat. The key is
    // always present: null before the first reply and while the rig has no
    // frequency to report (blank memory channel), never a bogus number.
    cacheItem freqCache = operatingFreqCache(t);
    status["frequency"] = freqCache.value.isValid()
                        ? freqJson(freqCache.value.value<freqt>())
                        : QJsonValue(QJsonValue::Null);

    // VFO A and VFO B frequencies (send both).
    // On cmd29 rigs (IC-7610 etc) the two VFOs are Main (rx=0) and Sub (rx=1),
    // both accessed via funcFreq with different receiver indices. On A/B rigs
    // (IC-7300 etc) funcSelectedFreq/funcUnselectedFreq are keyed by which
    // VFO is currently selected on the radio, NOT by the literal A/B labels —
    // so we have to consult rigState.vfo to map them back to A/B.
    // In memory mode those caches hold the recalled channel (both of them on
    // an IC-7300), so the VFO slots are left alone: the browser keeps the
    // values from before the recall and shows "frequency" instead (#108).
    bool cmd29 = rigCaps && rigCaps->hasCommand29;
    bool inMem = (queue->getState().vfo == vfoMem);
    if (cmd29) {
        vfoCommandType tA = queue->getVfoCommand(vfoA, 0, false);
        cacheItem freqCacheA = queue->getCache(tA.freqFunc, 0);
        if (freqCacheA.value.isValid() && !inMem) {
            status["vfoAFrequency"] = freqJson(freqCacheA.value.value<freqt>());
        }
        vfoCommandType tB = queue->getVfoCommand(vfoB, 1, false);
        cacheItem freqCacheB = queue->getCache(tB.freqFunc, 1);
        if (freqCacheB.value.isValid() && !inMem) {
            status["vfoBFrequency"] = freqJson(freqCacheB.value.value<freqt>());
        }
        status["selectedVfo"] = (queue->getState().vfo == vfoMem) ? "MEM"
                              : (queue->getState().vfo == vfoSub) ? "B" : "A";
    } else {
        bool bSelected = (queue->getState().vfo == vfoB);
        cacheItem selCache = queue->getCache(funcSelectedFreq, 0);
        cacheItem unselCache = queue->getCache(funcUnselectedFreq, 0);
        if (!selCache.value.isValid()) selCache = freqCache; // fall back to plain funcFreq
        if (selCache.value.isValid() && !inMem) {
            status[bSelected ? "vfoBFrequency" : "vfoAFrequency"] = freqJson(selCache.value.value<freqt>());
        }
        if (unselCache.value.isValid() && !inMem) {
            status[bSelected ? "vfoAFrequency" : "vfoBFrequency"] = freqJson(unselCache.value.value<freqt>());
        }
        status["selectedVfo"] = (queue->getState().vfo == vfoMem) ? "MEM"
                              : bSelected ? "B" : "A";
    }

    // Current memory channel number (for the browser's MEM tile) — last
    // channel select seen, from whichever select command this rig uses.
    if (queue->getState().vfo == vfoMem) {
        cacheItem memCh = queue->getCache(funcMemoryMode, 0);
        if (!memCh.value.isValid()) memCh = queue->getCache(funcMemorySelect, 0);
        bool ok = false;
        int ch = memCh.value.toInt(&ok);
        if (ok) status["memChannel"] = ch;
    }

    // Mode - same contract as frequency: keys always present, null when unknown.
    cacheItem modeCache = operatingModeCache(t);
    if (modeCache.value.isValid()) {
        modeInfo m = modeCache.value.value<modeInfo>();
        status["mode"] = modeJson(m);
        status["filter"] = filterJson(m);
    } else {
        status["mode"] = QJsonValue(QJsonValue::Null);
        status["filter"] = QJsonValue(QJsonValue::Null);
    }

    // S-Meter
    cacheItem smeter = queue->getCache(funcSMeter, 0);
    if (smeter.value.isValid()) {
        status["sMeter"] = smeter.value.toDouble();
    }

    // Power meter
    cacheItem power = queue->getCache(funcPowerMeter, 0);
    if (power.value.isValid()) {
        status["powerMeter"] = power.value.toDouble();
    }

    // SWR
    cacheItem swr = queue->getCache(funcSWRMeter, 0);
    if (swr.value.isValid()) {
        status["swrMeter"] = swr.value.toDouble();
    }

    // ALC
    cacheItem alc = queue->getCache(funcALCMeter, 0);
    if (alc.value.isValid()) {
        status["alcMeter"] = alc.value.toDouble();
    }

    // Switchable second TX bar (Comp / Vd / Id) — only one is ever polled.
    addTxMeterReadings(status);

    // TX status
    cacheItem txStatus = queue->getCache(funcTransceiverStatus, 0);
    if (txStatus.value.isValid()) {
        status["transmitting"] = txStatus.value.toBool();
    }

    // Power state (on/off)
    cacheItem powerState = queue->getCache(funcPowerControl, 0);
    if (powerState.value.isValid()) {
        rigPoweredOn = powerState.value.toBool();
    }
    status["powerState"] = rigPoweredOn;

    status["isLan"] = lanMode;
    status["lanConnected"] = lanConnected;

    // Digital voice
    status["freedv"] = freedvEnabled;
    status["dvReceiver"] = dvReceiver_;
    if (freedvEnabled) {
        status["freedvMode"] = freedvModeName;
        addDvStatus(status);
        status["freedvIdSent"] = freedvIdSent;
        if (!dvRxCallsign.isEmpty()) {
            status["radeCallsign"] = dvRxCallsign;
            status["radeGrid"] = dvRxGrid;
        }
    }

    // Reporter
    status["reporterEnabled"] = reporterEnabled;
    static const char *reporterStateNames[] = {"disconnected", "connecting", "connected", "error"};
    if (freedvReporter) {
        int s = static_cast<int>(freedvReporter->state());
        status["reporterState"] = QString(reporterStateNames[qBound(0, s, 3)]);
    }
    status["hamdvReporterEnabled"] = hamdvReporterEnabled;
    status["hamdvReporterState"] = reporterDisplayState(
        hamdvReporter ? hamdvReporter->state() : SpotReporter::Disconnected,
        hamdvReporterEnabled, dvOnHamdv());
    status["pskReporterEnabled"] = pskReporterEnabled;
    if (pskReporter) {
        int s = static_cast<int>(pskReporter->state());
        status["pskReporterState"] = QString(reporterStateNames[qBound(0, s, 3)]);
    }

    // AF Gain
    cacheItem afGain = queue->getCache(funcAfGain, 0);
    if (afGain.value.isValid()) {
        status["afGain"] = afGain.value.toInt();
    }

    // RF Gain
    cacheItem rfGain = queue->getCache(funcRfGain, 0);
    if (rfGain.value.isValid()) {
        status["rfGain"] = rfGain.value.toInt();
    }

    // RF Power
    cacheItem rfPower = queue->getCache(funcRFPower, 0);
    if (rfPower.value.isValid()) {
        status["rfPower"] = rfPower.value.toInt();
    }

    // Squelch
    cacheItem squelch = queue->getCache(funcSquelch, 0);
    if (squelch.value.isValid()) {
        status["squelch"] = squelch.value.toInt();
    }

    // Mic Gain
    cacheItem micGain = queue->getCache(micLevelFunc(), 0);
    if (micGain.value.isValid()) {
        status["micGain"] = micGain.value.toInt();
    }
    status["micInput"] = micLevelFunc() == funcLANModLevel ? "LAN" : "USB";

    // Split
    cacheItem split = queue->getCache(funcSplitStatus, 0);
    if (split.value.isValid()) {
        status["split"] = split.value.toBool();
    }

    // Repeater duplex direction and offset. getCache() re-requests anything
    // stale, so only ask on rigs that actually have the command — otherwise
    // every status tick burns an immediate queue slot the rig will reject.
    cacheItem duplex = queue->getCache(funcDuplexMode, 0);
    if (duplex.value.isValid()) {
        status["duplex"] = duplexModeName(duplex.value.value<duplexMode_t>());
    }
    if (rigCaps && rigCaps->commands.contains(funcReadFreqOffset)) {
        cacheItem dupOffset = queue->getCache(funcReadFreqOffset, 0);
        if (dupOffset.value.isValid()) {
            status["duplexOffset"] = (double)dupOffset.value.value<freqt>().Hz;
        }
    }

    // Repeater access tone (TONE / TSQL / DTCS)
    addToneStatus(status);

    // Monitor
    cacheItem mon = queue->getCache(funcMonitor, 0);
    if (mon.value.isValid()) status["monitor"] = mon.value.toBool();
    cacheItem monGain = queue->getCache(funcMonitorGain, 0);
    if (monGain.value.isValid()) status["monitorGain"] = monGain.value.toInt();

    // Speech compressor (FUNC COMP tile) and its level (GAIN COMP row).
    // Only asked on rigs that have them: getCache() re-requests a miss.
    if (rigCaps && rigCaps->commands.contains(funcCompressor)) {
        cacheItem comp = queue->getCache(funcCompressor, 0);
        if (comp.value.isValid()) status["compressor"] = comp.value.toBool();
    }
    if (rigCaps && rigCaps->commands.contains(funcCompressorLevel)) {
        cacheItem compLevel = queue->getCache(funcCompressorLevel, 0);
        if (compLevel.value.isValid()) status["compLevel"] = compLevel.value.toInt();
    }

    // AGC (FUNC AGC tile): the rig's value, named by rigInfo's agcModes.
    if (hasAgc()) {
        cacheItem agc = queue->getCache(funcAGC, 0);
        if (agc.value.isValid()) status["agc"] = agc.value.toInt();
    }

    // SSB transmit filter (FUNC TBW tile): 0 WIDE / 1 MID / 2 NAR. The rig
    // only has it in SSB, so it is only asked for there; getCache() is what
    // keeps it fresh (the rig's own TBW key is not announced).
    if (rigCaps && rigCaps->commands.contains(funcSSBTXBandwidth)) {
        rigMode_t mk = modeUnknown;
        cacheItem m = operatingModeCache(queue->getVfoCommand(vfoA, 0, false));
        if (m.value.isValid()) mk = m.value.value<modeInfo>().mk;
        if (mk == modeUSB || mk == modeLSB) {
            cacheItem tbw = queue->getCache(funcSSBTXBandwidth, 0);
            if (tbw.value.isValid()) status["txBandwidth"] = tbw.value.toInt();
        }
    }

    // Tuner (0=off, 1=on, 2=tuning)
    cacheItem tuner = queue->getCache(funcTunerStatus, 0);
    if (tuner.value.isValid()) status["tuner"] = tuner.value.toInt();

    // Preamp
    cacheItem preamp = queue->getCache(funcPreamp, 0);
    if (preamp.value.isValid()) status["preamp"] = preamp.value.toInt();

    // Attenuator. Without it a page that connects with ATT already on reads
    // OFF, and its P.AMP/ATT button keeps asking for the ATT the rig already
    // has: nothing changes, no update comes back, the button looks dead.
    cacheItem att = queue->getCache(funcAttenuator, 0);
    if (att.value.isValid()) status["attenuator"] = att.value.toInt();

    // Antenna selector (+ RX antenna flag) — only cached on rigs that have one
    cacheItem antCache = queue->getCache(funcAntenna, 0);
    if (antCache.value.isValid() && !strcmp(antCache.value.typeName(), "antennaInfo")) {
        antennaInfo ant = antCache.value.value<antennaInfo>();
        status["antenna"] = ant.antenna;
        status["rxAntenna"] = ant.rx;
    }

    // Auto Notch
    cacheItem anf = queue->getCache(funcAutoNotch, 0);
    if (anf.value.isValid()) status["autoNotch"] = anf.value.toBool();

    // Noise Blanker
    cacheItem nb = queue->getCache(funcNoiseBlanker, 0);
    if (nb.value.isValid()) status["nb"] = nb.value.toBool();

    // CW break-in: 0 = OFF, 1 = SEMI, 2 = FULL. Only asked of rigs that have
    // it, since getCache() requests a missing value from the rig.
    if (rigCaps && rigCaps->commands.contains(funcBreakIn)) {
        cacheItem bk = queue->getCache(funcBreakIn, 0);
        if (bk.value.isValid()) status["breakIn"] = bk.value.toInt();
    }

    // Noise Reduction
    cacheItem nr = queue->getCache(funcNoiseReduction, 0);
    if (nr.value.isValid()) status["nr"] = nr.value.toBool();

    // IF Filter Width
    cacheItem fw = queue->getCache(funcFilterWidth, 0);
    if (fw.value.isValid()) status["filterWidth"] = fw.value.toInt();

    // PBT Inner/Outer
    cacheItem pbtIn = queue->getCache(funcPBTInner, 0);
    if (pbtIn.value.isValid()) status["pbtInner"] = pbtIn.value.toInt();
    cacheItem pbtOut = queue->getCache(funcPBTOuter, 0);
    if (pbtOut.value.isValid()) status["pbtOuter"] = pbtOut.value.toInt();

    // Filter Shape
    cacheItem fs = queue->getCache(funcFilterShape, 0);
    if (fs.value.isValid()) status["filterShape"] = fs.value.toInt();

    // CW pitch (Hz): the browser sidetone follows it
    if (rigCaps && rigCaps->commands.contains(funcCwPitch)) {
        cacheItem cp = queue->getCache(funcCwPitch, 0);
        if (cp.value.isValid()) status["cwPitch"] = cp.value.toInt();
    }

    // Spectrum span
    cacheItem spanCache = queue->getCache(funcScopeSpan, 0);
    if (spanCache.value.isValid() && rigCaps) {
        centerSpanData span = spanCache.value.value<centerSpanData>();
        for (int i = 0; i < (int)rigCaps->scopeCenterSpans.size(); i++) {
            if (rigCaps->scopeCenterSpans.at(i).reg == span.reg) {
                status["spanIndex"] = i;
                break;
            }
        }
    }
    cacheItem scopeModeCache = queue->getCache(funcScopeMode, 0);
    if (scopeModeCache.value.isValid())
        status["scopeMode"] = (int)scopeModeCache.value.value<uchar>();

    return status;
}

void webServer::receiveCache(cacheItem item)
{
    // Tone state is mirrored here, ahead of the no-clients shortcut below: the
    // REST status and a memory write both need it whether or not a browser is
    // attached. Nothing in this block may call back into the queue — see the
    // note on these members in webserver.h.
    switch (item.command) {
    case funcToneSquelchType:
        toneModeCache = item.value.value<rptrAccessData>().accessMode;
        break;
    case funcRepeaterTone: toneFlagTone = item.value.toBool(); break;
    case funcRepeaterTSQL: toneFlagTsql = item.value.toBool(); break;
    case funcRepeaterDTCS: toneFlagDtcs = item.value.toBool(); break;
    case funcTunerStatus: tunerRejected = false; break;   // the rig answered: it has a tuner
    // AGC follows the mode whether or not a browser watches: the queue
    // reports a mode once, when it changes, and REST and rigctld read AGC too.
    case funcMode: case funcModeGet: case funcModeSet: case funcModeTR: case funcSelectedMode:
        agcFollowMode(item);
        break;
    // The rig keeps one transmit filter setting with COMP on and one with it
    // off, so the cached one goes stale with COMP: read it again. Deferred,
    // like the AGC read (this can run inside queue->add()).
    case funcCompressor:
        if (rigCaps && rigCaps->commands.contains(funcSSBTXBandwidth)) {
            QTimer::singleShot(200, this, [this]() {
                // Not while a digital over waits for its own read of it.
                if (queue && !tbwAwait && rigCaps && rigCaps->commands.contains(funcSSBTXBandwidth))
                    queue->add(priorityImmediate, funcSSBTXBandwidth, false, 0);
            });
        }
        break;
    // The tone scan reads the squelch, not the browser, so it too is serviced
    // before that shortcut — otherwise a sweep whose last client walked away
    // would run to exhaustion without noticing it had found the tone. Only the
    // rig ever reports this register, so this slot is always reached through a
    // queued connection here and the queue calls below are safe.
    default:
        break;
    }

    if (wsClients.isEmpty()) return;

    QJsonObject update;
    update["type"] = "update";

    funcs func = item.command;

    // Map various freq/mode funcs to canonical names
    if (func == funcFreqTR || func == funcSelectedFreq || func == funcFreq) {
        func = funcFreq;
    } else if (func == funcModeTR || func == funcSelectedMode || func == funcMode) {
        func = funcMode;
    }

    switch (func) {
    case funcFreq:
    case funcFreqGet:
    case funcFreqSet:
    {
        // After canonicalization above, this case also handles funcFreqTR
        // and funcSelectedFreq. On cmd29 rigs the receiver index in
        // item.receiver is authoritative (0=Main/A, 1=Sub/B); on non-cmd29
        // rigs the freq belongs to whichever VFO we currently track as
        // active. The local mirror (activeVfoLocal/activeReceiver) is
        // updated by the VFO-selection cases below and from the WebSocket
        // selectVFO handler — never via queue->getState() from this slot
        // (would re-enter the queue mutex; see issue #31 / 126f0f0c).
        freqt f = item.value.value<freqt>();
        QJsonValue hz = freqJson(f);
        bool cmd29 = rigCaps && rigCaps->hasCommand29;
        bool isActive = cmd29 ? (item.receiver == activeReceiver) : true;
        if (memModeLocal) {
            // Memory mode: the operating band reports the recalled channel,
            // which belongs to neither VFO slot, and the other band's read
            // answers with the channel too (IC-7300, measured) so it says
            // nothing about that VFO. Only the operating frequency goes out;
            // the VFO slots keep what they held before the recall (#108).
            if (!isActive) return;
        } else if (cmd29) {
            update[item.receiver == 1 ? "vfoBFrequency" : "vfoAFrequency"] = hz;
        } else {
            bool activeIsB = (activeVfoLocal == vfoB);
            update[activeIsB ? "vfoBFrequency" : "vfoAFrequency"] = hz;
        }
        if (isActive) {
            update["frequency"] = hz;
            // Reporters keep the last real frequency while the rig has none.
            if (f.Hz && freedvReporter) freedvReporter->updateFrequency(f.Hz);
            if (f.Hz && hamdvReporter) hamdvReporter->updateFrequency(f.Hz);
            if (f.Hz && pskReporter) pskReporter->updateFrequency(f.Hz);
        }
        break;
    }
    case funcUnselectedFreq:
    {
        // Non-cmd29 rigs report the inactive VFO's freq via this func.
        // cmd29 rigs use receiver-indexed funcFreq, handled above.
        if (rigCaps && rigCaps->hasCommand29) return;
        if (memModeLocal) return; // echoes the recalled channel, see funcFreq
        freqt f = item.value.value<freqt>();
        bool activeIsB = (activeVfoLocal == vfoB);
        update[activeIsB ? "vfoAFrequency" : "vfoBFrequency"] = freqJson(f);
        break;
    }
    case funcSelectVFO:
    {
        vfo_t v = item.value.value<vfo_t>();
        if (v == vfoUnknown) return;
        if (v == vfoMem) {
            // Memory mode: report it, but keep activeVfoLocal pointing at the
            // last real VFO so command targeting (and a later switch back to
            // VFO mode) still lands on it.
            memModeLocal = true;
            update["selectedVfo"] = "MEM";
            break;
        }
        bool isB = (v == vfoB || v == vfoSub);
        memModeLocal = false;
        activeVfoLocal = v;
        activeReceiver = isB ? 1 : 0;
        update["selectedVfo"] = isB ? "B" : "A";
        break;
    }
    case funcMemoryMode:
    case funcMemorySelect:
    {
        // Channel-select value (recall, MC reply, CI-V 08 echo) — surface the
        // current memory channel number for the browser's MEM indicator.
        bool ok = false;
        int ch = item.value.toInt(&ok);
        if (!ok) return;
        update["memChannel"] = ch;
        break;
    }
    case funcVFOASelect:
    case funcVFOMainSelect:
        activeVfoLocal = (rigCaps && rigCaps->hasCommand29) ? vfoMain : vfoA;
        activeReceiver = 0;
        memModeLocal = false;
        update["selectedVfo"] = "A";
        break;
    case funcVFOBSelect:
    case funcVFOSubSelect:
        activeVfoLocal = (rigCaps && rigCaps->hasCommand29) ? vfoSub : vfoB;
        activeReceiver = 1;
        memModeLocal = false;
        update["selectedVfo"] = "B";
        break;
    case funcMode:
    case funcModeGet:
    case funcModeSet:
    {
        modeInfo m = item.value.value<modeInfo>();
        update["mode"] = modeJson(m);
        update["filter"] = filterJson(m);
        if (freedvReporter) freedvReporter->updateSideband(reporterSideband(m));
        if (hamdvReporter) hamdvReporter->updateSideband(reporterSideband(m));
        // FreeDV/RADE only makes sense on voice-carrying modes. If the rig
        // (or the user) switches to CW/RTTY/PSK/etc, tear it down so it
        // doesn't keep trying to decode/encode through a non-audio modem.
        if (freedvEnabled && !isFreeDVCompatibleMode(m.mk)) {
            qCInfo(logWebServer) << "Disabling FreeDV: mode changed to"
                                 << modeToString(m) << "which is not voice-compatible";
            disableFreeDV();
            sendJsonToAll(dvStatusJson());
        }
        break;
    }
    case funcSMeter:
        // A dual-receiver rig reports Main and Sub in turn. The page has one
        // meter and the periodic "meters" message reads receiver 0, so push
        // only that one — otherwise the reading flips between the two.
        if (item.receiver != 0) return;
        update["sMeter"] = item.value.toDouble();
        break;
    case funcPowerMeter:
        update["powerMeter"] = item.value.toDouble();
        if (dvOverMeters) dvOverPower = qMax(dvOverPower, item.value.toDouble());
        break;
    case funcSWRMeter:
        update["swrMeter"] = item.value.toDouble();
        break;
    case funcALCMeter:
        update["alcMeter"] = item.value.toDouble();
        if (dvOverMeters) dvOverAlc = qMax(dvOverAlc, item.value.toDouble());
        break;
    case funcCompMeter:
        update["compMeter"] = item.value.toDouble();
        break;
    case funcVdMeter:
        update["vdMeter"] = item.value.toDouble();
        break;
    case funcIdMeter:
        update["idMeter"] = item.value.toDouble();
        break;
    case funcTransceiverStatus:
        update["transmitting"] = item.value.toBool();
        // The key went down or up, ours or the rig's own: what the digital
        // voice receiver was following is not what comes next.  It stayed
        // in sync through our whole over (the rig's receiver is silent
        // then) and on into the band after it.
        if (dvModem && freedvEnabled && item.value.toBool() != rigTransmitting)
            QMetaObject::invokeMethod(dvModem, "keyed", Qt::QueuedConnection, Q_ARG(bool, item.value.toBool()));
        rigTransmitting = item.value.toBool();
        if (!rigTransmitting) dvUnkeyed.start();
        if (FreeDVReporter *r = dvReporter())
            r->updateTx(dvReporterMode(), rigTransmitting);
        break;
    case funcAfGain:
        update["afGain"] = item.value.toInt();
        break;
    case funcRfGain:
        update["rfGain"] = item.value.toInt();
        break;
    case funcRFPower:
        update["rfPower"] = item.value.toInt();
        break;
    case funcSquelch:
        update["squelch"] = item.value.toInt();
        break;
    case funcUSBModLevel:
    case funcLANModLevel:
        // Only the level of the input our TX audio goes in by is the page's
        // MIC slider; the other one is the rig's own business.
        if (item.command == micLevelFunc())
            update["micGain"] = item.value.toInt();
        break;
    case funcScopeWaveData:
    {
        // Send spectrum data as binary message for efficiency
        scopeData sd = item.value.value<scopeData>();
        if (!sd.valid || sd.data.isEmpty()) return;

        // Binary format: [msgType(1)] [scopeMode(1)] [outOfRange(1)] [padding(1)] [startFreq float32(4)] [endFreq float32(4)] [data(N)]
        // scopeMode: 0 Center, 1 Fixed, 2 Scroll-C, 3 Scroll-F (rig 0x27 0x14).
        // outOfRange: 1 when the VFO is outside a Fixed window; data is then all zero.
        QByteArray msg;
        msg.resize(12 + sd.data.size());
        msg[0] = 0x01;  // msgType: spectrum data
        msg[1] = static_cast<char>(sd.mode);
        msg[2] = sd.oor ? 1 : 0;
        msg[3] = 0;     // padding

        float startF = static_cast<float>(sd.startFreq);
        float endF = static_cast<float>(sd.endFreq);
        memcpy(msg.data() + 4, &startF, 4);
        memcpy(msg.data() + 8, &endF, 4);
        memcpy(msg.data() + 12, sd.data.constData(), sd.data.size());

        sendBinaryToAll(msg);
        return; // Don't send as JSON
    }
    case funcMonitor:
        update["monitor"] = item.value.toBool();
        break;
    case funcMonitorGain:
        update["monitorGain"] = item.value.toInt();
        break;
    case funcCompressor:
        update["compressor"] = item.value.toBool();
        break;
    case funcCompressorLevel:
        update["compLevel"] = item.value.toInt();
        break;
    case funcSplitStatus:
        update["split"] = item.value.toBool();
        break;
    case funcDuplexMode:
        update["duplex"] = duplexModeName(item.value.value<duplexMode_t>());
        break;
    // Whichever dialect reported, re-derive the one mode the browser knows.
    case funcToneSquelchType:
    case funcRepeaterTone:
    case funcRepeaterTSQL:
    case funcRepeaterDTCS:
        scheduleToneModeNotify();
        return;
    case funcToneFreq:
        update["toneFreq"] = item.value.value<toneInfo>().tone;
        break;
    case funcTSQLFreq:
        update["tsqlFreq"] = item.value.value<toneInfo>().tone;
        break;
    case funcDTCSCode:
    {
        toneInfo t = item.value.value<toneInfo>();
        update["dtcsCode"] = t.tone;
        update["dtcsPolarity"] = (t.tinv ? 2 : 0) | (t.rinv ? 1 : 0);
        break;
    }
    case funcReadFreqOffset:
    case funcSendFreqOffset:
        update["duplexOffset"] = (double)item.value.value<freqt>().Hz;
        break;
    case funcTunerStatus:
        update["tuner"] = item.value.toInt();  // 0=off, 1=on, 2=tuning
        update["hasTuner"] = true;             // a value proves the tuner is there
        break;
    case funcPreamp:
        update["preamp"] = item.value.toInt();
        break;
    case funcAttenuator:
        update["attenuator"] = item.value.toInt();
        break;
    case funcAntenna:
    {
        antennaInfo ant = item.value.value<antennaInfo>();
        update["antenna"] = ant.antenna;
        update["rxAntenna"] = ant.rx;
        break;
    }
    case funcAutoNotch:
        update["autoNotch"] = item.value.toBool();
        break;
    case funcNoiseBlanker:
        update["nb"] = item.value.toBool();
        break;
    case funcBreakIn:
        update["breakIn"] = item.value.toInt();   // 0 = OFF, 1 = SEMI, 2 = FULL
        break;
    case funcAGC:
        update["agc"] = item.value.toInt();       // one of rigInfo's agcModes nums
        break;
    case funcSSBTXBandwidth:
        update["txBandwidth"] = item.value.toInt();   // 0 WIDE / 1 MID / 2 NAR
        break;
    case funcNoiseReduction:
        update["nr"] = item.value.toBool();
        break;
    case funcFilterWidth:
        update["filterWidth"] = item.value.toInt();
        break;
    case funcPBTInner:
        update["pbtInner"] = item.value.toInt();
        break;
    case funcPBTOuter:
        update["pbtOuter"] = item.value.toInt();
        break;
    case funcCwPitch:
        update["cwPitch"] = item.value.toInt();
        break;
    case funcFilterShape:
        update["filterShape"] = item.value.toInt();
        break;
    case funcScopeSpan:
    {
        centerSpanData span = item.value.value<centerSpanData>();
        if (rigCaps) {
            for (int i = 0; i < (int)rigCaps->scopeCenterSpans.size(); i++) {
                if (rigCaps->scopeCenterSpans.at(i).reg == span.reg) {
                    update["spanIndex"] = i;
                    update["spanName"] = span.name;
                    break;
                }
            }
        }
        break;
    }
    case funcScopeMode:
        // Polled and read back after every set, so a change made on the rig's
        // own MENU reaches the browser between spectrum frames.
        update["scopeMode"] = (int)item.value.value<uchar>();
        break;
    case funcPowerControl:
        rigPoweredOn = item.value.toBool();
        update["powerState"] = rigPoweredOn;
        break;
    case funcBandStackReg:
    {
        // Band stacking register reply for a setBand request. Our own
        // request (freq 0) is echoed back through the cache on this thread
        // with the queue mutex held, so it must leave without touching the
        // queue; the real reply comes from the rig thread (queued).
        if (strcmp(item.value.typeName(), "bandStackType") != 0) return;
        if (bsrWriteEchoPending) { bsrWriteEchoPending = false; return; }   // our write, echoed
        const bandStackType bsr = item.value.value<bandStackType>();
        if (bsr.freq.Hz == 0) return;                                        // our read, echoed
        if (pendingBsrSave.bsr == bsr.band && pendingBsrSave.reg == bsr.reg) {
            // The register being left: write it back with the VFO we had.
            bandStackType w = bsr;
            w.freq.Hz = pendingBsrSave.hz;
            w.freq.MHzDouble = pendingBsrSave.hz / 1.0E6;
            w.mode = pendingBsrSave.mode;
            w.filter = pendingBsrSave.filter;
            pendingBsrSave = {};
            qCInfo(logWebServer) << "setBand: storing" << w.freq.Hz << "Hz mode" << w.mode << "filter" << w.filter
                                 << "in register" << w.band << "/" << w.reg;
            bsrWriteEchoPending = true;
            queue->add(priorityImmediate, queueItem(funcBandStackReg, QVariant::fromValue<bandStackType>(w), false, 0));
            return;
        }
        qCInfo(logWebServer) << "setBand: register" << bsr.band << "/" << bsr.reg
                             << "->" << bsr.freq.Hz << "Hz mode" << bsr.mode << "filter" << bsr.filter;
        // Data mode is deliberately not restored: wfweb owns data mode itself.
        applyMemoryToVfo(qint64(bsr.freq.Hz), bsr.mode, bsr.filter, 0);
        return;
    }
    case funcMemoryContents:
    {
        // Only process actual memory data from the radio (memoryType),
        // not our own queued request values (uint) echoed back via cache.
        if (strcmp(item.value.typeName(), "memoryType") != 0) {
            return;
        }
        memoryType mem = item.value.value<memoryType>();
        quint32 key = (quint32(mem.group) << 16) | mem.channel;
        bool empty = mem.del || (mem.frequency.Hz == 0 && mem.mode == 0);
        if (empty) {
            memories.remove(key);
        } else {
            memories[key] = mem;
        }
        // Anything the running scan hears about its group survives the
        // reconcile at scan end — including a channel saved or renamed while
        // the scan was already past it (the write echoes back through the
        // cache with the contents we sent).
        if (memoryScanActive && !mem.del && int(mem.group) == memoryScanGroup)
            memoryScanSeen.insert(key);
        // A reply belongs to the running scan only if it matches the group and
        // channel we are waiting on; a late reply from before a scan restart
        // (e.g. a group switch) must not stop the timer or advance the counter.
        // Our own clear echoes back as a deleted entry and says nothing about
        // what the rig holds, so it neither stops the timer nor advances the
        // scan: the rig's own reply, or the 500 ms timeout, does that.
        bool scanReply = memoryScanActive && !mem.del
                && int(mem.group) == memoryScanGroup
                && int(mem.channel) == memoryScanCurrent;
        if (scanReply && memoryScanTimer) memoryScanTimer->stop();
        // Broadcast to clients (only non-empty channels)
        if (!empty) {
            QJsonObject memUpdate;
            memUpdate["type"] = "memoryChannel";
            memUpdate["memory"] = memoryToJson(mem);
            sendJsonToAll(memUpdate);
        }
        if (scanReply) scanNextMemory();
        return; // Don't send as generic update
    }
    default:
        return; // Don't send updates for unhandled funcs
    }

    sendJsonToAll(update);
}

void webServer::sendPeriodicStatus()
{
    if (wsClients.isEmpty() || !rigCaps) return;

    // Reconcile the local active-VFO mirror with the queue's authoritative
    // rigState. Cheap, off the receiveCache hot path, and recovers any drift
    // from rig-initiated VFO changes that didn't echo back via transceive.
    // vfoMem is deliberately not mirrored: activeVfoLocal keeps the last real
    // VFO for command targeting, while the MEM indicator itself stays fresh
    // because buildStatusJson() reads rigState.vfo directly on every tick.
    if (queue) {
        vfo_t qv = queue->getState().vfo;
        memModeLocal = (qv == vfoMem);
        if (qv != vfoUnknown && qv != vfoMem && qv != activeVfoLocal) {
            activeVfoLocal = qv;
            activeReceiver = (qv == vfoB || qv == vfoSub) ? 1 : 0;
        }
    }

    // The duplex offset is asked for nowhere else: buildStatusJson() runs only
    // when a browser connects, so the one request it makes lands while the
    // cache is still cold and nothing ever retries. The rig also keeps a
    // separate offset per band, so a band change silently replaces it. Poll it
    // on a slow tick — getCache() re-requests only what has gone stale, and
    // receiveCache() pushes duplexOffset to clients when it changes.
    // The tuner status rides the same tick on rigs whose .rig file does not
    // poll it: a TUNER press on the rig's own panel would otherwise never
    // reach the browser, and it is the evidence the NAK back-off needs to
    // hide the tile on an IC-705 with no AH-705 (see tunerRejected).
    if (queue && rigCaps && ++slowPollTick % 25 == 0) {   // 200 ms tick -> 5 s
        if (rigCaps->commands.contains(funcReadFreqOffset))
            queue->getCache(funcReadFreqOffset, 0);
        if (rigCaps->commands.contains(funcTunerStatus))
            queue->getCache(funcTunerStatus, 0);
        // AGC is a front-panel key too, and no rig file polls it.
        if (hasAgc())
            queue->getCache(funcAGC, 0);
    }

    // Request meter updates by querying current cache values
    QJsonObject status;
    status["type"] = "meters";

    cacheItem smeter = queue->getCache(funcSMeter, 0);
    if (smeter.value.isValid()) {
        status["sMeter"] = smeter.value.toDouble();
    }

    cacheItem power = queue->getCache(funcPowerMeter, 0);
    if (power.value.isValid()) {
        status["powerMeter"] = power.value.toDouble();
    }

    cacheItem swr = queue->getCache(funcSWRMeter, 0);
    if (swr.value.isValid()) {
        status["swrMeter"] = swr.value.toDouble();
    }

    cacheItem alc = queue->getCache(funcALCMeter, 0);
    if (alc.value.isValid()) {
        status["alcMeter"] = alc.value.toDouble();
    }

    addTxMeterReadings(status);

    cacheItem txStatus = queue->getCache(funcTransceiverStatus, 0);
    if (txStatus.value.isValid()) {
        status["transmitting"] = txStatus.value.toBool();
    }

    // The digital voice receiver's state when active (5 Hz update rate)
    if (freedvEnabled)
        addDvStatus(status);

    sendJsonToAll(status);
}

void webServer::sendJsonToAll(const QJsonObject &obj)
{
    QByteArray data = QJsonDocument(obj).toJson(QJsonDocument::Compact);
    for (QWebSocket *client : wsClients) {
        client->sendTextMessage(QString::fromUtf8(data));
    }
}

void webServer::sendJsonTo(QWebSocket *client, const QJsonObject &obj)
{
    QByteArray data = QJsonDocument(obj).toJson(QJsonDocument::Compact);
    client->sendTextMessage(QString::fromUtf8(data));
}

// Spectrum and audio skip whoever the seat keeps in the dark (private
// operation, or no listen-in while someone has the seat): seatHides().
void webServer::sendBinaryToAll(const QByteArray &data)
{
    for (QWebSocket *client : wsClients) {
        if (seatHides(client)) continue;
        if (wsPendingBytes(client) > kWsBinaryPendingBytes) continue;   // not keeping up: skip this frame
        client->sendBinaryMessage(data);
    }
}

void webServer::sendBinaryToAudioClients(const QByteArray &data)
{
    for (QWebSocket *client : audioClients) {
        if (seatHides(client)) continue;
        if (wsPendingBytes(client) > kWsBinaryPendingBytes) continue;
        client->sendBinaryMessage(data);
    }
}

// Once a second (from the HTTP sweep's timer): a WebSocket client that has
// let kWsMaxPendingBytes pile up unsent is not reading -- a tab the OS
// froze, or a connection opened to hold our memory -- and is cut.  abort(),
// not close(): a close frame would wait behind the backlog for good.
void webServer::sweepWsClients()
{
    const QList<QWebSocket *> clients = wsClients;
    for (QWebSocket *c : clients) {
        const qint64 pending = wsPendingBytes(c);
        if (pending <= kWsMaxPendingBytes) continue;
        qWarning() << "Web: client" << c->peerAddress().toString() << "is not reading,"
                   << pending << "bytes pending - disconnecting";
        c->abort();
    }
}

// Common TX-audio writer.  Used by the mic-frame WS handler and by the
// PKT USB pacer so both TX paths share one piece of plumbing.  Mono in;
// expanded to stereo here when the device requires it.  The fixed packet
// gain is opt-in via applyGain — the packet modem's full-scale audio needs
// it or it'll clip the rig's USB input; mic/FT8 paths already deliver
// post-mixer levels and pass false.
void webServer::txWritePcmFrame(const QByteArray &pcmMonoLE, bool applyGain)
{
    if (!usbAudioOutput || !usbAudioOutputDevice) return;
    if (pcmMonoLE.isEmpty()) return;

    QByteArray writeData;
    if (usbOutputChannels == 2) {
        int numSamples = pcmMonoLE.size() / (int)sizeof(qint16);
        writeData.resize(numSamples * 4);
        const qint16 *src = reinterpret_cast<const qint16 *>(pcmMonoLE.constData());
        qint16 *dst = reinterpret_cast<qint16 *>(writeData.data());
        for (int i = 0; i < numSamples; i++) {
            dst[i * 2]     = src[i];
            dst[i * 2 + 1] = src[i];
        }
    } else {
        writeData = pcmMonoLE;
    }

    if (applyGain) {
        qint16 *samples = reinterpret_cast<qint16 *>(writeData.data());
        int count = writeData.size() / (int)sizeof(qint16);
        for (int i = 0; i < count; i++)
            samples[i] = qBound((int)-32768, (int)(samples[i] * PACKET_USB_TX_GAIN), (int)32767);
    }

    usbAudioOutputDevice->write(writeData);
}

// Mono bytes per device write.  The device's own period is the unit: on
// WinMM a write shorter than it still spends a whole wave block, on ALSA
// and CoreAudio any size lands in the ring buffer.  Clamped so an odd
// backend value (a huge pulse period, none at all on Qt6) can neither add
// latency nor starve the pump.
int webServer::usbTxPeriodBytes() const
{
    const int ch = qMax(1, usbOutputChannels);
    int bytes = 0;
#if (QT_VERSION < QT_VERSION_CHECK(6,0,0))
    if (usbAudioOutput) bytes = usbAudioOutput->periodSize() / ch;
#endif
    if (bytes < 960 || bytes > 4800)   // 10..50 ms at 48 kHz
        bytes = 1920;                  // 20 ms
    return bytes & ~1;
}

// Write the pending browser audio one period at a time, as long as the
// device has room for a whole one.  Runs on every incoming frame and on
// the pump timer, which keeps draining once the device had been full.
void webServer::usbTxPump()
{
    if (!usbAudioOutput || !usbAudioOutputDevice || usbTxPending.isEmpty()) return;
    const int ch = qMax(1, usbOutputChannels);
    const int period = usbTxPeriodBytes();

    // The browser is a real-time source, so this only grows when the
    // device stops taking data.  Drop the oldest rather than build up
    // latency.
    const int cap = 48000;  // 500 ms
    if (usbTxPending.size() > cap) {
        if (!usbTxOverflowLogged) {
            qWarning() << "Web: TX audio device not draining, dropping"
                       << (usbTxPending.size() - cap) << "bytes";
            usbTxOverflowLogged = true;
        }
        usbTxPending.remove(0, usbTxPending.size() - cap);
    }

    while (usbTxPending.size() >= period && usbAudioOutput->bytesFree() >= period * ch) {
        txWritePcmFrame(usbTxPending.left(period), /*applyGain=*/false);
        usbTxPending.remove(0, period);
    }

    // A tail shorter than a period goes out once the stream has stopped:
    // the device reports Idle after it ran dry (WinMM, ALSA), or nothing
    // has arrived for 100 ms, which never happens inside a live 2.7 ms
    // frame stream (the pulse backend never reports Idle in push mode).
    // Either way the device is silent already, so padding costs nothing,
    // and the end of an FT8 frame is not lost.
    if (!usbTxPending.isEmpty() && usbTxPending.size() < period
            && (usbAudioOutput->state() == QAudio::IdleState
                || QDateTime::currentMSecsSinceEpoch() - usbTxLastFrameMs >= 100)) {
        usbTxPending.append(QByteArray(period - usbTxPending.size(), 0));
        txWritePcmFrame(usbTxPending, /*applyGain=*/false);
        usbTxPending.clear();
    }
}

// Drop whatever the browser sent but the device has not taken, and stop
// the pump.  Called wherever the mic session ends or another TX path
// (FreeDV, RADE, PKT) takes the device over.
void webServer::usbTxReset()
{
    usbTxPending.clear();
    usbTxOverflowLogged = false;
    if (usbTxPumpTimer) usbTxPumpTimer->stop();
}

// Running peak of the untagged (mic) frames the browser sends, logged every
// 5 s while they flow and once more when the session ends.  A browser that
// captures the wrong device, a muted input or a stream that never starts
// all show up here as a peak near the floor, where before the log only
// said the mic was enabled.
void webServer::micStatsAccumulate(const QByteArray &pcm)
{
    const qint16 *s = reinterpret_cast<const qint16 *>(pcm.constData());
    const int n = pcm.size() / (int)sizeof(qint16);
    for (int i = 0; i < n; i++) {
        const int a = qAbs((int)s[i]);
        if (a > micStatPeak) micStatPeak = a;
    }
    micStatBytes += pcm.size();
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    if (now - micStatLastLogMs >= 5000) {
        micStatsLog("last 5 s");
        micStatLastLogMs = now;
        micStatBytes = 0;
        micStatPeak = 0;
    }
}

void webServer::micStatsLog(const char *why)
{
    if (micStatBytes <= 0) return;
    const double seconds = micStatBytes / (48000.0 * sizeof(qint16));
    const double dbfs = micStatPeak > 0 ? 20.0 * std::log10(micStatPeak / 32768.0) : -120.0;
    QString line = QStringLiteral("Web: mic audio (%1): %2 s received, peak %3 dBFS")
            .arg(QString::fromLatin1(why)).arg(seconds, 0, 'f', 1).arg(dbfs, 0, 'f', 1);
    if (dbfs < -60.0)
        line += QStringLiteral(" - silence: the browser is sending no signal");
    qInfo().noquote() << line;
    micStatBytes = 0;
    micStatPeak = 0;
}

// icomCommander caches a frequency the rig could not report as Hz == 0 and a
// mode it could not report as a default modeInfo (IC-705 on a blank memory
// channel answers both reads with a lone 0xFF). Emit JSON null for those so
// the keys stay present and a client can tell "no value" from a number.
QJsonValue webServer::freqJson(const freqt &f)
{
    return f.Hz ? QJsonValue((qint64)f.Hz) : QJsonValue(QJsonValue::Null);
}

QJsonValue webServer::modeJson(const modeInfo &m)
{
    return m.reg == 0xff ? QJsonValue(QJsonValue::Null) : QJsonValue(modeToString(m));
}

QJsonValue webServer::filterJson(const modeInfo &m)
{
    return m.filter == 0xff ? QJsonValue(QJsonValue::Null) : QJsonValue(int(m.filter));
}

QString webServer::modeToString(modeInfo m)
{
    if (m.name.isEmpty()) {
        // Fallback
        switch (m.mk) {
        case modeLSB: return "LSB";
        case modeUSB: return "USB";
        case modeAM: return "AM";
        case modeCW: return "CW";
        case modeRTTY: return "RTTY";
        case modeFM: return "FM";
        case modeCW_R: return "CW-R";
        case modeRTTY_R: return "RTTY-R";
        case modeLSB_D: return "LSB-D";
        case modeUSB_D: return "USB-D";
        default: return "Unknown";
        }
    }
    return m.name;
}

modeInfo webServer::stringToMode(const QString &mode)
{
    modeInfo m;
    m.mk = modeUnknown;

    if (!rigCaps) return m;

    for (const modeInfo &mi : rigCaps->modes) {
        if (mi.name.compare(mode, Qt::CaseInsensitive) == 0) {
            m = mi;
            m.filter = 1;
            m.data = 0;
            return m;
        }
    }
    return m;
}

// --- Memory Channels ---

QString webServer::modeRegToString(quint8 reg) const
{
    if (rigCaps) {
        for (const modeInfo &mi : rigCaps->modes) {
            if (mi.reg == reg) return mi.name;
        }
    }
    return QString("?%1").arg(reg);
}

QJsonObject webServer::memoryToJson(const memoryType &mem)
{
    QJsonObject o;
    o["group"] = mem.group;
    o["channel"] = mem.channel;
    o["frequency"] = (qint64)mem.frequency.Hz;
    o["mode"] = modeRegToString(mem.mode);
    o["modeReg"] = mem.mode;
    o["filter"] = mem.filter;
    o["name"] = QString::fromLatin1(mem.name).trimmed();
    o["duplex"] = mem.duplex;
    o["split"] = (int)mem.split;
    o["tonemode"] = mem.tonemode;
    // The stored nibble uses the same encoding as the live tone mode, so the
    // browser can label a channel without repeating the enum.
    o["toneModeName"] = toneModeName(static_cast<rptAccessTxRx_t>(mem.tonemode));
    o["tone"] = mem.tone;
    o["tsql"] = mem.tsql;
    o["dtcs"] = mem.dtcs;
    o["dtcsPolarity"] = mem.dtcsp;
    o["duplexOffset"] = (qint64)mem.duplexOffset.Hz;
    o["skip"] = mem.skip;
    o["del"] = mem.del;
    if (mem.frequency.Hz == 0 && mem.mode == 0) {
        o["empty"] = true;
    }
    // Include VFO B data if split
    if (mem.split) {
        o["frequencyB"] = (qint64)mem.frequencyB.Hz;
        o["modeB"] = modeRegToString(mem.modeB);
    }
    return o;
}

void webServer::scanNextMemory()
{
    memoryScanCurrent++;
    if (memoryScanCurrent > memoryScanEnd || !queue) {
        memoryScanActive = false;
        if (memoryScanTimer) memoryScanTimer->stop();
        QJsonObject done;
        done["type"] = "memoryScanComplete";
        // Channels of this group the scan did not report were cleared on the
        // radio, or a write never landed: drop them now the picture is complete.
        for (auto it = memories.begin(); it != memories.end(); ) {
            if (int(it.key() >> 16) == memoryScanGroup && !memoryScanSeen.contains(it.key()))
                it = memories.erase(it);
            else
                ++it;
        }
        // Count only the scanned group — a late reply from a previous scan
        // may have parked an entry under another group's key.
        int count = 0;
        for (auto it = memories.constBegin(); it != memories.constEnd(); ++it) {
            if (!it.value().del && int(it.key() >> 16) == memoryScanGroup) count++;
        }
        done["count"] = count;
        sendJsonToAll(done);
        return;
    }
    uint val = (uint(memoryScanGroup) << 16) | uint(memoryScanCurrent);
    // add(), not addUnique(): see the getMemories handler.
    queue->add(priorityImmediate, queueItem(funcMemoryContents, QVariant::fromValue<uint>(val), false, 0));
    if (memoryScanTimer) memoryScanTimer->start();
}

// Can this rig report a memory channel's *contents*? Two halves, and both
// matter (issue #114):
//
//   - funcMemoryContents (CI-V 1A 00 on Icom) is the command that reads a
//     channel back. The IC-718 and the IC-706 family predate it entirely —
//     they can select, write and clear a channel, but never say what is in
//     one, so there is nothing to build a list from.
//   - memParser is the byte layout that command's payload uses, taken from
//     the rig file's MemFormat. The IC-746 / IC-756PRO family declare the
//     command but ship an empty MemFormat, and serializing a memoryType
//     against an empty parser appends no bytes at all — putting a payload-less
//     "1A 00" on the wire, which the radio answers with NG.
//
// Every entry point that reads or writes channel contents gates on this.
// Channel *select* (funcMemoryMode / funcMemorySelect) is a separate
// capability and is checked where it is used, in recallMemoryOnRig().
bool webServer::memoryContentsSupported() const
{
    return rigCaps && rigCaps->commands.contains(funcMemoryContents)
        && !rigCaps->memParser.isEmpty();
}

// Report a failed memory action back to the client that asked for it. Before
// this, the unsupported-rig paths in handleCommand() simply returned, leaving
// the browser's Save / rename / clear looking like they had worked.
void webServer::sendMemoryError(QWebSocket *client, const QString &error)
{
    QJsonObject obj;
    obj["type"] = "memoryError";
    obj["error"] = error;
    sendJsonTo(client, obj);
}

// Put a stored frequency + mode onto the VFO. This is all a memory recall can
// be when the channel's contents live outside the radio (local memories) or
// when the rig has no channel-select command at all — no tone, no duplex, no
// split, because neither source carries them.
void webServer::applyMemoryToVfo(qint64 hz, quint8 modeReg, quint8 filter, quint8 datamode)
{
    if (!queue || !rigCaps) return;
    const uchar rx = rigCaps->hasCommand29
                   ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;
    const vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
    if (hz > 0) {
        freqt f;
        f.Hz = hz;
        f.MHzDouble = hz / 1.0E6;
        f.VFO = activeVFO;
        queue->addUnique(priorityImmediate, queueItem(t.freqFunc, QVariant::fromValue<freqt>(f), false, t.receiver));
    }
    for (const modeInfo &mi : rigCaps->modes) {
        if (mi.reg == modeReg) {
            modeInfo m = mi;
            m.filter = filter > 0 ? filter : 1;
            m.data = datamode;
            queue->addUnique(priorityImmediate, queueItem(t.modeFunc, QVariant::fromValue<modeInfo>(m), false, t.receiver));
            break;
        }
    }
    requestVfoUpdate();
}

// Local channels reach the browser as the same "memoryChannel" records the rig
// path sends, so the panel renders both without knowing which it is looking at.
// The fields a local channel cannot carry are simply left out.
QJsonObject webServer::localMemoryToJson(const localMemory &m) const
{
    QJsonObject o;
    o["group"] = 0;
    o["channel"] = m.channel;
    o["frequency"] = m.frequency;
    o["mode"] = modeRegToString(m.modeReg);
    o["modeReg"] = m.modeReg;
    o["filter"] = m.filter;
    o["name"] = m.name;
    o["local"] = true;
    o["del"] = false;
    if (m.frequency == 0) o["empty"] = true;
    return o;
}

// The local answer to "getMemories". No scan and no timer — the list is
// already in memory, so every channel goes out at once.
void webServer::sendLocalMemories(QWebSocket *client)
{
    const QList<localMemory> list = memStore.all();
    for (const localMemory &m : list) {
        QJsonObject msg;
        msg["type"] = "memoryChannel";
        msg["memory"] = localMemoryToJson(m);
        sendJsonTo(client, msg);
    }
    QJsonObject done;
    done["type"] = "memoryScanComplete";
    done["count"] = list.size();
    done["local"] = true;
    sendJsonTo(client, done);
}

// Store what the radio is on right now as local channel `channel`.
bool webServer::writeLocalMemory(int channel, const QString &name, QString *error)
{
    if (!queue) {
        if (error) *error = "Rig not connected";
        return false;
    }
    localMemory m;
    m.channel = channel;
    m.name = name;

    // Same cache fallback chain the rig write path uses: rigs differ in which
    // cache the periodic poll fills, and the IC-718 class fills only funcFreq.
    const vfoCommandType tA = queue->getVfoCommand(vfoA, 0, false);
    cacheItem freqCache = queue->getCache(tA.freqFunc, 0);
    if (!freqCache.value.isValid()) freqCache = queue->getCache(funcSelectedFreq, 0);
    if (!freqCache.value.isValid()) freqCache = queue->getCache(funcFreq, 0);
    if (freqCache.value.isValid()) m.frequency = qint64(freqCache.value.value<freqt>().Hz);
    // Refuse a channel with no frequency rather than storing a 0 Hz entry the
    // user would have to notice and delete. Same guard the rig path uses.
    if (m.frequency <= 0) {
        if (error) *error = "No frequency to store yet";
        return false;
    }
    cacheItem modeCache = queue->getCache(tA.modeFunc, 0);
    if (!modeCache.value.isValid()) modeCache = queue->getCache(funcSelectedMode, 0);
    if (!modeCache.value.isValid()) modeCache = queue->getCache(funcMode, 0);
    if (modeCache.value.isValid()) {
        const modeInfo mi = modeCache.value.value<modeInfo>();
        m.modeReg = quint8(mi.reg);
        m.filter = quint8(mi.filter > 0 ? mi.filter : 1);
    }
    if (!memStore.set(m)) {
        if (error) *error = "Could not save the memory file";
        return false;
    }
    // Everyone watching gets the new row without a rescan.
    QJsonObject msg;
    msg["type"] = "memoryChannel";
    msg["memory"] = localMemoryToJson(m);
    sendJsonToAll(msg);
    return true;
}

// Recall a local channel: tune the VFO, nothing else. Deliberately does NOT
// touch the rig's own memory mode — on a radio like the IC-718 the CI-V 08
// select would jump to *its* channel N, which has nothing to do with the entry
// wfweb is storing under that number.
bool webServer::recallLocalMemory(int channel, QString *error)
{
    if (!memStore.contains(channel)) {
        if (error) *error = "No such memory channel";
        return false;
    }
    const localMemory m = memStore.get(channel);
    applyMemoryToVfo(m.frequency, m.modeReg, m.filter, 0);
    return true;
}

// Recall a stored channel *on the radio* (issue #92) so the rig itself
// restores the channel's full contents — mode, filter, repeater tone / tone
// squelch, duplex direction and offset — instead of replaying freq + mode
// from the cache. The wire protocol is {channel, group} only: the rig's own
// data stays authoritative, clients never supply channel contents.
bool webServer::recallMemoryOnRig(int channel, int group, QString *error)
{
    if (!queue || !rigCaps) {
        if (error) *error = "Rig not connected";
        return false;
    }
    if (channel < 0 || group < 0) {
        if (error) *error = "Invalid channel or group";
        return false;
    }

    // Per-rig select dialect. Kenwood defines BOTH funcMemoryMode (FR2, a
    // bare toggle) and funcMemorySelect (MC, takes the channel) — MC must
    // win or the channel digit gets appended to FR2. Yaesu has only MC.
    // Icom has only funcMemoryMode (CI-V 08), which takes the channel.
    funcs selCmd = rigCaps->commands.contains(funcMemorySelect) ? funcMemorySelect
                 : rigCaps->commands.contains(funcMemoryMode)   ? funcMemoryMode
                 : funcNone;

    const quint32 key = (quint32(group) << 16) | quint32(channel);
    bool cmd29 = rigCaps->hasCommand29;
    uchar rx = cmd29 ? (queue->getState().vfo == vfoSub ? 1 : 0) : 0;

    if (selCmd == funcNone) {
        // No channel-select command at all: fall back to replaying the cached
        // channel contents onto the VFO. No tone/offset, but better than
        // nothing. Same freq/mode path as the canonical set handlers; the
        // filter and datamode come from the channel itself.
        auto it = memories.find(key);
        if (it == memories.end()) {
            if (error) *error = "Rig has no memory recall command and channel is not cached";
            return false;
        }
        const memoryType &mem = it.value();
        applyMemoryToVfo(qint64(mem.frequency.Hz), mem.mode, mem.filter, mem.datamode);
        return true;
    }

    // Does this rig actually store a group in its channels? MemGroups alone
    // lies on some rigs (IC-7610 declares 1 with no group field) — trust the
    // memParser's 'a' spec instead.
    bool hasGroupField = false;
    for (const memParserFormat &parse : rigCaps->memParser) {
        if (parse.spec == 'a') { hasGroupField = true; break; }
    }

    if (hasGroupField) {
        if (rigCaps->commands.contains(funcMemoryGroup)) {
            // Direct group select (CI-V 08 A0). The commander encodes the
            // group to this rig's field width (1 or 2 BCD bytes).
            queue->addUnique(priorityImmediate, queueItem(funcMemoryGroup, QVariant::fromValue<uint>(uint(group)), false, 0));
        } else {
            // IC-9700/IC-9100: groups exist but there is no group-select
            // command — channel select acts on the bank owned by the current
            // band. Derive the band from the group (Bands\N\MemoryGroup in
            // the rig file) and nudge the VFO onto it first. If the rig is
            // sitting in memory mode, drop back to VFO mode before retuning.
            if (queue->getState().vfoMode == vfoModeMem || queue->getState().vfo == vfoMem) {
                if (rigCaps->commands.contains(funcVFOModeSelect)) {
                    queue->add(priorityImmediate, funcVFOModeSelect, false, 0);
                }
            }
            quint64 bandHz = 0;
            for (const bandType &b : rigCaps->bands) {
                if (b.memGroup == group) { bandHz = b.lowFreq; break; }
            }
            // Prefer the server-cached channel frequency (it is inside the
            // right band by definition and avoids an extra band-edge hop).
            auto it = memories.constFind(key);
            if (it != memories.constEnd() && it.value().frequency.Hz > 0) {
                bandHz = it.value().frequency.Hz;
            }
            if (bandHz > 0) {
                freqt f;
                f.Hz = bandHz;
                f.MHzDouble = bandHz / 1.0E6;
                f.VFO = activeVFO;
                vfoCommandType t = queue->getVfoCommand(vfoA, rx, true);
                queue->addUnique(priorityImmediate, queueItem(t.freqFunc, QVariant::fromValue<freqt>(f), false, t.receiver));
            } else {
                qCWarning(logWebServer) << "recallMemory: no band found for memory group" << group
                                        << "- recalling from the current band's bank";
            }
        }
    }

    // Select the channel — the radio loads mode, filter, tone, tone squelch,
    // duplex direction and offset from it.
    queue->addUnique(priorityImmediate, queueItem(selCmd, QVariant::fromValue<uint>(uint(channel)), false, 0));

    // Selecting a channel does not flip the rig into memory mode by itself
    // (Icom stays on VFO A/B, Kenwood needs FR2). funcSelectVFO(vfoMem) sends
    // the bare mode select (CI-V 08 / FR2;) and marks the queue's rigState.
    // Distinct queue command from the channel select above, so addUnique
    // doesn't dedup it. Yaesu MC already switches to memory operation and
    // defines no memory-mode toggle, so nothing is queued there.
    if (rigCaps->commands.contains(funcMemoryMode)) {
        queue->addUnique(priorityImmediate, queueItem(funcSelectVFO, QVariant::fromValue<vfo_t>(vfoMem), false, 0));
    }

    // Read freq/mode back so the browser display follows the recalled channel.
    requestVfoUpdate();
    // …and the tone the channel just restored, so the TONE tile and indicator
    // show what the rig is actually doing rather than the previous VFO's tone.
    for (funcs f : { funcToneSquelchType, funcRepeaterTone, funcRepeaterTSQL,
                     funcRepeaterDTCS, funcToneFreq, funcTSQLFreq, funcDTCSCode }) {
        if (rigCaps->commands.contains(f)) queue->addUnique(priorityImmediate, f, false, 0);
    }
    return true;
}

// AGC: the FUNC AGC tile cycles the settings the rig's AGC Status command
// takes. The values differ per rig, so the rig file names them (AGC\N\Num,
// Name); a rig without that list has no tile, as nothing says what to send.
bool webServer::hasAgc() const
{
    return rigCaps && rigCaps->commands.contains(funcAGC) && !rigCaps->agcModes.empty();
}

// The rig keeps an AGC setting per mode, so the cached one goes stale with
// the mode: read it again. Deferred, as receiveCache can run inside
// queue->add() with the queue's mutex held (a set's echo).
void webServer::agcFollowMode(const cacheItem &item)
{
    if (item.receiver != 0 || !hasAgc()) return;
    modeInfo m = item.value.value<modeInfo>();
    if (m.mk == modeUnknown || int(m.mk) == agcModeSeen) return;
    agcModeSeen = int(m.mk);
    QTimer::singleShot(100, this, [this]() {
        if (queue && hasAgc()) queue->add(priorityImmediate, funcAGC, false, 0);
    });
}

void webServer::addAgcCaps(QJsonObject &o) const
{
    o["hasAgc"] = hasAgc();
    if (!hasAgc()) return;
    QJsonArray modes;
    for (const genericType &g : rigCaps->agcModes) {
        QJsonObject m;
        m["num"] = g.num;
        m["name"] = g.name;
        modes.append(m);
    }
    o["agcModes"] = modes;
}

// --- Repeater access tone ---

// The rig's band table, one entry per band, for the browser's BAND picker.
// A .rig carries a separate row per ITU region wherever the edges differ
// (40 m is 7.0-7.2 MHz in region 1, 7.0-7.3 in region 2) and nothing here
// picks a region, so each band is folded to its widest edges: the picker
// only needs "where does this band start" and "which band is this
// frequency in". num is the availableBands enum (rigidentities.h), which
// is what the browser keys its button labels on.
void webServer::addBandCaps(QJsonObject &o) const
{
    if (!rigCaps || rigCaps->bands.empty()) return;
    struct edges { QString name; quint64 lo; quint64 hi; int bsr; };
    QMap<int, edges> folded;
    // bsr: the band's CI-V 1A 01 stacking-register code (0 = none). The
    // page sends setBand for those bands and setFrequency for the rest.
    // Icom only: the Kenwood/Yaesu rig files carry band codes under the
    // same label, but there funcBandStackReg is a native band-select
    // (BD/BU0/BS) with no readable record, so they keep the plain path.
    const bool hasBsr = rigCaps->manufacturer == manufIcom
                     && rigCaps->commands.contains(funcBandStackReg);
    for (const bandType &b : rigCaps->bands) {
        if (b.band == bandUnknown || b.highFreq <= b.lowFreq) continue;
        auto it = folded.find(int(b.band));
        if (it == folded.end()) {
            folded.insert(int(b.band), edges{b.name, b.lowFreq, b.highFreq, hasBsr ? int(b.bsr) : 0});
        } else {
            it->lo = qMin(it->lo, b.lowFreq);
            it->hi = qMax(it->hi, b.highFreq);
        }
    }
    QJsonArray bands;
    for (auto it = folded.constBegin(); it != folded.constEnd(); ++it) {
        QJsonObject bo;
        bo["num"] = it.key();
        bo["name"] = it->name;
        bo["start"] = double(it->lo);
        bo["end"] = double(it->hi);
        bo["bsr"] = it->bsr;
        bands.append(bo);
    }
    o["bands"] = bands;
}

// The bottom bar of the browser's meter is switchable: SWR (default), ALC,
// COMP, Vd and Id, the same set the rig's own multi-function meter offers.
// Send one descriptor per meter the rig can actually drive, so the browser
// never offers a reading this radio cannot produce.
//
// Each descriptor carries the rig's own calibration table ([rigVal, actual]
// pairs straight out of the .rig file) plus the actual value where the red
// zone starts. That is exactly what the rig prints on its meter face: the
// bar is linear in the raw register value, and the table says which reading
// each printed tick corresponds to. A meter with no table would read out raw
// 0..255 counts, so it is left out rather than shown lying.
void webServer::addTxMeterCaps(QJsonObject &o) const
{
    if (!rigCaps) return;
    struct meterDesc { const char *kind; funcs func; meter_t meter; };
    static const meterDesc meters[] = {
        { "swr",  funcSWRMeter,  meterSWR     },
        { "alc",  funcALCMeter,  meterALC     },
        { "comp", funcCompMeter, meterComp    },
        { "vd",   funcVdMeter,   meterVoltage },
        { "id",   funcIdMeter,   meterCurrent },
    };
    QJsonArray list;
    for (const meterDesc &d : meters) {
        if (!rigCaps->commands.contains(d.func)) continue;
        const QMap<int, double> &cal = rigCaps->meters[d.meter];
        if (cal.isEmpty()) continue;
        QJsonArray points;
        for (auto it = cal.constBegin(); it != cal.constEnd(); ++it) {
            QJsonArray pt;
            pt.append(it.key());
            pt.append(it.value());
            points.append(pt);
        }
        QJsonObject m;
        m["kind"] = d.kind;
        m["cal"] = points;
        // meterLines[] is only written for a cal point flagged RedLine.
        if (rigCaps->meterLines[d.meter] != 0.0)
            m["red"] = rigCaps->meterLines[d.meter];
        list.append(m);
    }
    o["txMeters"] = list;

    // The Power table, so the page can tell this rig's 100 % from watts (the
    // reading it gets is in watts, and a 10 W rig's full scale is not 100).
    QJsonArray poCal;
    const QMap<int, double> &po = rigCaps->meters[meterPower];
    for (auto it = po.constBegin(); it != po.constEnd(); ++it) {
        QJsonArray pt;
        pt.append(it.key());
        pt.append(it.value());
        poCal.append(pt);
    }
    o["poCal"] = poCal;

    // The keyer speed range from the rig file (Icom 6-48 WPM, Kenwood and
    // Yaesu up to 60), so the CW bar's speed box clamps to this radio (#141).
    if (rigCaps->commands.contains(funcKeySpeed)) {
        const funcType &ks = rigCaps->commands[funcKeySpeed];
        if (ks.maxVal > ks.minVal) {
            QJsonObject r;
            r["min"] = ks.minVal;
            r["max"] = ks.maxVal;
            o["cwSpeedRange"] = r;
        }
    }
}

// The cached reading of whichever optional meter is currently polled. Only
// one of the three is ever in the queue, so at most one key appears.
void webServer::addTxMeterReadings(QJsonObject &o) const
{
    const char *key = (txMeterFunc == funcCompMeter) ? "compMeter"
                    : (txMeterFunc == funcVdMeter)   ? "vdMeter"
                    : (txMeterFunc == funcIdMeter)   ? "idMeter" : nullptr;
    if (!queue || !key) return;
    cacheItem c = queue->getCache(txMeterFunc, 0);
    if (c.value.isValid()) o[key] = c.value.toDouble();
}

// Poll whichever of Comp/Vd/Id the browser's second TX bar is showing, and
// drop the poll for the other two. SWR/ALC/power are polled unconditionally
// elsewhere, so selecting them just clears the extra poll.
void webServer::applyTxMeterPoll()
{
    if (!queue || !rigCaps) return;
    static const funcs optional[] = { funcCompMeter, funcVdMeter, funcIdMeter };
    for (funcs f : optional) {
        if (f == txMeterFunc) continue;
        queue->del(f, 0);
    }
    if (txMeterFunc != funcNone && rigCaps->commands.contains(txMeterFunc))
        queue->addUnique(priorityHighest, queueItem(txMeterFunc, true, 0));
}

// What the browser needs to draw the TONE panel: which of the three tone kinds
// this rig can do, whether the tone *frequency* is settable (the IC-905 can
// engage a tone but has no 0x1B register), and the rig's own tone tables.
void webServer::addToneCaps(QJsonObject &o) const
{
    if (!rigCaps) return;
    const bool hasTone = toneCommandsAvailable();
    o["hasCTCSS"] = hasTone && !rigCaps->ctcss.empty();
    o["hasDTCS"] = hasTone && !rigCaps->dtcs.empty()
                && rigCaps->commands.contains(funcDTCSCode);
    o["hasToneSqlType"] = rigCaps->commands.contains(funcToneSquelchType);
    o["canSetToneFreq"] = rigCaps->commands.contains(funcToneFreq);
    o["canSetTsqlFreq"] = rigCaps->commands.contains(funcTSQLFreq);
    if (hasTone && !rigCaps->ctcss.empty()) {
        QJsonArray tones;
        for (const toneInfo &t : rigCaps->ctcss) tones.append(t.tone);
        o["ctcssTones"] = tones;
    }
    if (o["hasDTCS"].toBool()) {
        QJsonArray codes;
        for (const toneInfo &t : rigCaps->dtcs) codes.append(t.tone);
        o["dtcsCodes"] = codes;
    }
}

// True when the rig can engage a tone at all — either dialect will do.
bool webServer::toneCommandsAvailable() const
{
    if (!rigCaps) return false;
    return rigCaps->commands.contains(funcToneSquelchType)
        || rigCaps->commands.contains(funcRepeaterTone)
        || rigCaps->commands.contains(funcRepeaterTSQL)
        || rigCaps->commands.contains(funcRepeaterDTCS);
}

// Collapse whichever dialect the rig speaks into a single rptAccessTxRx_t.
// Rigs with the "Tone Squelch Type" register report the combined modes
// directly; the rest are three independent booleans we fold together.
//
// Reads only the mirrored members (see the note in webserver.h) so it is safe
// to call from receiveCache(), which may hold the queue mutex.
rptAccessTxRx_t webServer::currentToneMode() const
{
    if (!rigCaps) return ratrNN;
    if (rigCaps->commands.contains(funcToneSquelchType)) return toneModeCache;
    // DTCS wins over the CTCSS pair: a rig in DTCS is not also sending a tone.
    if (toneFlagDtcs) return ratrDD;
    if (toneFlagTone && toneFlagTsql) return ratrTT;
    if (toneFlagTsql) return ratrNT;
    if (toneFlagTone) return ratrTN;
    return ratrNN;
}

// Write the mode back out in whichever dialect the rig speaks. On the boolean
// rigs every flag is written every time — leaving the previous mode's flag set
// would silently combine the two.
void webServer::applyToneMode(rptAccessTxRx_t mode)
{
    if (!queue || !rigCaps) return;
    if (rigCaps->commands.contains(funcToneSquelchType)) {
        rptrAccessData r;
        r.accessMode = mode;
        queue->addUnique(priorityImmediate,
                         queueItem(funcToneSquelchType, QVariant::fromValue<rptrAccessData>(r), false, 0));
        queue->receiveValue(funcToneSquelchType, QVariant::fromValue<rptrAccessData>(r), 0);
        return;
    }
    struct { funcs f; bool on; } flags[] = {
        { funcRepeaterTone, toneModeUsesTone(mode) },
        { funcRepeaterTSQL, toneModeUsesTsql(mode) },
        { funcRepeaterDTCS, toneModeUsesDtcs(mode) },
    };
    for (const auto &fl : flags) {
        if (!rigCaps->commands.contains(fl.f)) continue;
        queue->addUnique(priorityImmediate, queueItem(fl.f, QVariant::fromValue<bool>(fl.on), false, 0));
        queue->receiveValue(fl.f, QVariant::fromValue<bool>(fl.on), 0);
    }
    scheduleToneModeNotify();
}

// Coalesce the tone-mode notification. Three flags land as three separate
// cache updates — whether we just wrote them or the rig is answering a poll —
// and folding after each one would flash a mode nobody selected.
void webServer::scheduleToneModeNotify()
{
    if (!toneModeNotifyTimer) {
        toneModeNotifyTimer = new QTimer(this);
        toneModeNotifyTimer->setSingleShot(true);
        toneModeNotifyTimer->setInterval(60);
        connect(toneModeNotifyTimer, &QTimer::timeout, this, [this]() {
            if (wsClients.isEmpty()) return;
            QJsonObject u;
            u["type"] = "update";
            u["toneMode"] = toneModeName(currentToneMode());
            sendJsonToAll(u);
        });
    }
    toneModeNotifyTimer->start();
}

// Shared by the periodic status and the REST status document.
void webServer::addToneStatus(QJsonObject &o)
{
    if (!queue || !rigCaps || !toneCommandsAvailable()) return;
    // currentToneMode() is served from the mirrored members, so ask the queue
    // for the mode registers here — getCache() re-requests anything stale, and
    // this runs from the status build, where the queue mutex is free.
    if (rigCaps->commands.contains(funcToneSquelchType)) {
        queue->getCache(funcToneSquelchType, 0);
    } else {
        for (funcs f : { funcRepeaterTone, funcRepeaterTSQL, funcRepeaterDTCS }) {
            if (rigCaps->commands.contains(f)) queue->getCache(f, 0);
        }
    }
    o["toneMode"] = toneModeName(currentToneMode());
    if (rigCaps->commands.contains(funcToneFreq)) {
        cacheItem c = queue->getCache(funcToneFreq, 0);
        if (c.value.isValid()) o["toneFreq"] = c.value.value<toneInfo>().tone;
    }
    if (rigCaps->commands.contains(funcTSQLFreq)) {
        cacheItem c = queue->getCache(funcTSQLFreq, 0);
        if (c.value.isValid()) o["tsqlFreq"] = c.value.value<toneInfo>().tone;
    }
    if (rigCaps->commands.contains(funcDTCSCode)) {
        cacheItem c = queue->getCache(funcDTCSCode, 0);
        if (c.value.isValid()) {
            toneInfo t = c.value.value<toneInfo>();
            o["dtcsCode"] = t.tone;
            o["dtcsPolarity"] = (t.tinv ? 2 : 0) | (t.rinv ? 1 : 0);
        }
    }
}



// --- Audio Streaming ---

codecType webServer::codecByteToType(quint8 codec)
{
    switch (codec) {
    case 0x01:
    case 0x20:
        return PCMU;
    case 0x40:
    case 0x41:
        return OPUS;
    case 0x80:
        return ADPCM;
    case 0x02:
    case 0x04:
    case 0x08:
    case 0x10:
    default:
        return LPCM;
    }
}

void webServer::setLanInfo(bool isLan, bool connected)
{
    bool changed = (lanMode != isLan) || (lanConnected != connected);
    bool justConnected = connected && !lanConnected;
    lanMode = isLan;
    lanConnected = connected;
    if (!changed) return;
    QJsonObject obj;
    obj["type"] = "lanStatus";
    obj["isLan"] = lanMode;
    obj["lanConnected"] = lanConnected;
    sendJsonToAll(obj);

    // On LAN power-up, the rig caps may already be known (cached from a prior
    // session) so receiveRigCaps won't fire again. Poll both VFOs here so the
    // Sub VFO display populates without user interaction (issue #31).
    if (justConnected && rigCaps) requestVfoUpdate();
}

void webServer::setupAudio(quint8 codec, quint32 sampleRate)
{
    if (audioConfigured) {
        qInfo() << "Web: Audio already configured, skipping";
        return;
    }
    if (codec == 0 || sampleRate == 0) {
        qInfo() << "Web: Audio not available (codec=0 or sampleRate=0)";
        return;
    }

    rigCodec = codec;
    rigSampleRate = sampleRate;

    // Create audio converter in its own thread
    rxConverter = new audioConverter();
    rxConverterThread = new QThread(this);
    rxConverterThread->setObjectName("webAudioConv()");
    rxConverter->moveToThread(rxConverterThread);

    connect(this, &webServer::setupConverter, rxConverter, &audioConverter::init);
    connect(this, &webServer::sendToConverter, rxConverter, &audioConverter::convert);
    connect(rxConverter, &audioConverter::converted, this, &webServer::onRxConverted);
    connect(rxConverterThread, &QThread::finished, rxConverter, &QObject::deleteLater);

    rxConverterThread->start();

    // Input format: what the rig sends
    QAudioFormat inFormat = toQAudioFormat(codec, sampleRate);
    codecType inCodec = codecByteToType(codec);

    // Output format: 16-bit signed LE mono at the rig's sample rate
    // (browser handles any resampling needed)
    QAudioFormat outFormat;
    outFormat.setSampleRate(sampleRate);
    outFormat.setChannelCount(1);
#if (QT_VERSION < QT_VERSION_CHECK(6,0,0))
    outFormat.setSampleSize(16);
    outFormat.setSampleType(QAudioFormat::SignedInt);
    outFormat.setByteOrder(QAudioFormat::LittleEndian);
    outFormat.setCodec("audio/pcm");
#else
    outFormat.setSampleFormat(QAudioFormat::Int16);
#endif

    emit setupConverter(inFormat, inCodec, outFormat, LPCM, 5, 4);

    // TX converter: PCM Int16 (from browser) → rig codec (for transmission)
    txConverter = new audioConverter();
    txConverterThread = new QThread(this);
    txConverterThread->setObjectName("webTxConv()");
    txConverter->moveToThread(txConverterThread);

    connect(this, &webServer::setupTxConverter, txConverter, &audioConverter::init);
    connect(this, &webServer::sendToTxConverter, txConverter, &audioConverter::convert);
    connect(txConverter, &audioConverter::converted, this, &webServer::onTxConverted);
    connect(txConverterThread, &QThread::finished, txConverter, &QObject::deleteLater);

    txConverterThread->start();

    // TX: input is PCM Int16 mono (from browser), output is rig codec format
    emit setupTxConverter(outFormat, LPCM, inFormat, inCodec, 5, 4);

    txAudioConfigured = true;
    audioConfigured = true;

    createDvModem();

    // Dire Wolf packet processor thread (created once, activated on demand)
    dwProc = new DireWolfProcessor();
    dwThread = new QThread(this);
    dwThread->setObjectName("webPacket()");
    dwProc->moveToThread(dwThread);

    connect(this, &webServer::setupPacket, dwProc, &DireWolfProcessor::init);
    connect(this, &webServer::sendToPacketRx, dwProc, &DireWolfProcessor::processRx);
    connect(dwProc, &DireWolfProcessor::rxFrameDecoded, this, &webServer::onPacketRxDecoded);
    connect(dwProc, &DireWolfProcessor::txFrameDecoded, this, &webServer::onPacketTxDecoded);
    connect(dwProc, &DireWolfProcessor::txReady, this, &webServer::onPacketTxReady);
    connect(dwProc, &DireWolfProcessor::txFailed, this, &webServer::onPacketTxFailed);
    connect(dwThread, &QThread::finished, dwProc, &QObject::deleteLater);

    dwThread->start();

    // Initialize the modem at the current rig sample rate so it's ready when enabled.
    emit setupPacket(sampleRate);

    // AX.25 connected-mode: spin up the data-link state machine.  Owns
    // its own dispatcher thread internally; we just connect signals.
    if (!axProc) {
        axProc = new AX25LinkProcessor(this);
        // Connected-mode TX: ax25_link → AX25LinkProcessor → DireWolfProcessor.
        // QueuedConnection lets the dispatcher thread cross into the dwProc thread.
        connect(axProc, &AX25LinkProcessor::transmitFrameBytes,
                dwProc, &DireWolfProcessor::transmitFrameBytes,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::linkEstablished,
                this,   &webServer::onAxLinkEstablished,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::linkTerminated,
                this,   &webServer::onAxLinkTerminated,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::rxData,
                this,   &webServer::onAxRxData,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::dataAcked,
                this,   &webServer::onAxDataAcked,
                Qt::QueuedConnection);
        axProc->start();

        // APRS layer.  Lives in the webserver thread; receives decoded
        // RX frames via queued connection, broadcasts station deltas to
        // all WS clients, and asks us to TX beacons through the same
        // path packetTx uses.
        aprsProc = new AprsProcessor(this);
        connect(dwProc, &DireWolfProcessor::rxFrameDecoded,
                aprsProc, &AprsProcessor::onRxFrame,
                Qt::QueuedConnection);
        connect(aprsProc, &AprsProcessor::stationUpdated,
                this, &webServer::onAprsStationUpdated);
        connect(aprsProc, &AprsProcessor::stationsCleared,
                this, &webServer::onAprsStationsCleared);
        connect(aprsProc, &AprsProcessor::txBeaconRequested,
                this, &webServer::onAprsBeaconRequested);

        // Mirror the setupUsbAudio() startup block: load persisted
        // packet enable/mode and apply it to the processors.  Without
        // this, the LAN path leaves paclen at the static-init default
        // (128) instead of baud-scaling it via setLinkParamsForBaud.
        packetLoadSettings();
        QMetaObject::invokeMethod(axProc, "setLinkParamsForBaud", Qt::QueuedConnection,
                                  Q_ARG(int, packetMode));
        QMetaObject::invokeMethod(dwProc, "setMode", Qt::QueuedConnection,
                                  Q_ARG(int, packetMode));
        if (packetEnabled) {
            QMetaObject::invokeMethod(dwProc, "setEnabled", Qt::QueuedConnection,
                                      Q_ARG(bool, true));
        }
    }

    qInfo() << "Web: Audio configured, codec=" << Qt::hex << codec
            << "sampleRate=" << Qt::dec << sampleRate;

    // Notify already-connected web clients that audio is now available
    if (!wsClients.isEmpty()) {
        QJsonObject notify;
        notify["type"] = "audioAvailable";
        notify["available"] = true;
        notify["sampleRate"] = (int)sampleRate;
        notify["txAudioAvailable"] = true;
        sendJsonToAll(notify);
    }
}

void webServer::receiveRxAudio(audioPacket audio)
{
    if (!audioConfigured) return;
    // Forward audio whenever *any* consumer cares: browser audio clients,
    // or an active packet modem that needs samples even when no one is
    // listening to RX audio in the browser.
    bool haveConsumer = !audioClients.isEmpty();
    haveConsumer = haveConsumer || packetEnabled;
    if (!haveConsumer) return;
    if (freedvEnabled && !freedvMonitor) {
        emit sendToDvRx(audio);
    } else {
        emit sendToConverter(audio);
    }
}

// The digital voice modem, created once the audio path is up and idle until
// a mode is switched on (setFreeDV).  One object and one thread for every
// mode: setupDv gives it the mode's codec.
void webServer::createDvModem()
{
    if (dvModem) return;
    dvModem = new DvModem();
    dvThread = new QThread(this);
    dvThread->setObjectName("webDV()");
    dvModem->moveToThread(dvThread);

    connect(this, &webServer::setupDv, dvModem, &DvModem::init);
    connect(this, &webServer::sendToDvRx, dvModem, &DvModem::processRx);
    connect(this, &webServer::sendToDvTx, dvModem, &DvModem::processTx);
    connect(dvModem, &DvModem::rxReady, this, &webServer::onDvRxReady);
    connect(dvModem, &DvModem::txReady, this, &webServer::onDvTxReady);
    connect(dvModem, &DvModem::statsUpdate, this, &webServer::onDvStats);
    connect(dvModem, &DvModem::micStats, this, &webServer::onDvMicStats);
    connect(dvModem, &DvModem::rxCallsign, this, &webServer::onDvRxCallsign);
    connect(dvModem, &DvModem::txIdStatus, this, &webServer::onDvTxIdStatus);
    connect(dvModem, &DvModem::receiverStatus, this, &webServer::onDvReceiverStatus);
    connect(dvModem, &DvModem::initFailed, this, &webServer::onDvInitFailed);
    connect(dvThread, &QThread::finished, dvModem, &QObject::deleteLater);
    dvModem->setReceiver(dvReceiver_);      // its thread has not started yet
    dvModem->setMicLevelling(true);

    dvThread->start();
}

// The receiver's state, in the fields the page has always read; the offset
// and the tuning hint only for the modes that report them.
void webServer::addDvStatus(QJsonObject &o) const
{
    o["freedvSync"] = freedvSync;
    o["freedvSNR"] = (double)freedvSNR;
    // The level of the audio the decoder is given, dBFS: what the rig's
    // codec, the system's mixer or the LAN stream delivers.
    o["freedvInput"] = qRound((double)freedvInputDb);
    const DvMode *m = dvMode();
    if (m && m->hasFreqOffset)
        o["freedvFreqOffset"] = (double)freedvFreqOffset;
    if (m && m->hasMistune)
        o["freedvMistune"] = freedvMistune;
    // How loud the voice comes out of the decoder, dBFS.
    o["freedvVoice"] = qRound(freedvSync ? (double)dvVoiceMeter.levelDb() : -120.0);
    // Our over, for the page's MIC and TX gauges; null while listening.
    if (dvOverMeters) {
        const ModemTxPacer::Stats &st = modemTxPacer.stats();
        QJsonObject tx;
        tx["ms"] = (double)dvOverClock.elapsed();
        tx["mic"] = qRound((double)dvMicLevel);
        tx["heard"] = qRound((double)dvMicLoudest);
        tx["gain"] = qRound((double)dvMicGain);
        tx["clip"] = dvMicClipping;
        tx["out"] = st.slices > 0;
        tx["fault"] = st.droppedMs > 0 ? QStringLiteral("dropped")
                      : (st.dry > 0 || modemTxUsbUnderruns > 0) ? QStringLiteral("gap") : QString();
        o["freedvTx"] = tx;
    } else {
        o["freedvTx"] = QJsonValue::Null;
    }
}

QJsonObject webServer::dvStatusJson() const
{
    QJsonObject o;
    o["type"] = "freedvStatus";
    o["enabled"] = freedvEnabled;
    o["freedvMode"] = freedvModeName;
    o["freedvIdSent"] = freedvIdSent;
    addDvStatus(o);
    return o;
}

static const char kDvReceiverKey[] = "DigitalVoice/RadeReceiver";

void webServer::loadDvReceiver()
{
    const QString r = openSettings()->value(kDvReceiverKey).toString();
    if (Dv::isReceiver(r.toStdString())) dvReceiver_ = r;
}

QJsonObject webServer::dvReceiverJson(const QString &error) const
{
    QJsonObject o{{"type", "dvReceiver"}, {"dvReceiver", dvReceiver_}};
    if (!dvReceiverPending_.isEmpty()) o["pending"] = dvReceiverPending_;
    if (!error.isEmpty()) o["error"] = error;
    return o;
}

void webServer::adoptDvReceiver(const QString &receiver)
{
    if (receiver == dvReceiver_) return;
    dvReceiver_ = receiver;
    openSettings()->setValue(kDvReceiverKey, receiver);
    qInfo().noquote() << "Web: RADE V2 receiver:" << receiver;
}

// With RADE V2 on, the modem changes over while it runs and what the pages
// show follows its answer (onDvReceiverStatus); otherwise the choice waits
// in the modem for the next start.
void webServer::setDvReceiver(const QString &receiver)
{
    if (!Dv::isReceiver(receiver.toStdString())) {
        qInfo().noquote() << "Web: setDvReceiver for a receiver this build does not have:" << receiver;
        sendJsonToAll(dvReceiverJson());
        return;
    }
    const DvMode *m = dvMode();
    if (freedvEnabled && m && m->hasReceivers) dvReceiverPending_ = receiver;
    else adoptDvReceiver(receiver);
    if (dvModem) {
        dvReceiverAsked_++;
        QMetaObject::invokeMethod(dvModem, "setReceiver", Qt::QueuedConnection, Q_ARG(QString, receiver));
    } else {
        adoptDvReceiver(receiver);
        dvReceiverPending_.clear();
    }
    sendJsonToAll(dvReceiverJson());
}

// The modem's word on which receiver it runs.
void webServer::onDvReceiverStatus(const QString &receiver, const QString &error)
{
    if (dvReceiverAsked_ > 0) dvReceiverAsked_--;
    if (dvReceiverAsked_ == 0) {                // the answer to the last one asked for
        const bool news = !dvReceiverPending_.isEmpty() || receiver != dvReceiver_;
        dvReceiverPending_.clear();
        adoptDvReceiver(receiver);
        if (!news && error.isEmpty()) return;
    } else if (error.isEmpty()) {
        return;
    }
    sendJsonToAll(dvReceiverJson(error));
}

// The mode that was switched on did not start (a weights file that cannot be
// had).  It goes off again, on every page, with the reason: nothing else is
// tried in its place.
void webServer::onDvInitFailed(const QString &mode, const QString &error)
{
    if (!freedvEnabled || mode != freedvModeName) return;   // another start has followed
    disableFreeDV();
    QJsonObject o = dvStatusJson();
    o["error"] = error;
    sendJsonToAll(o);
}

// The name the mode goes by at its spotting service.
QString webServer::dvReporterMode() const
{
    const DvMode *m = dvMode();
    return m ? QString::fromLatin1(m->reporterMode) : freedvModeName;
}

bool webServer::dvOnFreedvReporter() const
{
    const DvMode *m = dvMode();
    return freedvEnabled && m && qstrcmp(m->reporter, "freedv") == 0;
}

// Mondrian, NORA and PACE are reported to another map than FreeDV's, and only
// while a radio is connected.
bool webServer::dvOnHamdv() const
{
    const DvMode *m = dvMode();
    return freedvEnabled && rigCaps && m && qstrcmp(m->reporter, "hamdv") == 0;
}

// The reporter of the mode that is on.  Never the other one: a mode is told
// to its own service only.
FreeDVReporter *webServer::dvReporter() const
{
    if (dvOnFreedvReporter()) return freedvReporter;
    if (dvOnHamdv() && hamdvReporterEnabled) return hamdvReporter;
    return nullptr;
}

// hamdv's rule: nothing heard is reported while we transmit, nor for 2 s
// after.  The FreeDV Reporter has no such rule and is left as it was.
bool webServer::dvMayReportRx() const
{
    if (!dvOnHamdv()) return true;
    return !rigTransmitting && (!dvUnkeyed.isValid() || dvUnkeyed.elapsed() >= 2000);
}

void webServer::seedDvReporter(FreeDVReporter *r)
{
    r->setStation(onAirCall(), reporterGrid);
    if (!queue) return;
    vfoCommandType t = queue->getVfoCommand(vfoA, 0, false);
    cacheItem freqCache = queue->getCache(t.freqFunc, 0);
    if (freqCache.value.isValid()) {
        freqt f = freqCache.value.value<freqt>();
        if (f.Hz > 0) r->updateFrequency(f.Hz);
    }
    cacheItem modeCache = queue->getCache(t.modeFunc, 0);
    if (modeCache.value.isValid())
        r->updateSideband(reporterSideband(modeCache.value.value<modeInfo>()));
}

// The station is on hamdv's map while the operator has switched the
// reporting on, one of its modes is on and a radio is connected; closing the
// connection is what takes it off.
void webServer::hamdvFollowMode()
{
    if (hamdvReporter && hamdvReporterEnabled && dvOnHamdv()) {
        // The station appears with its first tx_report, and a change from
        // one mode to another is told the same way.
        hamdvReporter->updateTx(dvReporterMode(), rigTransmitting);
        hamdvReporter->connectToService();
    } else if (hamdvReporter) {
        hamdvReporter->disconnectFromService();
    }
    notifyHamdvReporterStatus();
}

void webServer::onDvMicStats(float level, float loudest, float gain, bool clipping)
{
    dvMicLevel = level;
    dvMicLoudest = loudest;
    dvMicGain = gain;
    dvMicClipping = clipping;
}

void webServer::onDvRxReady(audioPacket audio)
{
    dvVoiceMeter.feed(reinterpret_cast<const qint16 *>(audio.data.constData()),
                      audio.data.size() / (int)sizeof(qint16));
    if (rxConverter) {
        // LAN path: feed into converter
        emit sendToConverter(audio);
    } else {
        // USB path: send directly to browser clients
        quint16 rateDiv = static_cast<quint16>(rigSampleRate / 1000);
        QByteArray msg;
        int headerSize = 6;
        msg.resize(headerSize + audio.data.size());
        msg[0] = 0x02;
        msg[1] = 0x00;
        quint16 seq = audioSeq++;
        memcpy(msg.data() + 2, &seq, 2);
        memcpy(msg.data() + 4, &rateDiv, 2);
        memcpy(msg.data() + headerSize, audio.data.constData(), audio.data.size());
        sendBinaryToAudioClients(msg);
    }
}

void webServer::onDvTxReady(audioPacket audio)
{
    // A frame the modem thread finished after the mode went off.
    if (!freedvEnabled) return;

    // The mode's fixed level for the rig's modulator input (DvMode::txGain),
    // the same on USB and on LAN.  No ALC loop: these are full-duty signals
    // and a loop on top drifts the power down over successive overs.
    const DvMode *m = dvMode();
    const float gain = m ? m->txGain : 0.25f;
    QByteArray scaled = audio.data;
    {
        qint16 *samples = reinterpret_cast<qint16 *>(scaled.data());
        const int count = scaled.size() / (int)sizeof(qint16);
        for (int i = 0; i < count; i++)
            samples[i] = (qint16)qBound(-32768, qRound(samples[i] * gain), 32767);
    }

    // To the rig's USB codec or to a LAN rig, by the pacer either way: the
    // encoder gives a frame at a time, and the signal must reach the rig
    // without a pause.
    if (modemTxToUsb() || txConverter)
        modemTxQueue(scaled);
}

void webServer::onDvStats(float snr, bool sync, float freqOffset, int mistune, float inputDb)
{
    if (!freedvEnabled) return;
    freedvSNR = snr;
    freedvInputDb = inputDb;
    freedvFreqOffset = freqOffset;
    const bool hintChanged = mistune != freedvMistune;
    freedvMistune = mistune;
    const bool wasSync = freedvSync;
    freedvSync = sync;
    if (sync == wasSync) {
        // The tuning hint matters exactly while there is no lock, when
        // nothing else would tell the page that it changed.
        if (hintChanged && !sync) {
            QJsonObject notify;
            notify["type"] = "freedvStatus";
            addDvStatus(notify);
            sendJsonToAll(notify);
        }
        return;
    }

    QJsonObject notify;
    notify["type"] = "freedvStatus";
    addDvStatus(notify);
    sendJsonToAll(notify);

    if (sync) {
        dvVoiceMeter.setRate((int)rigSampleRate);
        // A new signal: whoever was shown is not known to be this station.
        if (dvCallsignClearTimer) dvCallsignClearTimer->stop();
        if (!dvRxCallsign.isEmpty()) setDvRxStation(QString(), QString());
    } else if (!dvRxCallsign.isEmpty()) {
        // The over ended: the station stays readable for a while.
        dvKeepStationAWhile();
    }

    if (FreeDVReporter *r = dvReporter()) {
        if (sync) {
            // Sync acquired: send immediate report, start periodic updates
            lastReportedCallsign.clear();
            if (dvMayReportRx()) r->updateRxReport(QString(), dvReporterMode(), snr);
            startReporterSnrTimer();
        } else {
            // Sync lost: stop periodic updates
            stopReporterSnrTimer();
        }
    }
}

// The station shown goes away ten seconds from now.
void webServer::dvKeepStationAWhile()
{
    if (!dvCallsignClearTimer) {
        dvCallsignClearTimer = new QTimer(this);
        dvCallsignClearTimer->setSingleShot(true);
        connect(dvCallsignClearTimer, &QTimer::timeout, this, [this]() {
            setDvRxStation(QString(), QString());
        });
    }
    dvCallsignClearTimer->start(10000);
}

// The station the receiver is hearing, for the page ("radeCallsign" is the
// message's name from when RADE was the only mode with one).
void webServer::setDvRxStation(const QString &callsign, const QString &grid)
{
    dvRxCallsign = callsign;
    dvRxGrid = grid;
    QJsonObject notify;
    notify["type"] = "radeCallsign";
    notify["callsign"] = callsign;
    notify["grid"] = grid;
    sendJsonToAll(notify);
}

// The station ID arrives during the over where the mode streams it (RADE V2
// a block every 4.5 s, Mondrian and NORA V1 every 4.8 s), so the signal is
// normally still there.  NORA V2 sends it in pauses of the voice and at the
// end of the over: that one arrives as the signal goes, after the loss of
// lock has been told, and stays readable as long as any other.
void webServer::onDvRxCallsign(const QString &callsign, const QString &grid)
{
    if (!freedvEnabled) return;
    qInfo().noquote() << "Web: digital voice station ID:" << callsign << grid;
    if (dvCallsignClearTimer && freedvSync) dvCallsignClearTimer->stop();
    setDvRxStation(callsign, grid);
    if (!freedvSync) dvKeepStationAWhile();

    // Told as it arrives, also when the signal has just gone: NORA V2 gives
    // the callsign as the over ends, and without this report the map never
    // learns who was heard.
    lastReportedCallsign = callsign;
    if (FreeDVReporter *r = dvReporter())
        if (dvMayReportRx()) r->updateRxReport(callsign, dvReporterMode(), freedvSNR);
}

void webServer::onDvTxIdStatus(bool sent)
{
    if (sent == freedvIdSent) return;
    freedvIdSent = sent;
    if (freedvEnabled) sendJsonToAll(dvStatusJson());
}

// "waiting" replaces "connecting" when a reporter is enabled but the
// matching mode (FreeDV or FT8/FT4) is not currently active — there is
// nothing to connect to yet, so saying "connecting" would be misleading.
static QString reporterDisplayState(SpotReporter::State s, bool enabled, bool modeActive)
{
    if (!enabled) return QStringLiteral("disconnected");
    if (!modeActive) return QStringLiteral("waiting");
    switch (s) {
    case SpotReporter::Disconnected: return QStringLiteral("disconnected");
    case SpotReporter::Connecting:   return QStringLiteral("connecting");
    case SpotReporter::Connected:    return QStringLiteral("connected");
    case SpotReporter::Error:        return QStringLiteral("error");
    }
    return QStringLiteral("disconnected");
}

void webServer::notifyFreedvReporterStatus()
{
    SpotReporter::State s = freedvReporter ? freedvReporter->state()
                                           : SpotReporter::Disconnected;
    QJsonObject notify;
    notify["type"] = "reporterStatus";
    notify["enabled"] = reporterEnabled;
    notify["state"] = reporterDisplayState(s, reporterEnabled, dvOnFreedvReporter());
    sendJsonToAll(notify);
}

void webServer::notifyHamdvReporterStatus()
{
    SpotReporter::State s = hamdvReporter ? hamdvReporter->state()
                                          : SpotReporter::Disconnected;
    QJsonObject notify;
    notify["type"] = "hamdvReporterStatus";
    notify["enabled"] = hamdvReporterEnabled;
    notify["state"] = reporterDisplayState(s, hamdvReporterEnabled, dvOnHamdv());
    // Why the map would not take the station: no locator, or its own word.
    if (hamdvReporterEnabled && dvOnHamdv()) {
        if (onAirCall().isEmpty() || reporterGrid.isEmpty())
            notify["refused"] = QStringLiteral("needs a callsign and a locator");
        else if (hamdvReporter && !hamdvReporter->refusal().isEmpty())
            notify["refused"] = hamdvReporter->refusal();
    }
    sendJsonToAll(notify);
}

void webServer::notifyPskReporterStatus()
{
    SpotReporter::State s = pskReporter ? pskReporter->state()
                                        : SpotReporter::Disconnected;
    QJsonObject notify;
    notify["type"] = "pskReporterStatus";
    notify["enabled"] = pskReporterEnabled;
    notify["state"] = reporterDisplayState(s, pskReporterEnabled, digiActive);
    sendJsonToAll(notify);
}

void webServer::onReporterStateChanged(int /*state*/)
{
    notifyFreedvReporterStatus();
}

void webServer::onPskReporterStateChanged(int /*state*/)
{
    notifyPskReporterStatus();
}

void webServer::onHamdvReporterStateChanged(int /*state*/)
{
    notifyHamdvReporterStatus();
}

void webServer::startReporterSnrTimer()
{
    if (!reporterSnrTimer) {
        reporterSnrTimer = new QTimer(this);
        connect(reporterSnrTimer, &QTimer::timeout, this, [this]() {
            FreeDVReporter *r = dvReporter();
            if (r && freedvSync && dvMayReportRx())
                r->updateRxReport(lastReportedCallsign, dvReporterMode(), freedvSNR);
        });
    }
    // hamdv asks for a report about once a second; the FreeDV Reporter gets
    // one every four, as before.
    reporterSnrTimer->start(dvOnHamdv() ? 1000 : 4000);
}

void webServer::stopReporterSnrTimer()
{
    if (reporterSnrTimer)
        reporterSnrTimer->stop();
    lastReportedCallsign.clear();
}

// 20 ms of mono 16-bit PCM at the rig's rate: the slice a LAN rig takes
// its TX audio in (1920 bytes at 48 kHz, two UDP packets of 1364 + 556).
int webServer::lanTxChunkBytes() const
{
    const quint32 rate = rigSampleRate ? rigSampleRate : 48000;
    return (int)(rate / 50) * (int)sizeof(qint16);
}

// A digital voice over of ours is finished: the log says what the rig made
// of the signal.  The modem
// signal goes out at a fixed level (DvMode::txGain); the power that makes
// depends on the rig's mod level and, on USB, on the system's own volume
// for the codec, and nothing else tells the operator when that is low.
void webServer::dvOverEnded()
{
    if (!dvOverMeters) return;
    dvOverMeters = false;
    const cacheItem level = queue ? queue->getCache(micLevelFunc(), 0) : cacheItem();
    qInfo().noquote() << QStringLiteral("Web: digital voice over - power meter peak %1, ALC meter peak %2, %3 mod level %4")
                             .arg(dvOverPower, 0, 'f', 2).arg(dvOverAlc, 0, 'f', 2)
                             .arg(micLevelFunc() == funcLANModLevel ? "LAN" : "USB")
                             .arg(level.value.isValid()
                                      ? QStringLiteral("%1 %").arg(qRound(level.value.toInt() * 100.0 / 255.0))
                                      : QStringLiteral("not read"));
}

bool webServer::modemTxToUsb() const
{
    return usbAudioOutput && txAudioConfigured;
}

// The over is out, or dropped: forget what the pacer holds, say how it went.
void webServer::modemTxReset()
{
    if (modemTxTimer) modemTxTimer->stop();
    const ModemTxPacer::Stats &st = modemTxPacer.stats();
    if (st.slices > 0) {
        const int sliceMs = modemTxPacer.fill() ? 10 : 20;
        qInfo().noquote() << QStringLiteral("Web: %1 modem TX - %2 s sent in %3 slices, encoder ran dry %4 time(s), "
                                            "longest tick gap %5 ms, at most %6 ms behind the clock, %7 slow tick(s), "
                                            "cushion %8 ms")
                                 .arg(modemTxPacer.fill() ? "USB" : "LAN")
                                 .arg(st.slices * sliceMs / 1000.0, 0, 'f', 1).arg(st.slices)
                                 .arg(st.dry).arg(st.maxGapMs).arg(st.maxLagMs).arg(st.slowTicks)
                                 .arg(modemTxPacer.cushionMs())
                             + (modemTxPacer.fill()
                                    ? QStringLiteral(", sound device ran empty %1 time(s)").arg(modemTxUsbUnderruns)
                                    : QString());
    }
    modemTxReleaseUsb();
    modemTxPacer.reset();
    modemTxLogged = false;
}

// The rig's USB codec, started for an over and stopped at its end.
//
// The pacer writes by the wall clock; the device takes what it plays a
// period at a time, and holds a reserve of silence so that neither its
// period nor a timer tick that comes late empties it: two periods, 150 ms at
// least.  The period is the device's own: 10 or 20 ms on most, 43 ms on a
// Mac's loopback device (2026-12-28; see MODEM_USB_MAC_BUFFER_MS).
//
// A fresh start for every over keeps what the device holds known: over
// hours of a device kept fed with silence its clock and ours drift apart.
bool webServer::modemTxStartUsb()
{
    modemTxReleaseUsb();
    if (usbAudioOutput->state() != QAudio::StoppedState) {
        usbAudioOutput->reset();        // the mic path's session: nothing in it is ours to play
        if (usbAudioOutput->state() != QAudio::StoppedState) usbAudioOutput->stop();
    }
    usbAudioOutputDevice = nullptr;
    usbTxReset();

    usbAudioOutputDevice = usbAudioOutput->start();
    if (!usbAudioOutputDevice) {
        qWarning() << "Web: digital voice TX: the audio device did not start";
        freedvTxActive = false;
        return false;
    }
    modemTxUsbHeld = true;
    modemTxUsbUnderruns = 0;
    modemTxUsbPrimedAt = modemTxClock.isValid() ? modemTxClock.elapsed() : 0;
    freedvTxActive = true;
    txAudioActive = true;
    preTxBuffering = false;
    const int msBytes = lanTxChunkBytes() / 20 * qMax(1, usbOutputChannels);
    modemTxUsbCapacity = int(usbAudioOutput->bytesFree());
    const int primed = modemTxPrimeUsb();
    qInfo().noquote() << QStringLiteral("Web: digital voice TX started, sound device buffer %1 ms, period %2 ms, "
                                        "%3 ms of silence ahead")
                             .arg(modemTxUsbCapacity / msBytes)
                             .arg(modemTxUsbPeriodBytes() / msBytes).arg(primed);
    return true;
}

// What the sound device takes at a time, in its own bytes (all channels).
// 20 ms where the backend does not say, or says something odd.
int webServer::modemTxUsbPeriodBytes() const
{
    const int msBytes = lanTxChunkBytes() / 20 * qMax(1, usbOutputChannels);
    int bytes = 0;
#if (QT_VERSION < QT_VERSION_CHECK(6,0,0))
    if (usbAudioOutput) bytes = usbAudioOutput->periodSize();
#endif
    if (bytes < 5 * msBytes || bytes > 100 * msBytes) bytes = 20 * msBytes;
    return bytes;
}

// The device's reserve of silence: two of its periods, 150 ms at least, and
// no more than two thirds of the room it has.  Returns the ms written.
int webServer::modemTxPrimeUsb()
{
    if (!usbAudioOutput || !usbAudioOutputDevice) return 0;
    const int ch = qMax(1, usbOutputChannels);
    const int msBytes = lanTxChunkBytes() / 20 * ch;
    int bytes = qMax(MODEM_USB_PREFILL_MS * msBytes, 2 * modemTxUsbPeriodBytes());
    bytes = qMin(bytes, int(usbAudioOutput->bytesFree()) * 2 / 3);
    bytes -= bytes % (2 * ch);
    if (bytes <= 0) return 0;
    usbAudioOutputDevice->write(QByteArray(bytes, 0));
    return bytes / msBytes;
}

// The over has left the device (or was dropped): stop it, without waiting
// for the silence it still holds, and give it back as the microphone path
// and the packet modem know it.
void webServer::modemTxReleaseUsb()
{
    if (!modemTxUsbHeld) return;
    modemTxUsbHeld = false;
    if (usbAudioOutput) {
        if (usbAudioOutput->state() != QAudio::StoppedState) {
            usbAudioOutput->reset();
            if (usbAudioOutput->state() != QAudio::StoppedState) usbAudioOutput->stop();
        }
    }
    usbAudioOutputDevice = nullptr;
    usbTxReset();
    // A microphone still streaming starts the device again by its own
    // pre-buffer, should digital voice be switched off under it.
    if (micActiveClient && usbAudioOutput) {
        preTxBuffer.clear();
        preTxBuffering = true;
    }
}

// Digital voice modem audio for the rig.  The encoder emits whole modem
// frames (RADE V2 40 ms, NORA and Mondrian 120 ms; RADE V1 was 120 ms), as
// the microphone brings the audio for them: in bursts, over a network.
//
// A LAN rig: sent on as they came, in one block, the IC-705 and IC-9700
// keyed in RADE V1 with no modulation at all while FT8 worked on the same
// link (#158); the IC-7610 did the same on the browser's 2.7 ms mic frames
// (#72).  What those rigs take is what wfview's mic, our mic path and the
// packet modem send: 20 ms slices.  The steady clock is a choice, not a
// proven need: the IC-705 also took a tone as six slices at once every
// 120 ms (keyed, 2026-11-19).
//
// The rig's USB codec: the drain used to write 10 ms a timer tick from the
// moment the first frame came, with nothing in hand, and silence whenever
// the next frame was not there yet.  A frame 10 ms late was 10 ms of
// silence in the signal, in the first seconds of every over, and each cost
// a NORA V2 receiver seconds of speech; ticks that came late left audio
// behind for good, and the unkey, timed for an empty buffer, cut the
// end-of-over signal off (2026-12-28).
//
// So the frames queue in the pacer and modemTxDrain() sends them by the
// wall clock, a cushion behind the encoder.
void webServer::modemTxQueue(const QByteArray &pcm)
{
    if (pcm.isEmpty()) return;
    const bool usb = modemTxToUsb();
    const int sliceMs = usb ? 10 : 20;
    const int sliceBytes = lanTxChunkBytes() * sliceMs / 20;
    if (!modemTxClock.isValid()) modemTxClock.start();
    if (!modemTxPacer.running()
            && (modemTxPacer.sliceBytes() != sliceBytes || modemTxPacer.fill() != usb))
        modemTxPacer.configure(sliceBytes, sliceMs, usb);

    // The sound device runs from the first frame of an over to its end.
    if (usb && !modemTxPacer.running() && !modemTxStartUsb()) return;

    const int dropped = modemTxPacer.push(pcm, modemTxClock.elapsed());
    if (dropped) {
        // Behind the clock: the drain did not get the slices out in time.
        // Not behind: more audio came in than real time.
        qInfo().noquote() << QStringLiteral("Web: %1 modem TX backlog, dropping the oldest audio, %2 ms "
                                            "(drain %3 ms behind the clock, longest tick gap %4 ms)")
                                 .arg(usb ? "USB" : "LAN").arg(dropped)
                                 .arg(modemTxPacer.lagMs(modemTxClock.elapsed()))
                                 .arg(modemTxPacer.stats().maxGapMs);
    }

    if (!modemTxTimer) {
        modemTxTimer = new QTimer(this);
        modemTxTimer->setTimerType(Qt::PreciseTimer);
        connect(modemTxTimer, &QTimer::timeout, this, &webServer::modemTxDrain);
    }
    if (!modemTxTimer->isActive()) modemTxTimer->start(10);
    if (!modemTxLogged) {
        modemTxLogged = true;
        qInfo().noquote() << QStringLiteral("Web: %1 modem TX - first frame from the encoder, %2 bytes, "
                                            "pacing in %3 byte slices, %4 ms behind")
                                 .arg(usb ? "USB" : "LAN").arg(pcm.size()).arg(sliceBytes)
                                 .arg(modemTxPacer.cushionMs());
    }
}

void webServer::modemTxDrain()
{
    const qint64 now = modemTxClock.elapsed();
    if (modemTxPacer.fill()) {
        if (!usbAudioOutput || !usbAudioOutputDevice) return;
        // The device ran empty: a tick that came later than what it held.
        // What it plays next is that much late, and with nothing in hand
        // every late tick after this one would be another hole, so it is
        // given its reserve again.
        if (usbAudioOutput->state() == QAudio::IdleState
                && usbAudioOutput->error() == QAudio::UnderrunError
                && now - modemTxUsbPrimedAt > 200) {
            modemTxUsbUnderruns++;
            modemTxUsbPrimedAt = now;
            modemTxPrimeUsb();
        }
        // No more than the device has room for: a write it cannot take
        // whole is cut short, and what is cut is missing from the signal.
        const int room = usbAudioOutput->bytesFree()
                         / (modemTxPacer.sliceBytes() * qMax(1, usbOutputChannels));
        if (room < 1) return;
        const QVector<QByteArray> slices = modemTxPacer.take(now, qMin(room, MODEM_USB_CATCHUP_SLICES));
        for (const QByteArray &slice : slices)
            txWritePcmFrame(slice, /*applyGain=*/false);
        return;
    }

    // A few slices a tick at most: enough to catch up after a late timer
    // (a busy web thread, a laptop's power saving), not a long burst.
    const QVector<QByteArray> slices = modemTxPacer.take(now, MODEM_LAN_CATCHUP_SLICES);
    for (const QByteArray &slice : slices) {
        audioPacket pkt;
        pkt.data = slice;
        pkt.time = QTime::currentTime();
        pkt.sent = 0;
        pkt.volume = 1.0;
        emit sendToTxConverter(pkt);
    }
    // The encoder stopped (the over ended, or its input stalled).  The next
    // frame starts the clock again, cushion included.
    if (!modemTxPacer.running()) modemTxTimer->stop();
}

// From now until what the pacer holds, the end-of-over signal last, has
// left the rig.
int webServer::modemTxUnkeyMs()
{
    const qint64 now = modemTxClock.isValid() ? modemTxClock.elapsed() : 0;
    int ms = modemTxPacer.msUntilSent(now, 0);
    if (modemTxToUsb()) {
        // Behind what the device holds: the prefill, more after late ticks
        // were made up for.  Then the codec and the rig's own audio path.
        const int msBytes = lanTxChunkBytes() / 20 * qMax(1, usbOutputChannels);
        const int held = (modemTxUsbCapacity - int(usbAudioOutput->bytesFree())) / msBytes;
        ms += qBound(MODEM_USB_PREFILL_MS, held, 500) + 110;
    } else {
        // The rig buffers what it gets (150 ms by our TX latency setting).
        ms += 150 + 60;
    }
    return qMax(300, ms);
}

void webServer::onPacketRxDecoded(int chan, QJsonObject frame)
{
    QJsonObject msg = frame;
    msg["type"] = "packetRxFrame";
    msg["chan"] = chan;
    msg["ts"] = QDateTime::currentMSecsSinceEpoch();
    sendJsonToAll(msg);

    qInfo() << "Web: packet RX chan=" << chan
            << "src=" << frame.value("src").toString()
            << "dst=" << frame.value("dst").toString()
            << "info=" << frame.value("info").toString();
}

void webServer::onPacketTxDecoded(int chan, QJsonObject frame)
{
    QJsonObject msg = frame;
    msg["type"] = "packetRxFrame";   // shared handler in the web UI
    msg["chan"] = chan;
    msg["tx"] = true;
    msg["ts"] = QDateTime::currentMSecsSinceEpoch();
    sendJsonToAll(msg);
}

void webServer::onAprsStationUpdated(QJsonObject station)
{
    // Already has type="aprsStation" set inside the processor.
    sendJsonToAll(station);
}

void webServer::onAprsStationsCleared()
{
    QJsonObject msg;
    msg["type"] = "aprsSnapshot";
    msg["stations"] = QJsonArray();
    sendJsonToAll(msg);
}

// The mod level the page's MIC slider stands for, and the one the digital
// modes hold at DIGI_MOD_LEVEL: that of the input our TX audio goes in by.
// A LAN rig takes it on its LAN / WLAN input, which has a level of its own
// in the rig's menu; the USB level the slider used to write there did
// nothing at all (#158).
funcs webServer::micLevelFunc() const
{
    if (lanMode && rigCaps && rigCaps->commands.contains(funcLANModLevel))
        return funcLANModLevel;
    return funcUSBModLevel;
}

// Pick the DATA MOD OFF input matching our audio transport: LAN when
// LAN-connected, otherwise USB. The LAN input is matched by name
// ("LAN"/"WLAN") — its numeric type is inconsistent across rig files
// (inputLAN on the IC-7610, but inputMICACCA on the IC-9700/IC-7300 MK2),
// whereas the name is uniform. Fall back to USB if the rig lists no LAN
// input. (issue #72)
bool webServer::pickDataModInput(rigInput &out) const
{
    if (!rigCaps) return false;
    if (lanMode) {
        for (const rigInput &inp : rigCaps->inputs) {
            if (inp.name.contains("LAN", Qt::CaseInsensitive)) {
                out = inp;
                return true;
            }
        }
    }
    for (const rigInput &inp : rigCaps->inputs) {
        if (inp.type == inputUSB) {
            out = inp;
            return true;
        }
    }
    return false;
}

// Route the radio's modulator to our audio transport before a packet TX.
// The mic path does this in enableMic, but packet TX (APRS beacons,
// terminal sessions) never involves the mic — without this the radio
// keys up with the DATA MOD OFF input pointing at MIC/USB while the
// AFSK arrives over LAN, transmitting a dead carrier.
void webServer::queuePacketModInput()
{
    holdCompressorForDigitalTx("packet");
    rigInput modInput;
    if (!queue || !pickDataModInput(modInput)) return;
    queue->addUnique(priorityImmediate,
                     queueItem(funcDATAOffMod,
                               QVariant::fromValue<rigInput>(modInput), false, 0));
    if (!packetModInputLogged) {
        packetModInputLogged = true;
        qInfo() << "Web: Set DATA MOD OFF to" << modInput.name << "for packet TX";
    }
}

// wfweb's digital modes transmit in plain USB / LSB, where the rig keeps the
// operator's voice processing, so a COMP left on for voice stays in the path:
// it distorts RADE's OFDM and shifts the level of an FT8 tone. The older
// Icoms force it OFF only in the SSB data modes (IC-7600, IC-7100, IC-9100,
// IC-785x manuals); the IC-7300-generation manuals state no such rule and
// list COMP as a data-mode preset item. Off for the over, back on after it
// (#147).
// SSB only: COMP does nothing in the other modes.
void webServer::holdCompressorForDigitalTx(const char *why)
{
    if (!queue || !rigCaps) return;
    cacheItem mode = operatingModeCache(queue->getVfoCommand(vfoA, 0, false));
    rigMode_t mk = mode.value.isValid() ? mode.value.value<modeInfo>().mk : modeUnknown;
    if (mk != modeUSB && mk != modeLSB)
        return;
    if (!compHeld && rigCaps->commands.contains(funcCompressor)) {
        cacheItem comp = queue->getCache(funcCompressor, 0);
        if (!comp.value.isValid()) {
            // Not read yet (getCache() has just asked): leave it alone rather
            // than guess; a guess could leave the operator's COMP off for good.
            qInfo() << "Web: compressor state unknown, left as is for" << why << "TX";
        } else {
            compHeld = true;
            compRestoreOn = comp.value.toBool();
            if (compRestoreOn) {
                queue->addUnique(priorityImmediate, queueItem(funcCompressor, QVariant::fromValue<uchar>(0), false, 0));
                qInfo() << "Web: speech compressor OFF for" << why << "TX";
            }
        }
    }
    // After COMP: the transmit filter read is the one of that state.
    holdTxBandwidth(why);
}

// Queued after the unkey, so the rig is back on receive when COMP returns.
void webServer::releaseCompressorHold()
{
    // First, while COMP is still off: the filter goes back where it was read.
    releaseTxBandwidth();
    if (!compHeld) return;
    compHeld = false;
    if (compRestoreOn && queue) {
        queue->addUnique(priorityImmediate, queueItem(funcCompressor, QVariant::fromValue<uchar>(1), false, 0));
        qInfo() << "Web: speech compressor restored ON";
    }
    compRestoreOn = false;
}

// Plain USB / LSB also keeps the rig's SSB transmit filter in the path (TBW:
// WIDE / MID / NAR, CI-V 16 58 = 0 / 1 / 2). On NAR, 500-2500 Hz by default,
// an FT8 tone below 500 or above 2500 Hz left the IC-7300 with next to no
// power, and the ALC loop cannot make up for a filter (2026-11-16). WIDE for
// the over (100-2900 Hz by default), the operator's setting back after it.
// The rig keeps one setting with COMP on and another with COMP off, so it is
// read here, after the COMP switch: the reply is the setting of the state the
// over runs in, and it comes a few tens of ms after the key (tbwHoldPoll).
static const char *tbwName(int v)
{
    return v == 0 ? "WIDE" : v == 1 ? "MID" : v == 2 ? "NAR" : "?";
}

void webServer::holdTxBandwidth(const char *why)
{
    if (tbwHeld || !queue || !rigCaps || !rigCaps->commands.contains(funcSSBTXBandwidth))
        return;
    tbwHeld = true;
    tbwAwait = true;
    tbwRestore = -1;
    // Always from step 0, COMP switched for this over or not: a COMP set of
    // the operator's may still be waiting in the queue. A set is in the cache
    // as it is queued, so the COMP state read here can be seconds ahead of the
    // rig, and a filter read sent meanwhile is the other state's (the macOS
    // runner, 2026-11-17: the hold took NAR from the COMP-on setting, put it
    // "back" on a filter that was WIDE, and wrote MID into the COMP-off slot).
    tbwPhase = 0;
    tbwHoldPoll(why, 0);
}

// The read of the filter for a held over, in three steps. The FUNC TBW tile
// reads the filter too (the status, and after every COMP change), and with
// COMP switched for this over such a read may be queued or on the wire from
// before the switch: its reply is the other setting, and behind a busy queue
// it can be seconds late (a server just started; the hold then set WIDE from
// the COMP-on setting and put that one back in the COMP-off slot).
//   0  a COMP set is still in the queue (the hold's, or the operator's from
//      just before the key): wait until it has gone out;
//   1  100 ms for a reply already on its way to land;
//   2  ask (a read still pending goes out after the switch now, add() keeps
//      it), then wait for a read *sent* from here on to be answered: the
//      queue stamps a read's req as it goes out, the reply after it.
// cacheUpdated only fires on a changed value, hence the polling: every 40 ms
// for the first second, then four times a second, as long as the over lasts.
void webServer::tbwHoldPoll(const char *why, int tries)
{
    if (!tbwHeld || !tbwAwait || !queue) return;
    auto again = [this, why, tries](int ms) {
        QTimer::singleShot(ms, this, [this, why, tries]() { tbwHoldPoll(why, tries + 1); });
    };
    const int pace = tries < 25 ? 40 : 250;
    if (tbwPhase == 0) {
        bool pending = false;
        auto *items = queue->getQueueItems();
        for (auto it = items->cbegin(); it != items->cend(); ++it) {
            if (it->command == funcCompressor && it->param.isValid()) { pending = true; break; }
        }
        queue->unlockMutex();
        if (pending) { again(pace); return; }
        tbwPhase = 1;
        again(100);
        return;
    }
    if (tbwPhase == 1) {
        tbwPhase = 3;
        tbwAskedAt = QDateTime::currentDateTime();
        queue->add(priorityImmediate, funcSSBTXBandwidth, false, 0);
        again(40);
        return;
    }
    cacheItem t = queue->getCache(funcSSBTXBandwidth, 0);
    if (!t.value.isValid() || !t.req.isValid() || !t.reply.isValid()
        || t.req < tbwAskedAt || t.reply < t.req) {
        again(pace);
        return;
    }
    tbwAwait = false;
    const int v = t.value.toInt();
    if (v == 0) return;   // WIDE already: nothing to do, nothing to undo
    tbwRestore = v;
    queue->addUnique(priorityImmediate, queueItem(funcSSBTXBandwidth, QVariant::fromValue<uchar>(0), false, 0));
    qInfo() << "Web: SSB TX bandwidth" << tbwName(v) << "-> WIDE for" << why << "TX";
}

void webServer::releaseTxBandwidth()
{
    if (!tbwHeld) return;
    tbwHeld = false;
    tbwAwait = false;
    if (tbwRestore > 0 && queue) {
        queue->addUnique(priorityImmediate, queueItem(funcSSBTXBandwidth, QVariant::fromValue<uchar>(uchar(tbwRestore)), false, 0));
        qInfo() << "Web: SSB TX bandwidth restored to" << tbwName(tbwRestore);
    }
    tbwRestore = -1;
}

// Beacon TX: AprsProcessor asked us to transmit a UI frame.  Mirror the
// packetTx command path so PTT / draining / status messages stay
// consistent with operator-initiated TX.
void webServer::onAprsBeaconRequested(QString src, QString dst,
                                      QStringList path, QString info)
{
    // A scheduled beacon has no operator to refuse: TX inhibit, or a band
    // nobody transmits on, drops it here.
    const QString blocked = txBlockedReason();
    if (!blocked.isEmpty()) {
        qInfo().noquote() << "Web: APRS beacon dropped," << blocked;
        return;
    }
    if (!packetEnabled || !dwProc) {
        qWarning() << "Web: APRS beacon dropped — packet modem not enabled";
        return;
    }
    if (!(txAudioConfigured && usbAudioOutput) && !txConverter) {
        qWarning() << "Web: APRS beacon dropped — TX audio not configured";
        return;
    }
    if (packetTxBusy || freedvTxActive) {
        qInfo() << "Web: APRS beacon dropped — TX already in progress";
        return;
    }
    if (src.isEmpty() || dst.isEmpty() || info.isEmpty()) return;

    QString monitor = src + ">" + dst;
    if (!path.isEmpty()) monitor += "," + path.join(",");
    monitor += ":" + info;

    packetTxBusy = true;
    queuePacketModInput();
    queue->add(priorityImmediate,
               queueItem(funcTransceiverStatus,
                         QVariant::fromValue<bool>(true), false, uchar(0)));
    queue->addUnique(priorityHighest,
                     queueItem(funcALCMeter, true, 0));

    QMetaObject::invokeMethod(dwProc, "transmitFrame", Qt::QueuedConnection,
                              Q_ARG(QString, monitor));

    QJsonObject notify;
    notify["type"] = "packetTxStarted";
    notify["monitor"] = monitor;
    sendJsonToAll(notify);
    qInfo().noquote() << "Web: APRS beacon TX queued:" << monitor;
}

// Receives the complete encoded burst for a single AX.25 frame (entire
// preamble+frame+postamble in one audioPacket).  USB path: appends to the
// PKT-owned packetUsbTxBuffer and lets drainPacketUsbTxBuffer feed ALSA
// in 10 ms slices; the radio is unkeyed when QAudioOutput goes
// IdleState (queue underran), gated by packetTxAwaitingIdle.  LAN path:
// 20 ms slices into the TX converter, unkey 50 ms after the last chunk.
// packetTxBusy is held high across both paths until the radio is unkeyed.
void webServer::onPacketTxReady(audioPacket audio)
{
    // TX inhibit, or a band nobody transmits on.  The commands that start a
    // packet transmission are refused at the gate; what arrives here with
    // nobody behind it is the link layer's own (the answer to an inbound
    // connect on a registered call, acknowledgements, retries, the next
    // frame of a file transfer), which used to key the rig all the same
    // (2026-11-21).  The frame is dropped: the far end retries and the link
    // times out, which is what an inhibited station looks like on the air.
    if (sharedMode_) {
        const QString blocked = txBlockedReason();
        if (!blocked.isEmpty()) {
            const qint64 now = QDateTime::currentMSecsSinceEpoch();
            if (now - packetInhibitLoggedMs_ > 60000) {
                packetInhibitLoggedMs_ = now;
                qInfo().noquote() << "Web: packet frame dropped," << blocked;
            }
            // A burst on its way out ends by itself in a second or two.  A
            // key raised for this very frame (packetTx, a beacon) has no
            // audio coming any more: release it.
            const bool draining = packetUsbTxActive || !packetUsbTxBuffer.isEmpty() || !packetLanTxBuffer.isEmpty()
                                  || (packetLanTxTimer && packetLanTxTimer->isActive());
            if (packetTxBusy && !draining) onPacketTxFailed(blocked);
            // A file being sent is pumped a frame at a time from this very
            // function: with its frame dropped it would wait for ever.
            if (TerminalSession *x = yappFindActiveTxXfer()) {
                const QJsonObject e = termScrollbackEntry(QStringLiteral("info"),
                    QString("*** Transfer stopped: %1").arg(blocked).toUtf8());
                termAppendScrollback(x, e);
                termBroadcastData(x->sid, e);
                xferBroadcastEnd(x, /*aborted=*/true);
                x->xfer = XferState{};
            }
            return;
        }
    }

    // Tee the TX PCM to audio clients for waterfall visualisation.  Radios
    // mute their RX path while keyed, so the browser otherwise sees pure
    // silence during TX — the web UI feeds this back into the same analyser
    // so the TX signal is visible.  Binary format mirrors RX (msgType 0x04):
    //   [0x04][0x00][seq_u16LE][rateDiv_u16LE][PCM_Int16LE...]
    if (!audioClients.isEmpty() && !audio.data.isEmpty()) {
        quint32 rate = rigSampleRate ? rigSampleRate : 48000;
        quint16 rateDiv = static_cast<quint16>(rate / 1000);
        QByteArray msg;
        int headerSize = 6;
        msg.resize(headerSize + audio.data.size());
        msg[0] = 0x04;
        msg[1] = 0x00;
        quint16 seq = audioSeq++;
        memcpy(msg.data() + 2, &seq, 2);
        memcpy(msg.data() + 4, &rateDiv, 2);
        memcpy(msg.data() + headerSize, audio.data.constData(), audio.data.size());
        sendBinaryToAudioClients(msg);
    }

    // If a connected-mode file transfer is in progress, this audio burst
    // is the encoding of the YAPP frame we queued last — advance
    // progress and pump the next one.  Doing it here (rather than on a
    // Qt timer) keeps at most one frame in ax25_link's queue, so Abort
    // doesn't leave a long tail of pre-queued frames on the air.
    if (TerminalSession *x = yappFindActiveTxXfer()) {
        x->xfer.framesSent++;
        if (x->xfer.framesPlanned > 0) {
            x->xfer.done = qMin<qint64>(x->xfer.total,
                (qint64)x->xfer.total * x->xfer.framesSent / x->xfer.framesPlanned);
        }
        xferBroadcastProgress(x);

        if (x->xfer.framesSent >= x->xfer.framesPlanned) {
            // EF audio just left the encoder.  Don't tear down yet —
            // YAPP says the transfer is only complete when the peer's
            // AF (ACK 0x03) arrives confirming they got the whole file.
            // The AF handler in yappHandleFrame() does the real
            // completion (broadcast end, scrollback "File sent",
            // clear xfer).  yappFindActiveTxXfer() gates on
            // phase == "active", so this transition stops the pump.
            x->xfer.phase = QStringLiteral("awaiting_af");
            QByteArray info = QStringLiteral("*** All frames sent — awaiting AF from peer").toUtf8();
            QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
            termAppendScrollback(x, e);
            termBroadcastData(x->sid, e);
            qInfo().noquote() << "Web: YAPP TX awaiting AF" << x->sid
                              << x->xfer.name << x->xfer.total << "B";

            // Safety net: if AF never arrives, declare failed after
            // 60 s.  Mirrors the awaiting_rr timer in yappSendFile.
            QString sid = x->sid;
            QTimer::singleShot(60000, this, [this, sid]() {
                TerminalSession *cur = termSessions.value(sid, nullptr);
                if (!cur || !cur->xfer.active) return;
                if (cur->xfer.phase != "awaiting_af") return;
                QByteArray info = QStringLiteral("*** No AF from peer — transfer may have failed").toUtf8();
                QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
                termAppendScrollback(cur, e);
                termBroadcastData(cur->sid, e);
                xferBroadcastEnd(cur, /*aborted=*/true);
                cur->xfer = XferState{};
                qWarning().noquote() << "Web: YAPP TX AF timeout" << sid;
            });
        } else {
            yappPumpNextFrame(x);
        }
    }

    auto unkey = [this]() {
        if (queue) {
            queue->add(priorityImmediate,
                       queueItem(funcTransceiverStatus,
                                 QVariant::fromValue<bool>(false), false, uchar(0)));
            queue->del(funcALCMeter, 0);
            releaseCompressorHold();
        }
    };

    // Key PTT if no burst is currently in flight.  The packetTx command
    // does this itself before invoking transmitFrame, so packetTxBusy
    // is already true on that path; for connected-mode TX (AX25LinkProcessor
    // → transmitFrameBytes), nothing has keyed the radio yet, so do it
    // here.  Drain logic (drainPacketUsbTxBuffer / drainPacketLanTxBuffer)
    // handles the unkey when the buffer empties.
    if (!packetTxBusy) {
        if (queue) {
            queuePacketModInput();
            queue->add(priorityImmediate,
                       queueItem(funcTransceiverStatus,
                                 QVariant::fromValue<bool>(true), false, uchar(0)));
            queue->addUnique(priorityHighest,
                             queueItem(funcALCMeter, true, 0));
        }
        packetTxBusy = true;
    }

    // LAN path: route through the TX converter instead of USB output.
    // The Opus encoder inside audioConverter only accepts specific frame
    // sizes (2.5 / 5 / 10 / 20 / 40 / 60 ms at sample rate), so a single
    // multi-hundred-ms blob would be dropped.  Chunk into 20 ms slices
    // and emit them at wall-clock rate — matches the mic path and keeps
    // the rig's UDP audio jitter buffer happy.
    if (!usbAudioOutput || !txAudioConfigured) {
        if (txConverter) {
            quint32 rate = rigSampleRate ? rigSampleRate : 48000;
            packetLanTxChunkBytes = (int)(rate / 50) * (int)sizeof(qint16);
            // APPEND — multiple YAPP frames arrive back-to-back during a
            // file transfer; replacing the buffer here would truncate any
            // audio still being drained from the previous frame and garble
            // the on-air stream, triggering AX.25 retries.  Timer only
            // starts on the first frame; subsequent calls just extend the
            // playout.
            bool wasIdle = packetLanTxBuffer.isEmpty()
                           && (!packetLanTxTimer || !packetLanTxTimer->isActive());
            packetLanTxBuffer.append(audio.data);
            if (!packetLanTxTimer) {
                packetLanTxTimer = new QTimer(this);
                packetLanTxTimer->setTimerType(Qt::PreciseTimer);
                connect(packetLanTxTimer, &QTimer::timeout,
                        this, &webServer::drainPacketLanTxBuffer);
            }
            qInfo() << "Web: Packet LAN TX"
                    << (wasIdle ? "started" : "appended")
                    << "bytes=" << audio.data.size()
                    << "total=" << packetLanTxBuffer.size()
                    << "chunkBytes=" << packetLanTxChunkBytes;
            if (wasIdle) packetLanTxTimer->start(20);
            return;
        }
        qWarning() << "Web: Packet TX: no USB output and no TX converter";
        packetTxBusy = false;
        unkey();
        QJsonObject notify;
        notify["type"] = "packetTxFailed";
        notify["reason"] = "no TX audio path available";
        sendJsonToAll(notify);
        return;
    }

    // USB path: append raw mono to PKT-owned buffer, kick off ALSA on
    // first data, drain via packetUsbTxDrainTimer at 10 ms ticks.  The
    // unkey is driven by QAudioOutput::stateChanged → IdleState (Qt's
    // queue underran) instead of a fixed post-empty timer, so the PTT
    // drops within ~30 ms of the last sample actually leaving the
    // soundcard rather than ~300 ms after the app buffer emptied.
    packetUsbTxBuffer.append(audio.data);
    packetTxBusy = true;

    // New frame arrived during the post-empty wait — cancel pending unkey
    // and resume pacing so the radio stays keyed across the gap.  This
    // matters most for back-to-back YAPP frames where a small gap between
    // dwThread bursts must not unkey the radio.
    if (packetTxAwaitingIdle) {
        packetTxAwaitingIdle = false;
        if (packetTxIdleWatchdog) packetTxIdleWatchdog->stop();
        if (packetUsbTxDrainTimer && !packetUsbTxDrainTimer->isActive())
            packetUsbTxDrainTimer->start(10);
    }

    if (!packetUsbTxActive) {
        packetUsbTxActive = true;
        // Stop any prior ALSA session (e.g. mic was active).  Mode mutex
        // means this is rare; keep the safety net.
        if (usbAudioOutput->state() != QAudio::StoppedState)
            usbAudioOutput->stop();
        usbAudioOutputDevice = nullptr;
        usbTxReset();

        usbAudioOutputDevice = usbAudioOutput->start();
        if (!usbAudioOutputDevice) {
            qWarning() << "Web: PKT TX ALSA start() failed";
            packetUsbTxActive = false;
            packetTxBusy = false;
            packetUsbTxBuffer.clear();
            unkey();
            QJsonObject notify;
            notify["type"] = "packetTxFailed";
            notify["reason"] = "audio output start failed";
            sendJsonToAll(notify);
            return;
        }
        txAudioActive = true;
        preTxBuffering = false;
        // 20 ms silence prefill — enough headroom that the 10 ms drain
        // timer can be jittered by ~one tick without underrunning the
        // first symbol, but small enough that ALSA's tail at end-of-
        // burst (~prefill) drains quickly when we stop writing.  The
        // FreeDV/RADE paths still use a larger 50 ms prefill because
        // their continuous codec output is more sensitive to underrun.
        const int prefillBytes = (int)((rigSampleRate ? rigSampleRate : 48000) / 50)
                                 * (int)sizeof(qint16) * usbOutputChannels;
        QByteArray prefill(prefillBytes, 0);
        usbAudioOutputDevice->write(prefill);

        if (!packetUsbTxDrainTimer) {
            packetUsbTxDrainTimer = new QTimer(this);
            packetUsbTxDrainTimer->setTimerType(Qt::PreciseTimer);
            connect(packetUsbTxDrainTimer, &QTimer::timeout,
                    this, &webServer::drainPacketUsbTxBuffer);
        }
        packetUsbTxDrainTimer->start(10);
        qInfo() << "Web: PKT USB TX started, audioBytes=" << audio.data.size()
                << "bufSize=" << usbAudioOutput->bufferSize();
    }
}

void webServer::onPacketTxFailed(QString reason)
{
    qWarning() << "Web: Packet TX failed:" << reason;
    // Release the TX slot and unkey if we already keyed.
    packetTxBusy = false;
    packetTxAwaitingIdle = false;
    if (packetTxIdleWatchdog) packetTxIdleWatchdog->stop();
    if (packetUsbTxDrainTimer) packetUsbTxDrainTimer->stop();
    packetUsbTxBuffer.clear();
    bool tookUsbSession = packetUsbTxActive;
    packetUsbTxActive = false;
    // Mirror the unkey path's mic recovery: if PKT had taken over the ALSA
    // session, stop it and re-arm the mic pre-buffer for the still-
    // streaming mic client.
    if (tookUsbSession && usbAudioOutput) {
        if (usbAudioOutput->state() != QAudio::StoppedState)
            usbAudioOutput->stop();
        usbAudioOutputDevice = nullptr;
        txAudioActive = false;
        usbTxReset();
        if (micActiveClient) {
            preTxBuffer.clear();
            preTxBuffering = true;
        }
    }
    if (queue) {
        queue->add(priorityImmediate,
                   queueItem(funcTransceiverStatus,
                             QVariant::fromValue<bool>(false), false, uchar(0)));
        queue->del(funcALCMeter, 0);
        releaseCompressorHold();
    }
    QJsonObject notify;
    notify["type"] = "packetTxFailed";
    notify["reason"] = reason;
    sendJsonToAll(notify);
}

// LAN path drain: feeds one 20 ms chunk per tick into the TX converter.
// The chunker emits at real-time rate, so when packetLanTxBuffer empties
// the audio is already in flight to the rig (UDP send queue + network +
// rig's UDP audio jitter buffer).  Add a small slack for the rig-side
// jitter buffer (~40–60 ms typical on Icom UDP audio); 50 ms covers it
// without the wasteful airtime of the old 300 ms guess.
void webServer::drainPacketLanTxBuffer()
{
    if (packetLanTxBuffer.isEmpty()) {
        if (packetLanTxTimer) packetLanTxTimer->stop();
        qDebug() << "Web: Packet LAN TX drained, scheduling unkey";
        QTimer::singleShot(50, this, [this]() {
            packetTxBusy = false;
            if (queue) {
                queue->add(priorityImmediate,
                           queueItem(funcTransceiverStatus,
                                     QVariant::fromValue<bool>(false), false, uchar(0)));
                queue->del(funcALCMeter, 0);
                releaseCompressorHold();
            }
            QJsonObject notify;
            notify["type"] = "packetTxComplete";
            sendJsonToAll(notify);
        });
        return;
    }

    int take = qMin(packetLanTxChunkBytes, packetLanTxBuffer.size());
    audioPacket chunk;
    chunk.data = packetLanTxBuffer.left(take);
    chunk.time = QTime::currentTime();
    chunk.volume = 1.0;
    packetLanTxBuffer.remove(0, take);
    emit sendToTxConverter(chunk);
}

// PKT USB drain.  Pops one 10 ms chunk per tick and writes it via the
// shared writer.  When the last byte goes out we stop the timer in the
// same tick (not the next one — that wasted ~10 ms of PTT-on time) and
// flip into packetTxAwaitingIdle; QAudioOutput's stateChanged →
// IdleState then drives the unkey (no fixed-300 ms guess).
void webServer::drainPacketUsbTxBuffer()
{
    if (!usbAudioOutputDevice) return;

    // 10 ms @ rigSampleRate, mono int16.  rigSampleRate is 48000 in
    // practice; chunkSize falls out at 960 bytes mono.
    const quint32 rate = rigSampleRate ? rigSampleRate : 48000;
    const int chunkSize = (int)(rate / 100) * (int)sizeof(qint16);

    auto enterAwaitingIdle = [this]() {
        packetUsbTxDrainTimer->stop();
        packetTxAwaitingIdle = true;
        qInfo() << "Web: PKT USB drain complete — awaiting ALSA idle";

        // If ALSA is already idle right now (rare race where the prefill
        // never queued behind real audio), stateChanged won't fire again
        // — schedule the handler to run on the next event loop tick.
        if (usbAudioOutput && usbAudioOutput->state() == QAudio::IdleState) {
            QMetaObject::invokeMethod(this, [this]() {
                onUsbAudioOutputStateChanged(QAudio::IdleState);
            }, Qt::QueuedConnection);
            return;
        }

        // Backstop watchdog.  On some Qt5/ALSA configurations — notably
        // raw hw: devices that fell back to nearestFormat (e.g. IC-7300
        // CODEC negotiating 44100/stereo when 48000/mono was requested)
        // — QAudioOutput::stateChanged(IdleState) is never delivered when
        // the buffer underruns, leaving the radio keyed indefinitely.
        // Fire the unkey ourselves after a generous bound: the device
        // queue cannot exceed ~prefill (20 ms) plus drain-rate skew over
        // the burst (~10 % of the burst duration), so 500 ms is well past
        // any legitimate drain even for the longest single AX.25 frame.
        if (!packetTxIdleWatchdog) {
            packetTxIdleWatchdog = new QTimer(this);
            packetTxIdleWatchdog->setSingleShot(true);
            connect(packetTxIdleWatchdog, &QTimer::timeout, this, [this]() {
                if (!packetTxAwaitingIdle) return;
                qInfo() << "Web: PKT USB idle watchdog — IdleState never fired, forcing unkey";
                onUsbAudioOutputStateChanged(QAudio::IdleState);
            });
        }
        packetTxIdleWatchdog->start(500);
    };

    if (packetUsbTxBuffer.size() >= chunkSize) {
        QByteArray chunk = packetUsbTxBuffer.left(chunkSize);
        packetUsbTxBuffer.remove(0, chunkSize);
        txWritePcmFrame(chunk, /*applyGain=*/true);
        // If that was the last full chunk and nothing's queued behind it,
        // there's no more useful work for the timer — flip to awaiting
        // now instead of burning another 10 ms tick to discover empty.
        if (packetUsbTxBuffer.isEmpty()) enterAwaitingIdle();
    } else if (!packetUsbTxBuffer.isEmpty()) {
        // Partial trailing data: pad with silence to maintain timing.
        QByteArray chunk = packetUsbTxBuffer;
        chunk.append(QByteArray(chunkSize - chunk.size(), 0));
        packetUsbTxBuffer.clear();
        txWritePcmFrame(chunk, /*applyGain=*/true);
        enterAwaitingIdle();
    } else {
        enterAwaitingIdle();
    }
}

// Triggers the PKT USB unkey precisely when Qt's queue underruns —
// i.e. the tail samples have actually been emitted.  Replaces the old
// 300 ms blind guard with an event-driven completion plus a tiny 5 ms
// slack for the rig's USB-audio chip buffer between Qt and the
// modulator.  Qt5's IdleState in ALSA push mode fires after the PCM
// device underruns, so the audio is already on the wire by then —
// the slack only covers the small DMA buffer downstream of ALSA.
void webServer::onUsbAudioOutputStateChanged(QAudio::State state)
{
    if (state != QAudio::IdleState) return;
    if (!packetTxAwaitingIdle) return;

    // Latch immediately so a follow-up Idle (e.g. from a stop/start
    // race during back-to-back transfers) can't queue a duplicate.
    packetTxAwaitingIdle = false;
    if (packetTxIdleWatchdog) packetTxIdleWatchdog->stop();

    QTimer::singleShot(5, this, [this]() {
        if (usbAudioOutput && usbAudioOutput->state() != QAudio::StoppedState)
            usbAudioOutput->stop();
        usbAudioOutputDevice = nullptr;
        packetUsbTxActive = false;
        txAudioActive = false;
        packetTxBusy = false;

        // PKT stole the ALSA session and left the device null.  If a mic
        // client is still streaming (its frames were dropped during the
        // burst), re-arm the pre-buffer so the next mic frames restart the
        // device — otherwise they'd hit a null device and be silently
        // dropped until the user toggled the mic.
        usbTxReset();
        if (micActiveClient && usbAudioOutput) {
            preTxBuffer.clear();
            preTxBuffering = true;
        }

        if (queue) {
            queue->add(priorityImmediate,
                       queueItem(funcTransceiverStatus,
                                 QVariant::fromValue<bool>(false), false, uchar(0)));
            queue->del(funcALCMeter, 0);
            releaseCompressorHold();
        }
        QJsonObject notify;
        notify["type"] = "packetTxComplete";
        sendJsonToAll(notify);
        qInfo() << "Web: PKT TX idle-driven unkey";
    });
}

// ---- Packet-modem pref persistence ----
//
// packetEnabled and packetMode survive a wfweb restart via the same
// QSettings file the rest of servermain uses.  Load at setupAudio() /
// setupUsbAudio() time (after dwProc exists so we can apply them);
// save on every user change.

void webServer::setSettingsFile(const QString &path)
{
    packetSettingsFile_ = path;
}

std::unique_ptr<QSettings> webServer::openSettings() const
{
    return std::unique_ptr<QSettings>(packetSettingsFile_.isEmpty()
        ? new QSettings()
        : new QSettings(packetSettingsFile_, QSettings::IniFormat));
}

void webServer::applyStationCallsign(const QString &callIn, const QString &gridIn, bool persist)
{
    const QString call = callIn.toUpper().trimmed();
    const QString grid = gridIn.toUpper().trimmed();
    const bool changed = call != reporterCallsign || (!grid.isEmpty() && grid != reporterGrid);
    reporterCallsign = call;
    if (!grid.isEmpty()) reporterGrid = grid;
    if (persist) {
        auto settings = openSettings();
        settings->setValue("Station/Callsign", reporterCallsign);
        settings->setValue("Station/Grid", reporterGrid);
    }
    qInfo().noquote() << "Station:" << (reporterCallsign.isEmpty() ? QStringLiteral("<no callsign>") : reporterCallsign)
                      << reporterGrid << (persist ? "(saved)" : "(from settings)");
    applyOnAirCall(changed);
    // What counts as the club log follows the station call: every viewer's
    // counts may have moved.
    if (changed && sharedMode_) logbookReset();
}

// ---------------------------------------------------------------------------
// The on-air call (Shared Station, phase 6)
// ---------------------------------------------------------------------------

QWebSocket *webServer::onAirHolder() const
{
    if (!sharedMode_ || !seatEnabled_ || !seat_.holder) return nullptr;
    const auto it = wsInfo.constFind(seat_.holder);
    if (it == wsInfo.constEnd()) return nullptr;
    const AccessPrincipal &who = it->who;
    return (who.authenticated && who.onAirOwn && !who.callsign.isEmpty()) ? seat_.holder : nullptr;
}

QString webServer::onAirCall() const
{
    const QWebSocket *own = onAirHolder();
    return own ? wsInfo.value(const_cast<QWebSocket *>(own)).who.callsign : reporterCallsign;
}

void webServer::addOnAirInfo(QJsonObject &o) const
{
    if (!sharedMode_) return;   // without --shared the messages keep their old shape
    QWebSocket *own = onAirHolder();
    o["clubCallsign"] = reporterCallsign;
    o["onAirOwn"] = own != nullptr;
    o["onAirOperator"] = own ? seatLabel(own) : QString();
}

QJsonObject webServer::stationJson() const
{
    QJsonObject o{{"type", "stationChanged"}, {"callsign", onAirCall()}, {"grid", reporterGrid}};
    addOnAirInfo(o);
    return o;
}

// The one place a change of the on-air call is applied.  Called when the
// station call is set, when the seat changes hands or frees, when the
// holder's account is edited and when the seat policy changes.
void webServer::applyOnAirCall(bool stationChanged)
{
    const QString call = onAirCall();
    QWebSocket *own = onAirHolder();
    const QString by = own ? seatLabel(own) : QString();
    const bool moved = call != onAirApplied_ || by != onAirAppliedBy_;
    onAirApplied_ = call;
    onAirAppliedBy_ = by;
    if (dvModem)
        QMetaObject::invokeMethod(dvModem, "setTxId", Qt::QueuedConnection,
                                  Q_ARG(QString, call), Q_ARG(QString, reporterGrid));
    if (freedvReporter) freedvReporter->setStation(call, reporterGrid);
    if (hamdvReporter) {
        // A station that had no locator, or was refused, signs on now.
        hamdvReporter->setStation(call, reporterGrid);
        hamdvFollowMode();
    }
    if (pskReporter)    pskReporter->setStation(call, reporterGrid);
    if (stationChanged || moved)
        sendJsonToAll(stationJson());
    if (moved) termFollowOnAirCall();
    if (moved && sharedMode_ && access_) {
        access_->audit("onair", own ? AccessControl::who(by, wsInfo.value(own).ip) : QStringLiteral("-"),
                       (call.isEmpty() ? QStringLiteral("<no callsign>") : call)
                       + (own ? QStringLiteral(" (own call)") : QStringLiteral(" (station call)")));
        qInfo().noquote() << "Station: on the air as" << (call.isEmpty() ? QStringLiteral("<no callsign>") : call)
                          << (own ? "(" + by + ", own call)" : QStringLiteral("(station call)"));
    }
}

// Is this the call on the air?  An AX.25 SSID (-0 to -15) is the
// operator's to choose.
bool webServer::onAirCallIs(const QString &call) const
{
    QString base = call;
    static const QRegularExpression ssid(QStringLiteral("-(\\d{1,2})$"));
    const QRegularExpressionMatch m = ssid.match(base);
    if (m.hasMatch() && m.captured(1).toInt() <= 15) base.chop(m.capturedLength());
    return base == onAirCall();
}

bool webServer::onAirDenies(QWebSocket *client, const QString &cmd, const QString &call)
{
    if (!client || !sharedMode_) return false;
    const QString onAir = onAirCall();
    if (onAir.isEmpty()) return false;      // a station without a callsign has nothing to hold anyone to
    if (onAirCallIs(call)) return false;
    sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", cmd}, {"need", "callsign"},
        {"reason", QString("the station is on the air as %1, not %2").arg(onAir, call)}});
    return true;
}

// The call on the air changed (a guest on their own call took the seat or
// left it, the station call was edited).  The AX.25 terminal's sessions and
// the calls the station answers connects on were set up under the old one
// and lived on: the next holder typed into a link made under the guest's
// call, and the station went on answering to it with the guest gone
// (2026-11-21).  Sessions under another call are disconnected (one DISC
// frame, under the call the link was made with), and those calls are no
// longer answered once their links are down.
void webServer::termFollowOnAirCall()
{
    if (!sharedMode_ || !axProc || onAirCall().isEmpty()) return;
    // A call this took out of service and that is on the air again (the
    // guest left, the station call is back) is answered again: the page
    // only registers it when the terminal tab is opened.
    {
        const QStringList parked = termParkedOwnCalls_.values();
        for (const QString &own : parked) {
            if (!onAirCallIs(own)) continue;
            termParkedOwnCalls_.remove(own);
            termEnsureRegistered(0, own);
            qInfo().noquote() << "Web: AX.25 answering as" << own << "again";
        }
    }
    bool any = false;
    for (TerminalSession *s : qAsConst(termSessions)) {
        if (onAirCallIs(s->ownCall)) continue;
        any = true;
        if (s->state == TerminalSession::Disconnected || s->state == TerminalSession::Disconnecting) continue;
        s->state = TerminalSession::Disconnecting;
        const QJsonObject e = termScrollbackEntry(QStringLiteral("info"),
            QString("*** Disconnecting: the station is now on the air as %1").arg(onAirCall()).toUtf8());
        termAppendScrollback(s, e);
        termBroadcastSession(s);
        termBroadcastData(s->sid, e);
        QMetaObject::invokeMethod(axProc, "disconnectRequest", Qt::QueuedConnection,
                                  Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                                  Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                                  Q_ARG(QStringList, s->digis));
        qInfo().noquote() << "Web: AX.25 session" << s->sid << "under" << s->ownCall
                          << "disconnected: on the air as" << onAirCall();
    }
    for (const QString &own : termRegisteredOwnCalls.values()) {
        if (!onAirCallIs(own)) { any = true; break; }
    }
    if (!any) return;
    // The registrations go once the DISC has had its answer (or its retries).
    QTimer::singleShot(8000, this, [this]() {
        if (!axProc) return;
        const QStringList calls = termRegisteredOwnCalls.values();
        for (const QString &own : calls) {
            if (onAirCallIs(own)) continue;
            termRegisteredOwnCalls.remove(own);
            termParkedOwnCalls_.insert(own);
            QMetaObject::invokeMethod(axProc, "unregisterCallsign", Qt::QueuedConnection,
                                      Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, 0), Q_ARG(QString, own));
            qInfo().noquote() << "Web: AX.25 no longer answering as" << own;
        }
    });
}

bool webServer::seatEligible(QWebSocket *client, const QString &cmd)
{
    const AccessPrincipal who = wsInfo.value(client).who;
    if (!who.authenticated || !who.onAirOwn || !who.callsign.isEmpty()) return true;
    sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", cmd}, {"need", "callsign"},
        {"reason", "your account transmits under its own callsign but has none: ask an admin to set it"}});
    return false;
}

void webServer::refreshUserClients(const QString &userId)
{
    if (!access_) return;
    bool found = false;
    const AccessUser u = access_->user(userId, &found);
    if (!found) return;
    bool seatChanged = false;
    const QList<QWebSocket *> clients = wsClients;
    for (QWebSocket *c : clients) {
        auto it = wsInfo.find(c);
        if (it == wsInfo.end() || !it->who.authenticated || it->who.userId != userId) continue;
        const bool roleChanged = it->who.role != u.role;
        if (it->who.callsign == u.callsign && it->who.onAirOwn == u.onAirOwn && !roleChanged) continue;
        it->who.callsign = u.callsign;
        it->who.onAirOwn = u.onAirOwn;
        it->who.role = u.role;
        it->warnedTxAudio = false;
        sendJsonTo(c, accessJson(it->who));
        // A level taken away ends what the page was doing with it, now: the
        // socket's level used to be the one it connected with, so a demoted
        // operator kept the key until they reloaded.
        if (roleChanged) {
            if (c == pttClient && !Access::roleAllows(u.role, Access::Cap::Tx))
                forceUnkey(QStringLiteral("the account's access level was changed"));
            if (!Access::roleAllows(u.role, Access::Cap::Control)) {
                if (c == seat_.holder) seatFree(QStringLiteral("the account's access level was changed"));
                else { seatLeaveQueue(c); seatOfferNext(); }
            }
            seatChanged = true;
        }
        // Own call, no callsign: off the seat and out of the line.
        if (u.onAirOwn && u.callsign.isEmpty()) {
            if (c == seat_.holder) seatFree(QStringLiteral("the account has no callsign to transmit under"));
            else { seatLeaveQueue(c); seatOfferNext(); broadcastSeat(); }
        }
    }
    // The seat message names the holder's level, and what the others hear
    // and see while it is held depends on theirs (admins always do).
    if (seatChanged) broadcastSeat();
    applyOnAirCall();
    logbookReset();     // /worked and the export set follow the account's call
}

// The CW bar has ten macro keys (slot 5 is the EDIT key, so it never holds
// one).  They used to live in each browser's localStorage, which meant
// setting them up again on every device and after every cache wipe (#141);
// now the settings file holds them under [CW] Macro1..Macro10 and every
// browser shows the same set, like the station callsign.
static const int kCwMacroSlots = 10;

static QString cwMacroKey(int slot)
{
    return QStringLiteral("CW/Macro%1").arg(slot);
}

// The label on the key's face (CW bar: "label,message" in its editor).
// Kept apart from the text: macros saved before labels existed have commas
// that are not label separators.
static QString cwMacroLabelKey(int slot)
{
    return QStringLiteral("CW/Label%1").arg(slot);
}
static const int kCwMacroLabelMax = 24;

void webServer::loadCwMacros()
{
    auto settings = openSettings();
    cwMacros_.clear();
    cwMacroLabels_.clear();
    for (int slot = 1; slot <= kCwMacroSlots; slot++) {
        const QString text = settings->value(cwMacroKey(slot)).toString().trimmed();
        if (!text.isEmpty()) cwMacros_.insert(slot, text);
        const QString label = settings->value(cwMacroLabelKey(slot)).toString().trimmed().left(kCwMacroLabelMax);
        if (!text.isEmpty() && !label.isEmpty()) cwMacroLabels_.insert(slot, label);
    }
    if (!cwMacros_.isEmpty())
        qInfo().noquote() << "CW macros:" << cwMacros_.size() << "(from settings)";
}

QJsonObject webServer::cwMacrosJson() const
{
    QJsonObject out;
    for (auto it = cwMacros_.cbegin(); it != cwMacros_.cend(); ++it)
        out[QString::number(it.key())] = it.value();
    return out;
}

QJsonObject webServer::cwMacroLabelsJson() const
{
    QJsonObject out;
    for (auto it = cwMacroLabels_.cbegin(); it != cwMacroLabels_.cend(); ++it)
        out[QString::number(it.key())] = it.value();
    return out;
}

void webServer::applyCwMacros(const QJsonObject &macros, const QJsonValue &labels, const char *who)
{
    QMap<int, QString> next;
    for (auto it = macros.begin(); it != macros.end(); ++it) {
        bool ok = false;
        const int slot = it.key().toInt(&ok);
        if (!ok || slot < 1 || slot > kCwMacroSlots) continue;
        // The keyer takes upper-case text; 500 characters is far beyond any
        // macro and keeps a stray paste out of the settings file.
        const QString text = it.value().toString().trimmed().toUpper().left(500);
        if (!text.isEmpty()) next.insert(slot, text);
    }
    // Labels: the client's set when it sends one, else the ones there are;
    // a label only stays on a slot that has text.
    QMap<int, QString> nextLabels;
    if (labels.isObject()) {
        const QJsonObject in = labels.toObject();
        for (auto it = in.begin(); it != in.end(); ++it) {
            bool ok = false;
            const int slot = it.key().toInt(&ok);
            if (!ok || !next.contains(slot)) continue;
            const QString label = it.value().toString().trimmed().left(kCwMacroLabelMax);
            if (!label.isEmpty()) nextLabels.insert(slot, label);
        }
    } else {
        for (auto it = cwMacroLabels_.cbegin(); it != cwMacroLabels_.cend(); ++it)
            if (next.contains(it.key())) nextLabels.insert(it.key(), it.value());
    }
    if (next == cwMacros_ && nextLabels == cwMacroLabels_) return;
    cwMacros_ = next;
    cwMacroLabels_ = nextLabels;

    auto settings = openSettings();
    for (int slot = 1; slot <= kCwMacroSlots; slot++) {
        if (cwMacros_.contains(slot)) settings->setValue(cwMacroKey(slot), cwMacros_.value(slot));
        else settings->remove(cwMacroKey(slot));
        if (cwMacroLabels_.contains(slot)) settings->setValue(cwMacroLabelKey(slot), cwMacroLabels_.value(slot));
        else settings->remove(cwMacroLabelKey(slot));
    }
    qInfo().noquote() << "CW macros:" << cwMacros_.size() << QString("(saved, from %1)").arg(who);
    sendJsonToAll(QJsonObject{{"type", "cwMacrosChanged"}, {"macros", cwMacrosJson()}, {"labels", cwMacroLabelsJson()}});
}

// The contest keyer is modelled on N1MM Logger+'s Entry window: twelve Run
// and twelve S&P function-key messages for the voice (phone modes) and
// twelve of each for the rig's CW keyer (stored in .mc form, "Label,text"),
// the contest preset, the sent exchange, the next serial number, cut numbers
// and the TTS / ESM options.  Like the CW macros it is server state so every
// browser shares one configuration and a serial number is never handed out
// twice: [Contest] VoiceRun1..12, VoiceSP1..12, CwRun1..12, CwSP1..12,
// RttyRun1..12, RttySP1..12,
// CutNumbers, Voice, VoiceUrl, Rate, Esm,
// BigGun, WorkDupes, RepeatMs, Numbers.
static const int kContestKeyerSlots = 12;

static QString contestKey(const char *name)
{
    return QStringLiteral("Contest/") + QLatin1String(name);
}

// A message holds a comma ("F1 Cq,CQ contest ..."), which QSettings quotes on
// write; a hand-edited line without the quotes reads back as a QStringList.
static QString settingString(const QSettings &settings, const QString &key, const QString &fallback = QString())
{
    const QVariant v = settings.value(key, fallback);
    if (v.type() == QVariant::StringList) return v.toStringList().join(QLatin1Char(','));
    return v.toString();
}

static QStringList contestMessageList(const QSettings &settings, const char *prefix)
{
    QStringList out;
    for (int slot = 1; slot <= kContestKeyerSlots; slot++)
        out << settingString(settings, contestKey(prefix) + QString::number(slot)).trimmed();
    return out;
}

static void saveContestMessageList(QSettings &settings, const char *prefix, const QStringList &messages)
{
    for (int slot = 1; slot <= kContestKeyerSlots; slot++) {
        const QString key = contestKey(prefix) + QString::number(slot);
        if (messages.value(slot - 1).isEmpty()) settings.remove(key);
        else settings.setValue(key, messages.at(slot - 1));
    }
}

static QJsonObject messageSetJson(const QStringList &run, const QStringList &sp)
{
    return QJsonObject{{"run", QJsonArray::fromStringList(run)}, {"sp", QJsonArray::fromStringList(sp)}};
}

void webServer::loadContestKeyer()
{
    auto settings = openSettings();
    ContestKeyerConfig c;
    c.voiceRun     = contestMessageList(*settings, "VoiceRun");
    c.voiceSp      = contestMessageList(*settings, "VoiceSP");
    c.cwRun        = contestMessageList(*settings, "CwRun");
    c.cwSp         = contestMessageList(*settings, "CwSP");
    c.rttyRun      = contestMessageList(*settings, "RttyRun");
    c.rttySp       = contestMessageList(*settings, "RttySP");
    c.cutNumbers   = settingString(*settings, contestKey("CutNumbers"), c.cutNumbers).trimmed();
    c.voiceName    = settingString(*settings, contestKey("Voice"), c.voiceName).trimmed();
    c.voiceUrl     = settingString(*settings, contestKey("VoiceUrl")).trimmed();
    c.rate         = settings->value(contestKey("Rate"), c.rate).toInt();
    c.esm          = settings->value(contestKey("Esm"), c.esm).toBool();
    c.bigGun       = settings->value(contestKey("BigGun"), c.bigGun).toBool();
    c.workDupes    = settings->value(contestKey("WorkDupes"), c.workDupes).toBool();
    c.clips        = settings->value(contestKey("Clips"), c.clips).toBool();
    c.repeatMs     = settings->value(contestKey("RepeatMs"), c.repeatMs).toInt();
    c.numbers      = settingString(*settings, contestKey("Numbers"), c.numbers).trimmed();
    // Run the stored values through the same clamps as a browser's.
    contestKeyer_ = c;
    applyContestKeyer(contestKeyerJson(), nullptr);
    const QRegularExpression nonBlank(QStringLiteral("\\S"));
    const int defined = contestKeyer_.voiceRun.filter(nonBlank).size() + contestKeyer_.voiceSp.filter(nonBlank).size()
                      + contestKeyer_.cwRun.filter(nonBlank).size() + contestKeyer_.cwSp.filter(nonBlank).size()
                      + contestKeyer_.rttyRun.filter(nonBlank).size() + contestKeyer_.rttySp.filter(nonBlank).size();
    if (defined)
        qInfo().noquote() << "Contest keyer:" << defined << "messages (from settings)";
}

QJsonObject webServer::contestKeyerJson() const
{
    QJsonObject out;
    out["voice"]        = messageSetJson(contestKeyer_.voiceRun, contestKeyer_.voiceSp);
    out["cw"]           = messageSetJson(contestKeyer_.cwRun, contestKeyer_.cwSp);
    out["rtty"]         = messageSetJson(contestKeyer_.rttyRun, contestKeyer_.rttySp);
    out["cutNumbers"]   = contestKeyer_.cutNumbers;
    out["voiceName"]    = contestKeyer_.voiceName;
    out["voiceUrl"]     = contestKeyer_.voiceUrl;
    out["rate"]         = contestKeyer_.rate;
    out["esm"]          = contestKeyer_.esm;
    out["bigGun"]       = contestKeyer_.bigGun;
    out["workDupes"]    = contestKeyer_.workDupes;
    out["clips"]        = contestKeyer_.clips;
    out["repeatMs"]     = contestKeyer_.repeatMs;
    out["numbers"]      = contestKeyer_.numbers;
    return out;
}

// who == nullptr: normalising the stored set at load time (no save, no
// broadcast).
void webServer::applyContestKeyer(const QJsonObject &keyer, const char *who)
{
    ContestKeyerConfig next = contestKeyer_;

    // Exactly twelve entries, missing ones empty; a message is one line and
    // 1000 characters is far beyond any contest message.  A partial "voice"
    // or "cw" object replaces only the arrays it carries.
    const auto messages = [](const QJsonObject &set, const char *key, QStringList current) {
        if (set.value(QLatin1String(key)).isArray()) {
            const QJsonArray arr = set.value(QLatin1String(key)).toArray();
            current.clear();
            for (int i = 0; i < arr.size() && i < kContestKeyerSlots; i++)
                current << arr.at(i).toString().simplified().left(1000);
        }
        while (current.size() < kContestKeyerSlots) current << QString();
        return current.mid(0, kContestKeyerSlots);
    };
    const QJsonObject voice = keyer.value(QLatin1String("voice")).toObject();
    const QJsonObject cw    = keyer.value(QLatin1String("cw")).toObject();
    next.voiceRun = messages(voice, "run", next.voiceRun);
    next.voiceSp  = messages(voice, "sp",  next.voiceSp);
    next.cwRun    = messages(cw, "run", next.cwRun);
    next.cwSp     = messages(cw, "sp",  next.cwSp);
    const QJsonObject rtty = keyer.value(QLatin1String("rtty")).toObject();
    next.rttyRun  = messages(rtty, "run", next.rttyRun);
    next.rttySp   = messages(rtty, "sp",  next.rttySp);

    const auto text = [&keyer](const char *key, const QString &current, int max) {
        const QJsonValue v = keyer.value(QLatin1String(key));
        return v.isString() ? v.toString().trimmed().left(max) : current;
    };
    const auto integer = [&keyer](const char *key, int current, int lo, int hi) {
        const QJsonValue v = keyer.value(QLatin1String(key));
        if (v.isDouble()) return qBound(lo, v.toInt(), hi);
        if (v.isString()) { bool ok = false; const int n = v.toString().trimmed().toInt(&ok); if (ok) return qBound(lo, n, hi); }
        return current;
    };
    const auto flag = [&keyer](const char *key, bool current) {
        const QJsonValue v = keyer.value(QLatin1String(key));
        return v.isBool() ? v.toBool() : current;
    };
    next.cutNumbers   = text("cutNumbers", next.cutNumbers, 8).toUpper();
    next.voiceName    = text("voiceName", next.voiceName, 64);
    next.voiceUrl     = text("voiceUrl", next.voiceUrl, 1000);
    next.rate         = integer("rate", next.rate, 25, 400);
    next.esm          = flag("esm", next.esm);
    next.bigGun       = flag("bigGun", next.bigGun);
    next.workDupes    = flag("workDupes", next.workDupes);
    next.clips        = flag("clips", next.clips);
    next.repeatMs     = integer("repeatMs", next.repeatMs, 0, 60000);
    next.numbers      = text("numbers", next.numbers, 16).toLower();
    if (next.numbers != QLatin1String("natural")) next.numbers = QStringLiteral("digits");
    static const QStringList cutStyles{QStringLiteral("T"), QStringLiteral("TN"), QStringLiteral("ATN")};
    if (!cutStyles.contains(next.cutNumbers)) next.cutNumbers = QStringLiteral("none");
    if (next.voiceName.isEmpty()) next.voiceName = QStringLiteral("en_US-lessac-low");

    if (!who) { contestKeyer_ = next; return; }
    if (next == contestKeyer_) return;
    contestKeyer_ = next;

    auto settings = openSettings();
    saveContestMessageList(*settings, "VoiceRun", contestKeyer_.voiceRun);
    saveContestMessageList(*settings, "VoiceSP",  contestKeyer_.voiceSp);
    saveContestMessageList(*settings, "CwRun",    contestKeyer_.cwRun);
    saveContestMessageList(*settings, "CwSP",     contestKeyer_.cwSp);
    saveContestMessageList(*settings, "RttyRun",  contestKeyer_.rttyRun);
    saveContestMessageList(*settings, "RttySP",   contestKeyer_.rttySp);
    settings->setValue(contestKey("CutNumbers"),   contestKeyer_.cutNumbers);
    settings->setValue(contestKey("Voice"),        contestKeyer_.voiceName);
    settings->setValue(contestKey("VoiceUrl"),     contestKeyer_.voiceUrl);
    settings->setValue(contestKey("Rate"),         contestKeyer_.rate);
    settings->setValue(contestKey("Esm"),          contestKeyer_.esm);
    settings->setValue(contestKey("BigGun"),       contestKeyer_.bigGun);
    settings->setValue(contestKey("WorkDupes"),    contestKeyer_.workDupes);
    settings->setValue(contestKey("Clips"),        contestKeyer_.clips);
    settings->setValue(contestKey("RepeatMs"),     contestKeyer_.repeatMs);
    settings->setValue(contestKey("Numbers"),      contestKeyer_.numbers);
    qInfo().noquote() << "Contest keyer:" << QString("saved, from %1").arg(who);
    sendJsonToAll(QJsonObject{{"type", "contestKeyerChanged"}, {"keyer", contestKeyerJson()}});
}

// --- Contest clip library -------------------------------------------------
// The page builds a spoken callsign or serial from per-letter / per-digit
// recordings ("letters files" in N1MM terms) rather than asking the TTS for
// every call.  They are generated from the Piper voice or recorded by the
// operator in a browser, and kept here so every browser speaks with the same
// clips.  One file per clip under <AppData>/contest-clips/, plus index.json
// with the metadata the files cannot carry (source, voice); the index is
// rebuilt from the files on every change and at startup, so a hand-copied
// set of WAVs is picked up too.
// A word clip, w_<WORD> (two to sixteen of A-Z 0-9, '-' for a stroke), is a
// whole word in one recording -- "K1FM", "59", "CQ" -- that the page plays
// in place of spelling it; the prefix keeps a word apart from the letters
// and from a file name Windows reserves (CON, NUL).  At most
// kContestWordClips of them: the names are the client's to choose.

static const int kContestWordClips = 200;

bool webServer::contestClipNameValid(const QString &name)
{
    static const QRegularExpression ok(QStringLiteral("^([A-Z](_alt)?|[0-9]|stroke|w_[A-Z0-9-]{2,16})$"));
    return ok.match(name).hasMatch();
}

int webServer::contestClipWavMs(const QByteArray &wav, QString *error)
{
    const auto fail = [error](const char *why) { if (error) *error = QString::fromLatin1(why); return -1; };
    if (wav.size() > 2 * 1024 * 1024) return fail("WAV larger than 2 MB");
    if (wav.size() < 44 || wav.left(4) != "RIFF" || wav.mid(8, 4) != "WAVE") return fail("Not a RIFF/WAVE file");
    const auto u16 = [&wav](int at) { return quint16(quint8(wav[at])) | quint16(quint8(wav[at + 1])) << 8; };
    const auto u32 = [&wav](int at) { return quint32(quint8(wav[at])) | quint32(quint8(wav[at + 1])) << 8
                                           | quint32(quint8(wav[at + 2])) << 16 | quint32(quint8(wav[at + 3])) << 24; };
    bool haveFmt = false;
    qint64 dataBytes = -1;
    for (int pos = 12; pos + 8 <= wav.size();) {
        const QByteArray id = wav.mid(pos, 4);
        const qint64 size = u32(pos + 4);
        const int bodyAt = pos + 8;
        if (id == "fmt ") {
            if (size < 16 || bodyAt + 16 > wav.size()) return fail("Truncated fmt chunk");
            if (u16(bodyAt) != 1)          return fail("Not PCM");
            if (u16(bodyAt + 2) != 1)      return fail("Not mono");
            if (u32(bodyAt + 4) != 12000)  return fail("Sample rate is not 12000 Hz");
            if (u16(bodyAt + 14) != 16)    return fail("Not 16-bit");
            haveFmt = true;
        } else if (id == "data") {
            dataBytes = qMin<qint64>(size, wav.size() - bodyAt);   // a streamed header may overstate it
            break;
        }
        pos = bodyAt + int(size + (size & 1));   // chunks are word-aligned
    }
    if (!haveFmt) return fail("No fmt chunk");
    if (dataBytes <= 0) return fail("No audio data");
    return int(dataBytes / 24);   // 12000 samples/s * 2 bytes = 24 bytes per ms
}

void webServer::loadContestClips()
{
    contestClipsDir_ = QDir(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation))
                           .filePath(QStringLiteral("contest-clips"));
    QDir().mkpath(contestClipsDir_);
    // The stored index carries the metadata; the files are the truth.
    QFile f(QDir(contestClipsDir_).filePath(QStringLiteral("index.json")));
    if (f.open(QIODevice::ReadOnly)) contestClips_ = QJsonDocument::fromJson(f.readAll()).object();
    rebuildContestClipsIndex();
    if (!contestClips_.isEmpty())
        qInfo().noquote() << "Contest clips:" << contestClips_.size() << "in" << contestClipsDir_;
}

void webServer::rebuildContestClipsIndex()
{
    QJsonObject next;
    const QDir dir(contestClipsDir_);
    for (const QFileInfo &fi : dir.entryInfoList({QStringLiteral("*.wav")}, QDir::Files, QDir::Name)) {
        const QString name = fi.completeBaseName();
        if (!contestClipNameValid(name)) continue;
        QFile f(fi.filePath());
        if (!f.open(QIODevice::ReadOnly)) continue;
        const int ms = contestClipWavMs(f.readAll(), nullptr);
        if (ms < 0) continue;   // not one of ours: left alone, not listed
        const QJsonObject old = contestClips_.value(name).toObject();
        QJsonObject meta;
        const QString source = old.value("source").toString();
        meta["source"]  = source == QLatin1String("tts") ? source : QStringLiteral("mic");
        meta["voice"]   = old.value("voice").toString();
        meta["ms"]      = ms;
        meta["updated"] = old.contains("updated") ? old.value("updated").toString()
                                                  : fi.lastModified().toUTC().toString(Qt::ISODate);
        next[name] = meta;
    }
    contestClips_ = next;
    QSaveFile out(dir.filePath(QStringLiteral("index.json")));
    if (out.open(QIODevice::WriteOnly)) {
        out.write(QJsonDocument(contestClips_).toJson(QJsonDocument::Indented));
        out.commit();
    }
}

bool webServer::putContestClip(const QString &name, const QByteArray &wav, const QString &source,
                               const QString &voice, QString *error)
{
    if (!contestClipNameValid(name)) { if (error) *error = QStringLiteral("Invalid clip name"); return false; }
    const int ms = contestClipWavMs(wav, error);
    if (ms < 0) return false;
    if (name.startsWith(QLatin1String("w_")) && !contestClips_.contains(name)) {
        int words = 0;
        for (auto it = contestClips_.constBegin(); it != contestClips_.constEnd(); ++it)
            if (it.key().startsWith(QLatin1String("w_"))) words++;
        if (words >= kContestWordClips) {
            if (error) *error = QStringLiteral("Too many word clips (%1)").arg(kContestWordClips);
            return false;
        }
    }
    QSaveFile out(QDir(contestClipsDir_).filePath(name + QLatin1String(".wav")));   // temp + rename
    if (!out.open(QIODevice::WriteOnly) || out.write(wav) != wav.size() || !out.commit()) {
        if (error) *error = QStringLiteral("Cannot write clip: %1").arg(out.errorString());
        return false;
    }
    QJsonObject meta;
    meta["source"]  = source == QLatin1String("tts") ? source : QStringLiteral("mic");
    meta["voice"]   = voice.trimmed().left(64);
    meta["ms"]      = ms;
    meta["updated"] = QDateTime::currentDateTimeUtc().toString(Qt::ISODate);
    contestClips_[name] = meta;
    rebuildContestClipsIndex();
    qInfo().noquote() << "Contest clips:" << name << QString("(%1 ms, %2, saved)").arg(ms).arg(meta["source"].toString());
    sendJsonToAll(QJsonObject{{"type", "contestClipsChanged"}, {"clips", contestClipsIndex()}});
    return true;
}

bool webServer::removeContestClip(const QString &name)
{
    if (!contestClipNameValid(name) || !contestClips_.contains(name)) return false;
    QFile::remove(QDir(contestClipsDir_).filePath(name + QLatin1String(".wav")));
    contestClips_.remove(name);
    rebuildContestClipsIndex();
    qInfo().noquote() << "Contest clips:" << name << "(removed)";
    sendJsonToAll(QJsonObject{{"type", "contestClipsChanged"}, {"clips", contestClipsIndex()}});
    return true;
}

// ---------------------------------------------------------------------------
// Contest sessions
// ---------------------------------------------------------------------------
// One session = one contest being worked: <id>.json (what it is, the call
// used, the exchange sent, the Cabrillo header) and <id>.adi (its log, a
// Logbook of its own).  The page's catalogue knows the contests; here a
// session is stored, its QSOs are stamped and every browser is told.

void webServer::configureContestDir(const QString &contestDirOverride)
{
    auto settings = openSettings();
    QString dir = contestDirOverride.isEmpty() ? settings->value("ContestDir").toString() : contestDirOverride;
    if (dir.isEmpty())
        dir = QDir(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation)).filePath(QStringLiteral("contests"));
    else if (QFileInfo(dir).isRelative() && !packetSettingsFile_.isEmpty())
        dir = QFileInfo(packetSettingsFile_).dir().filePath(dir);
    dir = QDir::cleanPath(dir);
    if (!QDir().mkpath(dir)) {
        qWarning().noquote() << "Contest logs: cannot create" << dir << "- contest sessions are unavailable";
        contestDir_.clear();
        return;
    }
    contestDir_ = dir;
    contestSessions_.clear();
    contestLogs_.clear();
    const QDir d(dir);
    for (const QFileInfo &fi : d.entryInfoList({QStringLiteral("*.json")}, QDir::Files, QDir::Name)) {
        const QString id = fi.completeBaseName();
        if (!contestSessionIdValid(id)) continue;
        QFile f(fi.filePath());
        if (!f.open(QIODevice::ReadOnly)) continue;
        const QJsonObject o = QJsonDocument::fromJson(f.readAll()).object();
        ContestSession s;
        s.id = id;
        s.created = o.value("created").toString();
        if (!contestSessionFill(s, o, nullptr)) continue;
        contestSessions_.insert(id, s);
    }
    contestActive_ = settings->value("Contest/Active").toString();
    if (!contestSessions_.contains(contestActive_)) contestActive_.clear();
    if (!contestSessions_.isEmpty())
        qInfo().noquote() << "Contest logs:" << dir << QString("(%1 sessions%2)").arg(contestSessions_.size())
                                 .arg(contestActive_.isEmpty() ? QString() : ", active " + contestSessions_[contestActive_].title);
    if (!Logbook::isPersistentLocation(dir))
        qWarning().noquote() << "Contest logs: NOT PERSISTENT -" << dir
                             << "is inside the container's own filesystem. Mount a volume at /data (see DOCKER.md).";
}

bool webServer::contestSessionIdValid(const QString &id)
{
    static const QRegularExpression re(QStringLiteral("^[a-z0-9]{6,24}$"));
    return re.match(id).hasMatch();
}

// One line of text, no control characters, capped.
static QString contestText(const QJsonValue &v, int max)
{
    QString s = v.isDouble() ? QString::number(v.toDouble(), 'g', 12) : v.toString();
    for (QChar &ch : s) if (ch.unicode() < 0x20 || ch.unicode() == 0x7f) ch = QLatin1Char(' ');
    return s.trimmed().left(max);
}
// ... and the two fields that are several lines (ADDRESS, SOAPBOX).
static QString contestLines(const QJsonValue &v, int max)
{
    QString s = v.toString();
    for (QChar &ch : s) if ((ch.unicode() < 0x20 && ch != QLatin1Char('\n')) || ch.unicode() == 0x7f) ch = QLatin1Char(' ');
    return s.trimmed().left(max);
}

// Merge `in` over the session, every value typed and capped; fields left out
// are kept.  The catalogue is the page's: a contest id is only checked for
// its form here.
bool webServer::contestSessionFill(ContestSession &s, const QJsonObject &in, QString *error) const
{
    const auto fail = [error](const char *why) { if (error) *error = QString::fromLatin1(why); return false; };
    static const QRegularExpression idRe(QStringLiteral("^[A-Za-z0-9-]{1,32}$"));
    static const QRegularExpression callRe(QStringLiteral("^[A-Z0-9/]{0,16}$"));
    static const QRegularExpression keyRe(QStringLiteral("^[a-z]{1,16}$"));
    if (in.contains("contest")) {
        if (!in.value("contest").isString() || !idRe.match(in.value("contest").toString()).hasMatch()) return fail("contest: not a contest id");
        s.contest = in.value("contest").toString();
    }
    if (in.contains("title")) {
        if (!in.value("title").isString()) return fail("title: not text");
        s.title = contestText(in.value("title"), 64);
    }
    if (in.contains("callsign")) {
        const QString c = in.value("callsign").toString().trimmed().toUpper();
        if (!in.value("callsign").isString() || !callRe.match(c).hasMatch()) return fail("callsign: letters, digits and / only");
        s.callsign = c;
    }
    if (in.contains("serialNext")) {
        if (!in.value("serialNext").isDouble()) return fail("serialNext: not a number");
        s.serialNext = qBound(1, in.value("serialNext").toInt(), 99999);
    }
    for (const char *group : {"sent", "cabrillo"}) {
        if (!in.contains(QLatin1String(group))) continue;
        if (!in.value(QLatin1String(group)).isObject()) return fail("sent / cabrillo: not an object");
        const QJsonObject src = in.value(QLatin1String(group)).toObject();
        if (src.size() > 24) return fail("sent / cabrillo: too many fields");
        QJsonObject out;
        for (auto it = src.constBegin(); it != src.constEnd(); ++it) {
            if (!keyRe.match(it.key()).hasMatch()) return fail("sent / cabrillo: bad field name");
            if (!it.value().isString() && !it.value().isDouble()) return fail("sent / cabrillo: a value is not text");
            const bool lines = it.key() == QLatin1String("address") || it.key() == QLatin1String("soapbox");
            const QString v = lines ? contestLines(it.value(), 1024) : contestText(it.value(), group[0] == 's' ? 32 : 128);
            if (!v.isEmpty()) out[it.key()] = v;
        }
        (group[0] == 's' ? s.sent : s.cabrillo) = out;
    }
    if (s.contest.isEmpty()) return fail("contest: missing");
    if (s.title.isEmpty()) s.title = s.contest;
    return true;
}

QJsonObject webServer::contestSessionJson(const ContestSession &s) const
{
    Logbook *log = contestLog(s.id);
    return QJsonObject{{"id", s.id}, {"contest", s.contest}, {"title", s.title}, {"callsign", s.callsign},
                       {"sent", s.sent}, {"cabrillo", s.cabrillo}, {"serialNext", s.serialNext},
                       {"created", s.created}, {"count", log ? log->count() : 0}};
}

QJsonObject webServer::contestSessionsJson() const
{
    QJsonArray list;
    // Newest first: the one being worked is at the top of the LOG window's list.
    QList<ContestSession> sorted = contestSessions_.values();
    std::sort(sorted.begin(), sorted.end(), [](const ContestSession &a, const ContestSession &b) { return a.created > b.created; });
    for (const ContestSession &s : sorted) list.append(contestSessionJson(s));
    return QJsonObject{{"type", "contestSessions"}, {"sessions", list}, {"active", contestActive_},
                       {"available", !contestDir_.isEmpty()}};
}

// Shared Station: the contests and their logs are the accounts'.  A visitor
// (no login, admitted by the anonymous policy) sees no log, as with the
// station log -- and a session carries the entrant's name, address and e-mail
// for the Cabrillo header.  nullptr = open mode, rigctld, the server itself.
bool webServer::contestSees(const AccessPrincipal *who) const
{
    return !sharedMode_ || !who || who->authenticated;
}

QJsonObject webServer::contestSessionsFor(const AccessPrincipal *who) const
{
    if (contestSees(who)) return contestSessionsJson();
    return QJsonObject{{"type", "contestSessions"}, {"sessions", QJsonArray()}, {"active", QString()},
                       {"available", !contestDir_.isEmpty()}};
}

void webServer::contestSend(const QJsonObject &obj)
{
    if (!sharedMode_) {
        sendJsonToAll(obj);
        return;
    }
    for (QWebSocket *c : wsClients) {
        const auto it = wsInfo.constFind(c);
        if (it == wsInfo.constEnd() || !contestSees(&it->who)) continue;
        sendJsonTo(c, obj);
    }
}

void webServer::contestSessionsChanged()
{
    auto settings = openSettings();
    if (settings->value("Contest/Active").toString() != contestActive_) {
        if (contestActive_.isEmpty()) settings->remove("Contest/Active");
        else settings->setValue("Contest/Active", contestActive_);
        settings->sync();
    }
    contestSend(contestSessionsJson());
}

bool webServer::contestSessionSave(const ContestSession &s)
{
    if (contestDir_.isEmpty() || !contestSessionIdValid(s.id)) return false;
    QSaveFile out(QDir(contestDir_).filePath(s.id + QLatin1String(".json")));
    const QJsonObject o{{"contest", s.contest}, {"title", s.title}, {"callsign", s.callsign}, {"sent", s.sent},
                        {"cabrillo", s.cabrillo}, {"serialNext", s.serialNext}, {"created", s.created}};
    return out.open(QIODevice::WriteOnly) && out.write(QJsonDocument(o).toJson(QJsonDocument::Indented)) > 0 && out.commit();
}

Logbook *webServer::contestLog(const QString &id) const
{
    if (contestDir_.isEmpty() || !contestSessions_.contains(id)) return nullptr;
    auto it = contestLogs_.find(id);
    if (it != contestLogs_.end()) return it->data();
    QSharedPointer<Logbook> log(new Logbook);
    if (!log->open(QDir(contestDir_).filePath(id + QLatin1String(".adi")))) {
        qWarning().noquote() << "Contest logs: cannot open the log of" << id;
        return nullptr;
    }
    contestLogs_.insert(id, log);
    return log.data();
}

// ADIF's CONTEST_ID: the catalogue id (the sponsor's Cabrillo name for a real
// contest), or the name typed in the session for a generic template.
QString webServer::contestIdFor(const ContestSession &s) const
{
    const QString typed = s.cabrillo.value("contest").toString().trimmed();
    return (typed.isEmpty() ? s.contest : typed).toUpper();
}

void webServer::contestSetActive(const QString &id, const AccessPrincipal *who)
{
    const QString next = contestSessions_.contains(id) ? id : QString();
    if (next == contestActive_) return;
    const QString was = contestActive_;
    contestActive_ = next;
    if (sharedMode_ && access_) {
        if (!was.isEmpty() && contestSessions_.contains(was)) access_->audit("contest-close", logWho(who), contestSessions_[was].title);
        if (!next.isEmpty()) access_->audit("contest-open", logWho(who), contestSessions_[next].title + " as " + contestSessions_[next].callsign);
    }
    qInfo().noquote() << "Contest:" << (next.isEmpty() ? QStringLiteral("station log") : contestSessions_[next].title + " (" + contestSessions_[next].callsign + ")");
    contestSessionsChanged();
}

// Never discards a log: both files are renamed <name>.<stamp>.bak.
bool webServer::contestSessionRemove(const QString &id, const AccessPrincipal *who)
{
    if (!contestSessions_.contains(id)) return false;
    const QString title = contestSessions_[id].title;
    contestLogs_.remove(id);
    const QDir d(contestDir_);
    const QString stamp = QDateTime::currentDateTimeUtc().toString("yyyyMMdd-HHmmss");
    for (const char *ext : {".json", ".adi"}) {
        const QString name = id + QLatin1String(ext);
        if (d.exists(name)) QFile::rename(d.filePath(name), d.filePath(name + "." + stamp + ".bak"));
    }
    contestSessions_.remove(id);
    if (contestActive_ == id) contestActive_.clear();
    if (sharedMode_ && access_) access_->audit("contest-remove", logWho(who), title);
    qInfo().noquote() << "Contest:" << title << "removed (files kept as .bak in" << contestDir_ + ")";
    contestSessionsChanged();
    return true;
}

bool webServer::contestQsoAdd(const QString &session, QsoRecord &r, const AccessPrincipal *who)
{
    Logbook *log = contestLog(session);
    if (!log || !r.isValid()) return false;
    ContestSession &s = contestSessions_[session];
    // The call is the contest's, whatever the page sent and whoever holds
    // the seat; the operator and the account are the server's to say.
    r.stationCall = s.callsign.isEmpty() ? onAirCall() : s.callsign;
    r.contestId = contestIdFor(s);
    if (sharedMode_ && who) {
        r.operatorCall = who->authenticated ? who->callsign : QString();
        r.userId = who->authenticated ? who->userId : QString();
    }
    if (!log->add(r)) return false;
    // The serial sent is used: the next one is past it, for every browser.
    bool numeric = false;
    const int stx = r.stx.toInt(&numeric);
    if (numeric && stx >= s.serialNext) { s.serialNext = qMin(stx + 1, 99999); contestSessionSave(s); }
    contestSend(QJsonObject{{"type", "contestQsoAdded"}, {"contest", session}, {"qso", qsoJson(r)},
                              {"count", log->count()}, {"serialNext", s.serialNext}});
    // The remote logger is the station's, as for the station log: on a
    // shared station a contest worked under another call is not forwarded.
    if (!sharedMode_ || isClubCall(r.stationCall)) wsjtxSendQso(r);
    return true;
}

bool webServer::contestQsoUpdate(const QString &session, const QString &id, QsoRecord r, const AccessPrincipal *who)
{
    Logbook *log = contestLog(session);
    const QsoRecord *stored = log ? log->find(id) : nullptr;
    if (!stored) return false;
    r.userId = stored->userId;
    r.stationCall = stored->stationCall;
    r.operatorCall = stored->operatorCall;
    r.contestId = stored->contestId;
    if (r.sentExch.isEmpty()) r.sentExch = stored->sentExch;
    if (!log->update(id, r)) return false;
    const QsoRecord now = *log->find(id);
    contestSend(QJsonObject{{"type", "contestQsoUpdated"}, {"contest", session}, {"qso", qsoJson(now)}});
    if (sharedMode_ && who && access_) access_->audit("qso-edit", logWho(who), id + " " + now.call + " (" + contestSessions_[session].title + ")");
    return true;
}

bool webServer::contestQsoRemove(const QString &session, const QString &id, const AccessPrincipal *who)
{
    Logbook *log = contestLog(session);
    const QsoRecord *stored = log ? log->find(id) : nullptr;
    if (!stored) return false;
    const QString call = stored->call;
    if (!log->remove(id)) return false;
    contestSend(QJsonObject{{"type", "contestQsoDeleted"}, {"contest", session}, {"id", id}, {"count", log->count()}});
    if (sharedMode_ && who && access_) access_->audit("qso-delete", logWho(who), id + " " + call + " (" + contestSessions_[session].title + ")");
    return true;
}

// GET/POST /api/v1/contest/sessions, GET/PUT/DELETE .../<id>,
// GET .../<id>/log, GET .../<id>/adif, POST .../<id>/merge,
// GET/PUT /api/v1/contest/active.  Levels with --shared: Access::restCapability.
void webServer::handleContestSessionsRequest(QTcpSocket *socket, const QString &method, const QString &path, const QByteArray &body)
{
    const AccessPrincipal *who = restPrincipal_;
    if (contestDir_.isEmpty()) {
        sendRestResponse(socket, 503, QJsonObject{{"error", "Contest logs are unavailable (the directory could not be created)"}});
        return;
    }
    // A body that is not a JSON object is refused, not read as "no changes".
    bool bodyOk = true;
    QJsonObject in;
    if (!body.isEmpty()) {
        QJsonParseError err;
        const QJsonDocument doc = QJsonDocument::fromJson(body, &err);
        bodyOk = err.error == QJsonParseError::NoError && doc.isObject();
        in = doc.object();
    }
    const bool write = method == "PUT" || method == "POST";
    if (write && !bodyOk) {
        sendRestResponse(socket, 400, QJsonObject{{"error", "Body must be a JSON object"}});
        return;
    }

    // A visitor: no contest is listed and no log is read.
    if (!contestSees(who)) {
        if (method == "GET" && path == "/api/v1/contest/active") {
            sendRestResponse(socket, 200, QJsonObject{{"active", QString()}});
        } else if (method == "GET" && path == "/api/v1/contest/sessions") {
            QJsonObject out = contestSessionsFor(who);
            out.remove("type");
            sendRestResponse(socket, 200, out);
        } else {
            sendRestResponse(socket, 403, QJsonObject{{"error", "Contest logs are for the station's accounts: log in"}, {"need", "account"}});
        }
        return;
    }

    if (path == "/api/v1/contest/active") {
        if (method == "GET") {
            sendRestResponse(socket, 200, QJsonObject{{"active", contestActive_}});
        } else if (write) {
            if (!in.value("id").isString() && !in.value("id").isNull()) {
                sendRestResponse(socket, 400, QJsonObject{{"error", "id: a session id, or \"\" for the station log"}});
                return;
            }
            const QString id = in.value("id").toString();
            if (!id.isEmpty() && !contestSessions_.contains(id)) {
                sendRestResponse(socket, 404, QJsonObject{{"error", "No such contest"}});
                return;
            }
            contestSetActive(id, who);
            sendRestResponse(socket, 200, QJsonObject{{"active", contestActive_}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }

    if (path == "/api/v1/contest/sessions") {
        if (method == "GET") {
            QJsonObject out = contestSessionsJson();
            out.remove("type");
            sendRestResponse(socket, 200, out);
        } else if (method == "POST") {
            if (contestSessions_.size() >= 500) {
                sendRestResponse(socket, 409, QJsonObject{{"error", "Too many contest sessions: remove some first"}});
                return;
            }
            ContestSession s;
            QString error;
            if (!contestSessionFill(s, in.contains("session") ? in.value("session").toObject() : in, &error)) {
                sendRestResponse(socket, 400, QJsonObject{{"error", error}});
                return;
            }
            do {
                s.id = QUuid::createUuid().toString(QUuid::Id128).left(12);
            } while (contestSessions_.contains(s.id));
            s.created = QDateTime::currentDateTimeUtc().toString(Qt::ISODate);
            if (!contestSessionSave(s)) {
                sendRestResponse(socket, 500, QJsonObject{{"error", "Cannot write the contest session"}});
                return;
            }
            contestSessions_.insert(s.id, s);
            if (sharedMode_ && access_) access_->audit("contest-new", logWho(who), s.title + " as " + s.callsign);
            qInfo().noquote() << "Contest:" << s.title << "created (" + s.contest + ", " + s.callsign + ")";
            contestSessionsChanged();
            sendRestResponse(socket, 201, QJsonObject{{"session", contestSessionJson(s)}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }

    // /api/v1/contest/sessions/<id>[/log|/adif|/merge]
    const QStringList parts = path.mid(QStringLiteral("/api/v1/contest/sessions/").size()).split('/');
    const QString id = parts.value(0);
    const QString sub = parts.value(1);
    if (parts.size() > 2 || !contestSessionIdValid(id) || !contestSessions_.contains(id)) {
        sendRestResponse(socket, 404, QJsonObject{{"error", "No such contest"}});
        return;
    }
    ContestSession &s = contestSessions_[id];
    Logbook *log = contestLog(id);
    if (!log) {
        sendRestResponse(socket, 500, QJsonObject{{"error", "Cannot open the contest log"}});
        return;
    }
    if (sub.isEmpty()) {
        if (method == "GET") {
            sendRestResponse(socket, 200, QJsonObject{{"session", contestSessionJson(s)}});
        } else if (method == "PUT") {
            ContestSession next = s;
            QString error;
            const QJsonObject src = in.contains("session") ? in.value("session").toObject() : in;
            if (!contestSessionFill(next, src, &error)) {
                sendRestResponse(socket, 400, QJsonObject{{"error", error}});
                return;
            }
            // The exchange of the contacts already made belongs to the
            // contest they were made in.
            if (next.contest != s.contest && log->count() > 0) {
                sendRestResponse(socket, 409, QJsonObject{{"error", "This log has contacts: its contest cannot be changed"}});
                return;
            }
            if (!contestSessionSave(next)) {
                sendRestResponse(socket, 500, QJsonObject{{"error", "Cannot write the contest session"}});
                return;
            }
            s = next;
            if (sharedMode_ && access_) access_->audit("contest-edit", logWho(who), s.title + " as " + s.callsign);
            contestSessionsChanged();
            sendRestResponse(socket, 200, QJsonObject{{"session", contestSessionJson(s)}});
        } else if (method == "DELETE") {
            contestSessionRemove(id, who);
            sendRestResponse(socket, 200, QJsonObject{{"status", "removed"}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }
    if (sub == "log" && method == "GET") {
        QJsonArray entries;
        for (const QsoRecord &r : log->all()) entries.append(qsoJson(r));
        sendRestResponse(socket, 200, QJsonObject{{"session", contestSessionJson(s)}, {"entries", entries}});
        return;
    }
    if (sub == "adif" && method == "GET") {
        sendHttpResponse(socket, 200, "OK", "text/plain; charset=utf-8", log->toAdif(false, false));
        return;
    }
    if (sub == "merge" && method == "POST") {
        // Copy the contest's contacts into the station log; those already
        // there (same date, time, call, frequency, mode) are skipped.
        const int total = log->count();
        const int added = logbook_.merge(log->all());
        if (added) logbookReset();
        if (sharedMode_ && access_) access_->audit("contest-merge", logWho(who), QString("%1: %2 added of %3").arg(s.title).arg(added).arg(total));
        qInfo().noquote() << "Contest:" << s.title << "copied to the station log," << added << "added of" << total;
        sendRestResponse(socket, 200, QJsonObject{{"added", added}, {"skipped", total - added}});
        return;
    }
    sendRestResponse(socket, sub == "log" || sub == "adif" || sub == "merge" ? 405 : 404,
                     QJsonObject{{"error", sub == "log" || sub == "adif" || sub == "merge" ? "Method not allowed" : "Not found"}});
}

void webServer::configureLogbook(const QString &logbookOverride,
                                 const QString &remoteLogOverride,
                                 bool noRemoteLog, bool remoteLogDecodes)
{
    auto settings = openSettings();

    // Station identity first: the logbook and the remote logger both stamp
    // QSOs with it.
    applyStationCallsign(settings->value("Station/Callsign").toString(),
                         settings->value("Station/Grid").toString(), false);
    loadCwMacros();
    loadDvReceiver();
    loadContestKeyer();
    loadContestClips();

    // --logbook wins over Logbook= in the settings file.  A relative path in
    // a named profile resolves next to that profile, so contest.conf can
    // carry its own contest.adi.
    QString path = logbookOverride.isEmpty() ? settings->value("Logbook").toString()
                                             : logbookOverride;
    if (path.isEmpty())
        path = QDir(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation))
                   .filePath(QStringLiteral("logbook.adi"));
    else if (QFileInfo(path).isRelative() && !packetSettingsFile_.isEmpty())
        path = QFileInfo(packetSettingsFile_).dir().filePath(path);
    path = QDir::cleanPath(path);

    if (logbook_.open(path))
        qInfo().noquote() << "Logbook:" << path << QString("(%1 QSOs)").arg(logbook_.count());
    else
        qWarning().noquote() << "Logbook: cannot open or create" << path << "- QSOs will not be saved";

    // A container without a volume keeps the file only as long as the
    // container lives, and since browsers now hand their log to the server
    // that would be silent data loss for anyone upgrading a `docker run`
    // without a -v.  Detection lives in Logbook::isPersistentLocation (see
    // the block comment there for how and its limits); here we log it and
    // pass `persistent` to every browser, which keeps its own copy of what
    // it logs while this is false (SPA: logbookPersistent).
    logbookPersistent_ = Logbook::isPersistentLocation(QFileInfo(path).absolutePath());
    if (!logbookPersistent_)
        qWarning().noquote() << "Logbook: NOT PERSISTENT -" << path
                             << "is inside the container's own filesystem and will be lost when the"
                             << "container is recreated. Mount a volume at /data (see DOCKER.md).";

    // Remote logging is a server-side setting only ([RemoteLog] in the
    // settings file, --remote-log on the command line): where the station's
    // QSO stream goes is deployment configuration, and the browser has no
    // login, so it only gets to see the state (rigInfo.remoteLog*).
    // --remote-log implies enable, --no-remote-log wins (same rules as
    // rigctld).  The WSJTX/* keys are read as a fallback for the dev builds
    // that briefly used them.
    const auto setting = [&settings](const char *key, const QVariant &def) {
        const QVariant v = settings->value(QString("RemoteLog/") + key);
        return v.isValid() ? v : settings->value(QString("WSJTX/") + key, def);
    };
    wsjtxDecodes_ = remoteLogDecodes || setting("Decodes", false).toBool();
    wsjtxTarget_ = remoteLogOverride.isEmpty() ? setting("Target", QString()).toString()
                                               : remoteLogOverride;
    const bool enabled = !remoteLogOverride.isEmpty() || setting("Enabled", false).toBool();
    if (noRemoteLog || !enabled || wsjtxTarget_.isEmpty())
        qInfo() << "Remote log: disabled";
    else if (configureWsjtxTarget(wsjtxTarget_))
        qInfo().noquote() << "Remote log: sending QSOs to" << wsjtxAddress_.toString() + ':' + QString::number(wsjtxPort_)
                          << "as" << wsjtxId_ << (wsjtxDecodes_ ? "(WSJT-X UDP protocol, with decodes)" : "(WSJT-X UDP protocol)");
    else
        qWarning() << "Remote log: cannot resolve target" << wsjtxTarget_;
}

// ---------------------------------------------------------------------------
// SSTV image gallery.  The browser decodes the pictures (sstv-panel.js) and
// uploads each one as a PNG so every device sees the same gallery; the
// server only keeps the files, <id>.png next to <id>.json with the metadata,
// and tells every browser of a change with {"type":"sstvGallery"}.
// ---------------------------------------------------------------------------
static const int SSTV_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
static const char SSTV_PNG_MAGIC[8] = { '\x89', 'P', 'N', 'G', '\r', '\n', '\x1a', '\n' };

static bool sstvIdOk(const QString &id)
{
    if (id.isEmpty() || id.size() > 64) return false;
    for (const QChar c : id)
        if (!(c.isLetterOrNumber() && c.unicode() < 128) && c != '-') return false;
    return true;
}

void webServer::configureSstvDir(const QString &sstvDirOverride)
{
    auto settings = openSettings();
    // --sstv-dir wins over SstvDir= in the settings file; a relative path in
    // a named profile resolves next to that profile, like the logbook.
    QString dir = sstvDirOverride.isEmpty() ? settings->value("SstvDir").toString() : sstvDirOverride;
    if (dir.isEmpty())
        dir = QDir(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation)).filePath(QStringLiteral("sstv"));
    else if (QFileInfo(dir).isRelative() && !packetSettingsFile_.isEmpty())
        dir = QFileInfo(packetSettingsFile_).dir().filePath(dir);
    dir = QDir::cleanPath(dir);
    if (!QDir().mkpath(dir)) {
        qWarning().noquote() << "SSTV gallery: cannot create" << dir << "- received pictures will not be kept";
        sstvDir_.clear();
        return;
    }
    sstvDir_ = dir;
    sstvPersistent_ = Logbook::isPersistentLocation(dir);
    qInfo().noquote() << "SSTV gallery:" << dir << QString("(%1 images)").arg(sstvGalleryList().size());
    if (!sstvPersistent_)
        qWarning().noquote() << "SSTV gallery: NOT PERSISTENT -" << dir
                             << "is inside the container's own filesystem. Mount a volume at /data (see DOCKER.md).";
}

// Newest first: ids start with the UTC timestamp.
QJsonArray webServer::sstvGalleryList() const
{
    QJsonArray out;
    if (sstvDir_.isEmpty()) return out;
    const QDir d(sstvDir_);
    const QFileInfoList metas = d.entryInfoList(QStringList() << "*.json", QDir::Files, QDir::Name | QDir::Reversed);
    for (const QFileInfo &fi : metas) {
        QFile f(fi.absoluteFilePath());
        if (!f.open(QIODevice::ReadOnly)) continue;
        QJsonObject o = QJsonDocument::fromJson(f.readAll()).object();
        if (o.isEmpty()) continue;
        o["id"] = fi.completeBaseName();
        if (!o.contains("kind")) o["kind"] = "rx";
        o["bytes"] = QFileInfo(d.filePath(fi.completeBaseName() + ".png")).size();
        out.append(o);
    }
    return out;
}

void webServer::sstvGalleryChanged()
{
    sendJsonToAll(QJsonObject{{"type", "sstvGallery"}, {"count", sstvGalleryList().size()}});
}

void webServer::handleSstvRequest(QTcpSocket *socket, const QString &method, const QString &p,
                                  const QUrlQuery &query, const QByteArray &body)
{
    const QString base = QStringLiteral("/api/v1/sstv/images");
    if (sstvDir_.isEmpty()) {
        sendRestResponse(socket, 503, QJsonObject{{"error", "SSTV gallery directory unavailable"}});
        return;
    }
    const QDir d(sstvDir_);
    if (p == base) {
        if (method == "GET") {
            const QJsonArray list = sstvGalleryList();
            sendRestResponse(socket, 200, QJsonObject{{"images", list}, {"count", list.size()},
                                                      {"dir", sstvDir_}, {"persistent", sstvPersistent_}});
        } else if (method == "POST") {
            if (body.size() > SSTV_IMAGE_MAX_BYTES) {
                sendRestResponse(socket, 413, QJsonObject{{"error", "Image larger than 4 MB"}});
                return;
            }
            if (body.size() < 8 || memcmp(body.constData(), SSTV_PNG_MAGIC, 8) != 0) {
                sendRestResponse(socket, 400, QJsonObject{{"error", "Body must be a PNG image"}});
                return;
            }
            QDateTime ts = QDateTime::fromString(query.queryItemValue("ts"), Qt::ISODateWithMs);
            if (!ts.isValid()) ts = QDateTime::currentDateTimeUtc();
            ts = ts.toUTC();
            const QString id = ts.toString("yyyyMMdd'T'HHmmss'Z'") + '-'
                             + QString("%1").arg(QRandomGenerator::global()->bounded(65536), 4, 16, QChar('0'));
            // kind: "rx" (received off the air) or "tx" (a picture the user
            // loaded to send); the gallery lists them apart.
            const QString kind = query.queryItemValue("kind") == QLatin1String("tx") ? QStringLiteral("tx") : QStringLiteral("rx");
            const QJsonObject meta{
                {"ts", ts.toString(Qt::ISODateWithMs)},
                {"kind", kind},
                {"name", query.queryItemValue("name").left(64)},
                {"mode", query.queryItemValue("mode").left(32)},
                {"freqHz", query.queryItemValue("freq").toLongLong()},
                {"call", query.queryItemValue("call").left(16).toUpper()},
                {"complete", query.queryItemValue("complete") != "0"},
                {"w", query.queryItemValue("w").toInt()},
                {"h", query.queryItemValue("h").toInt()},
            };
            QSaveFile png(d.filePath(id + ".png"));
            QSaveFile json(d.filePath(id + ".json"));
            bool ok = png.open(QIODevice::WriteOnly) && png.write(body) == body.size() && png.commit();
            ok = ok && json.open(QIODevice::WriteOnly)
                    && json.write(QJsonDocument(meta).toJson(QJsonDocument::Compact)) > 0 && json.commit();
            if (!ok) {
                QFile::remove(d.filePath(id + ".png"));
                QFile::remove(d.filePath(id + ".json"));
                qWarning().noquote() << "SSTV gallery: cannot write" << d.filePath(id + ".png");
                sendRestResponse(socket, 500, QJsonObject{{"error", "Cannot write the image"}});
                return;
            }
            qInfo().noquote() << "SSTV gallery: stored" << id << kind << meta.value("mode").toString()
                              << QString("(%1 bytes)").arg(body.size());
            const int count = sstvGalleryList().size();
            sstvGalleryChanged();
            sendRestResponse(socket, 200, QJsonObject{{"id", id}, {"count", count}});
        } else {
            sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        }
        return;
    }
    QString id = p.mid(base.size());
    if (!id.startsWith('/')) { sendRestResponse(socket, 404, QJsonObject{{"error", "Unknown API endpoint"}}); return; }
    id = id.mid(1);
    const bool wantPng = id.endsWith(".png");
    if (wantPng) id.chop(4);
    if (!sstvIdOk(id) || !QFile::exists(d.filePath(id + ".json"))) {
        sendRestResponse(socket, 404, QJsonObject{{"error", "Image not found"}});
        return;
    }
    if (method == "GET" && wantPng) {
        QFile f(d.filePath(id + ".png"));
        if (!f.open(QIODevice::ReadOnly)) {
            sendRestResponse(socket, 404, QJsonObject{{"error", "Image not found"}});
            return;
        }
        // An id is never reused: the browser may keep the picture for good.
        sendHttpResponse(socket, 200, "OK", "image/png", f.readAll(),
                         "Cache-Control: private, max-age=31536000, immutable\r\n");
    } else if (method == "DELETE") {
        QFile::remove(d.filePath(id + ".png"));
        QFile::remove(d.filePath(id + ".json"));
        qInfo().noquote() << "SSTV gallery: deleted" << id;
        const int count = sstvGalleryList().size();
        sstvGalleryChanged();
        sendRestResponse(socket, 200, QJsonObject{{"count", count}});
    } else {
        sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
    }
}

// --- Logbook mutations: file, then WebSocket delta, then WSJT-X ---
// Every browser applies the delta to whatever page it has loaded; nobody
// ever receives the whole log.

// --- who sees, changes and exports what (declared with the rules) ---

bool webServer::isClubCall(const QString &stationCall) const
{
    // A record without STATION_CALLSIGN was made at this station before the
    // field was filled in: it is the station's.
    return stationCall.isEmpty() || stationCall == reporterCallsign;
}

bool webServer::logSees(const AccessPrincipal *who, const QsoRecord &r) const
{
    if (!sharedMode_ || !who) return true;
    if (who->role == Access::Role::Admin) return true;
    if (!who->authenticated) return false;                  // visitors see no log
    if (!r.userId.isEmpty() && r.userId == who->userId) return true;
    return isClubCall(r.stationCall);
}

bool webServer::logMayChange(const AccessPrincipal *who, const QsoRecord &r) const
{
    if (!sharedMode_ || !who) return true;
    if (who->role == Access::Role::Admin) return true;
    return who->authenticated && Access::roleAllows(who->role, Access::Cap::Tx)
           && !r.userId.isEmpty() && r.userId == who->userId;
}

bool webServer::logMayExport(const AccessPrincipal *who, const QsoRecord &r, bool own) const
{
    if (!sharedMode_ || !who) return true;
    if (who->role == Access::Role::Admin && !own) return isClubCall(r.stationCall);
    // An upload to LoTW and the like is per callsign: a member's export is
    // the QSOs they made on their own call.
    return who->authenticated && !who->callsign.isEmpty() && !r.userId.isEmpty() && r.userId == who->userId
           && r.stationCall == who->callsign && !isClubCall(r.stationCall);
}

Logbook::Filter webServer::logFilter(const AccessPrincipal *who) const
{
    if (!sharedMode_ || !who || who->role == Access::Role::Admin) return Logbook::Filter();
    return [this, who](const QsoRecord &r) { return logSees(who, r); };
}

Logbook::Filter webServer::logExportFilter(const AccessPrincipal *who, bool own) const
{
    if (!sharedMode_ || !who) return Logbook::Filter();
    return [this, who, own](const QsoRecord &r) { return logMayExport(who, r, own); };
}

// The viewer's own numbers: how many records they see, how many of what
// they may export are not exported yet.  From the per-(account, call)
// tallies, so a broadcast costs a handful of additions per socket.
void webServer::logCounts(const AccessPrincipal *who, int *count, int *unexported) const
{
    const bool admin = who && who->role == Access::Role::Admin;
    if (!sharedMode_ || !who) {
        const Logbook::Tally all = logbook_.tally([](const QString &, const QString &) { return true; });
        *count = logbook_.count();
        *unexported = all.unexported;
    } else if (admin) {
        *count = logbook_.count();
        *unexported = logbook_.tally([this](const QString &, const QString &call) { return isClubCall(call); }).unexported;
    } else if (who->authenticated) {
        const QString me = who->userId, mine = who->callsign;
        *count = logbook_.tally([&](const QString &user, const QString &call) {
            return isClubCall(call) || (!user.isEmpty() && user == me); }).count;
        *unexported = mine.isEmpty() ? 0 : logbook_.tally([&](const QString &user, const QString &call) {
            return !user.isEmpty() && user == me && call == mine && !isClubCall(call); }).unexported;
    } else {
        *count = 0;
        *unexported = 0;
    }
}

QJsonObject webServer::qsoJson(const QsoRecord &r) const
{
    QJsonObject o = r.toJson();
    if (sharedMode_ && access_ && !r.userId.isEmpty()) {
        bool found = false;
        const AccessUser u = access_->user(r.userId, &found);
        o["operatorName"] = found ? u.name : QStringLiteral("deleted account");
    }
    return o;
}

QString webServer::logWho(const AccessPrincipal *who) const
{
    if (!who) return QStringLiteral("-");
    QString ip = restIp_;
    if (restPrincipal_ != who) {
        for (auto it = wsInfo.constBegin(); it != wsInfo.constEnd(); ++it)
            if (&it.value().who == who) { ip = it.value().ip; break; }
    }
    return AccessControl::who(who->authenticated ? who->name : QStringLiteral("anonymous"), ip);
}

void webServer::logbookSend(const QsoRecord *about, const std::function<QJsonObject(const AccessPrincipal *)> &make)
{
    if (!sharedMode_) {
        sendJsonToAll(make(nullptr));
        return;
    }
    for (QWebSocket *c : wsClients) {
        const auto it = wsInfo.constFind(c);
        if (it == wsInfo.constEnd()) continue;
        if (about && !logSees(&it->who, *about)) continue;
        sendJsonTo(c, make(&it->who));
    }
}

QJsonObject webServer::logbookSummary(const AccessPrincipal *who) const
{
    int count = 0, unexported = 0;
    logCounts(who, &count, &unexported);
    return QJsonObject{{"type", "logbook"}, {"count", count},
                       {"unexported", unexported}, {"persistent", logbookPersistent_}};
}

bool webServer::logbookAdd(QsoRecord &r, const AccessPrincipal *who)
{
    if (sharedMode_ && who) {
        // The server says who and under which call, whatever the client sent:
        // the call on the air right now, the account's own callsign, the account.
        if (r.isValid()) {
            r.stationCall = onAirCall();
            r.operatorCall = who->authenticated ? who->callsign : QString();
            r.userId = who->authenticated ? who->userId : QString();
        }
    } else if (r.isValid() && r.stationCall.isEmpty()) {
        r.stationCall = onAirCall();
    }
    if (!r.isValid() || !logbook_.add(r)) return false;
    const QJsonObject qso = qsoJson(r);
    logbookSend(&r, [&](const AccessPrincipal *viewer) {
        int count = 0, unexported = 0;
        logCounts(viewer, &count, &unexported);
        return QJsonObject{{"type", "qsoAdded"}, {"qso", qso}, {"count", count}, {"unexported", unexported}};
    });
    // The remote logger is the station's: a guest's QSOs under their own
    // call are not forwarded to it.
    if (!sharedMode_ || isClubCall(r.stationCall)) wsjtxSendQso(r);
    return true;
}

bool webServer::logbookUpdate(const QString &id, QsoRecord r, const AccessPrincipal *who)
{
    const QsoRecord *stored = logbook_.find(id);
    if (!stored) return false;
    // An edit never moves a record to another account; with --shared it
    // does not change the call it was made under or its operator either.
    r.userId = stored->userId;
    if (sharedMode_) {
        r.stationCall = stored->stationCall;
        r.operatorCall = stored->operatorCall;
    }
    if (!logbook_.update(id, r)) return false;
    const QsoRecord now = *logbook_.find(id);
    const QJsonObject qso = qsoJson(now);
    logbookSend(&now, [&](const AccessPrincipal *) {
        return QJsonObject{{"type", "qsoUpdated"}, {"qso", qso}};
    });
    if (sharedMode_ && who && access_)
        access_->audit("qso-edit", logWho(who), id + " " + now.call);
    return true;
}

bool webServer::logbookRemove(const QString &id, const AccessPrincipal *who)
{
    const QsoRecord *stored = logbook_.find(id);
    if (!stored) return false;
    const QsoRecord gone = *stored;
    if (!logbook_.remove(id)) return false;
    logbookSend(&gone, [&](const AccessPrincipal *viewer) {
        int count = 0, unexported = 0;
        logCounts(viewer, &count, &unexported);
        return QJsonObject{{"type", "qsoDeleted"}, {"id", id}, {"count", count}, {"unexported", unexported}};
    });
    if (sharedMode_ && who && access_)
        access_->audit("qso-delete", logWho(who), id + " " + gone.call);
    return true;
}

// Tell every client the log changed wholesale (import, merge, clear): they
// drop what they have and re-fetch page 1.
void webServer::logbookReset()
{
    logbookSend(nullptr, [this](const AccessPrincipal *viewer) { return logbookSummary(viewer); });
}

bool webServer::logbookClear(const char *who)
{
    QString backup;
    if (!logbook_.clear(&backup)) {
        qWarning() << "Logbook: clear failed (" << who << ")";
        return false;
    }
    if (backup.isEmpty()) qInfo().noquote() << "Logbook: cleared (" << who << "), it was already empty";
    else qInfo().noquote() << "Logbook: cleared (" << who << "), previous file kept as" << backup;
    logbookReset();
    return true;
}

// --- WSJT-X UDP emitter ---

bool webServer::configureWsjtxTarget(const QString &target)
{
    QString host = target.trimmed();
    quint16 port = 2237;
    const int colon = host.lastIndexOf(':');
    // host:port — but leave a bare IPv6 literal alone
    if (colon > 0 && !host.mid(colon + 1).contains(':')) {
        bool ok = false;
        const int p = host.mid(colon + 1).toInt(&ok);
        if (ok && p > 0 && p < 65536) {
            port = quint16(p);
            host = host.left(colon);
        }
    }
    QHostAddress address;
    if (!address.setAddress(host)) {
        const auto found = QHostInfo::fromName(host).addresses();
        if (found.isEmpty()) return false;
        address = found.first();
    }
    wsjtxAddress_ = address;
    wsjtxPort_ = port;
    wsjtxEnabled_ = true;
    if (!wsjtxSocket_) wsjtxSocket_ = new QUdpSocket(this);
    if (!wsjtxHeartbeatTimer_) {
        wsjtxHeartbeatTimer_ = new QTimer(this);
        connect(wsjtxHeartbeatTimer_, &QTimer::timeout, this, &webServer::wsjtxSendHeartbeat);
    }
    // Listeners (JTAlert, GridTracker) drop a client whose heartbeats stop.
    wsjtxHeartbeatTimer_->start(15000);
    wsjtxSendHeartbeat();
    return true;
}

void webServer::wsjtxSendDatagram(const QByteArray &packet)
{
    if (!wsjtxEnabled_ || !wsjtxSocket_) return;
    wsjtxSocket_->writeDatagram(packet, wsjtxAddress_, wsjtxPort_);
}

void webServer::wsjtxSendHeartbeat()
{
    wsjtxSendDatagram(WsjtxMessage::heartbeat(wsjtxId_, WsjtxMessage::Schema,
                                              QString(WFWEB_VERSION),
                                              QString(wfwebGitShort())));
    wsjtxSendStatus();
}

void webServer::wsjtxSendStatus()
{
    WsjtxMessage::StatusFields status;
    if (queue && rigCaps) {
        const vfoCommandType v = queue->getVfoCommand(vfoA, 0, false);
        const cacheItem fc = operatingFreqCache(v);
        if (fc.value.isValid()) status.dialFrequency = fc.value.value<freqt>().Hz;
        const cacheItem mc = operatingModeCache(v);
        if (mc.value.isValid()) status.mode = modeToString(mc.value.value<modeInfo>());
    }
    if (digiActive && (digiMode == QLatin1String("FT8") || digiMode == QLatin1String("FT4")))
        status.mode = digiMode;
    status.txMode = status.mode;
    status.deCall = onAirCall();
    status.deGrid = reporterGrid;
    wsjtxSendDatagram(WsjtxMessage::status(wsjtxId_, status));
}

void webServer::wsjtxSendClose()
{
    if (wsjtxEnabled_) wsjtxSendDatagram(WsjtxMessage::close(wsjtxId_));
}

void webServer::wsjtxSendQso(const QsoRecord &q)
{
    if (!wsjtxEnabled_) return;
    wsjtxSendStatus();
    QDateTime when(QDate::fromString(q.date, "yyyyMMdd"), QTime::fromString(q.time, "hhmmss"), Qt::UTC);
    if (!when.isValid()) when = QDateTime::currentDateTimeUtc();

    WsjtxMessage::QsoFields f;
    f.dateOff = when;
    f.dateOn = when;
    f.dxCall = q.call;
    f.dxGrid = q.theirGrid;
    f.txFrequency = quint64(q.freq);
    f.mode = q.mode;
    f.reportSent = q.rstSent;
    f.reportReceived = q.rstRcvd;
    f.comments = q.comment;
    f.name = q.name;
    f.myCall = q.stationCall.isEmpty() ? onAirCall() : q.stationCall;
    f.myGrid = q.grid.isEmpty() ? reporterGrid : q.grid;
    // Contest exchange, as WSJT-X fills them for Field Day / RTTY RU.
    f.exchangeSent = q.stx;
    f.exchangeReceived = q.srx.isEmpty() ? q.exch : (q.exch.isEmpty() ? q.srx : q.srx + ' ' + q.exch);
    // Both messages, exactly as WSJT-X does: loggers pick whichever they parse.
    wsjtxSendDatagram(WsjtxMessage::qsoLogged(wsjtxId_, f));
    wsjtxSendDatagram(WsjtxMessage::loggedAdif(wsjtxId_, (Logbook::adifHeader() + q.toAdif()).trimmed()));
}

void webServer::wsjtxSendDecode(const QJsonObject &cmd)
{
    // Two browsers decoding the same audio report the same decode; forward
    // each distinct (slot time, offset, text) once within 30 s.
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    const QString key = cmd["time"].toString() + '|' + QString::number(cmd["df"].toInt())
                      + '|' + cmd["message"].toString();
    for (auto it = wsjtxDecodesSent_.begin(); it != wsjtxDecodesSent_.end();) {
        if (now - it.value() > 30000) it = wsjtxDecodesSent_.erase(it);
        else ++it;
    }
    if (wsjtxDecodesSent_.contains(key)) return;
    wsjtxDecodesSent_.insert(key, now);

    WsjtxMessage::DecodeFields d;
    d.time = QTime::fromString(cmd["time"].toString(), "hh:mm:ss");
    d.snr = cmd["snr"].toInt();
    d.deltaTime = cmd["dt"].toDouble();
    d.deltaFrequency = quint32(qMax(0, cmd["df"].toInt()));
    d.mode = cmd["mode"].toString();
    d.message = cmd["message"].toString();
    wsjtxSendDatagram(WsjtxMessage::decode(wsjtxId_, d));
}

void webServer::setInstanceName(const QString &name)
{
    instanceName_ = name;
    // Same convention as WSJT-X's "--rig-name": listeners show the tag.
    wsjtxId_ = name.isEmpty() ? QStringLiteral("wfweb") : QStringLiteral("wfweb - ") + name;
}

static QSettings *packetSettingsFor(const QString &file)
{
    return file.isEmpty()
        ? new QSettings()
        : new QSettings(file, QSettings::IniFormat);
}

void webServer::packetLoadSettings()
{
    QSettings *s = packetSettingsFor(packetSettingsFile_);
    packetEnabled = s->value("Packet/Enabled", false).toBool();
    int m = s->value("Packet/Mode", 300).toInt();
    if (m == 300 || m == 1200 || m == 9600) packetMode = m;
    delete s;
    qInfo() << "Web: Packet prefs loaded — enabled=" << packetEnabled
            << "mode=" << packetMode;
}

void webServer::packetSaveSettings()
{
    QSettings *s = packetSettingsFor(packetSettingsFile_);
    s->setValue("Packet/Enabled", packetEnabled);
    s->setValue("Packet/Mode", packetMode);
    s->sync();
    delete s;
}

// ---- AX.25 connected-mode terminal session helpers ----

QString webServer::termMakeSid()
{
    return QStringLiteral("t%1").arg(termNextSidNum++);
}

QJsonObject webServer::termSessionToJson(const TerminalSession *s) const
{
    QJsonObject j;
    j["sid"] = s->sid;
    j["chan"] = s->chan;
    j["ownCall"] = s->ownCall;
    j["peerCall"] = s->peerCall;
    QJsonArray digisJ;
    for (const QString &d : s->digis) digisJ.append(d);
    j["digis"] = digisJ;
    const char *st = "disconnected";
    switch (s->state) {
    case TerminalSession::Disconnected:  st = "disconnected"; break;
    case TerminalSession::Connecting:    st = "connecting";   break;
    case TerminalSession::Connected:     st = "connected";    break;
    case TerminalSession::Disconnecting: st = "disconnecting";break;
    }
    j["state"] = QString::fromLatin1(st);
    j["incoming"] = s->incoming;
    j["createdMs"] = (qint64)s->createdMs;
    return j;
}

QJsonObject webServer::termScrollbackEntry(const QString &dir, const QByteArray &data)
{
    QJsonObject e;
    e["ts"] = QDateTime::currentMSecsSinceEpoch();
    e["dir"] = dir;          // "rx" | "tx" | "info"
    // Send as UTF-8 string for printable text; binary payloads still survive
    // round-tripping because Qt's QString::fromUtf8 preserves byte sequences
    // it can decode and uses replacement characters otherwise.  YAPP-C
    // (M6) will switch to base64.
    e["data"] = QString::fromUtf8(data);
    return e;
}

void webServer::termAppendScrollback(TerminalSession *s, const QJsonObject &entry)
{
    s->scrollback.append(entry);
    while (s->scrollback.size() > TERM_SCROLLBACK_MAX) s->scrollback.removeFirst();
    s->lastActivityMs = QDateTime::currentMSecsSinceEpoch();
}

void webServer::termBroadcastSession(const TerminalSession *s)
{
    QJsonObject notify = termSessionToJson(s);
    notify["type"] = "termSession";
    sendJsonToAll(notify);
}

void webServer::termBroadcastData(const QString &sid, const QJsonObject &entry)
{
    QJsonObject notify = entry;
    notify["type"] = "termData";
    notify["sid"] = sid;
    sendJsonToAll(notify);
}

webServer::TerminalSession *webServer::termFindByEndpoints(int chan,
                                                            const QString &own,
                                                            const QString &peer)
{
    for (TerminalSession *s : termSessions) {
        if (s->chan == chan && s->ownCall == own && s->peerCall == peer)
            return s;
    }
    return nullptr;
}

void webServer::termEnsureRegistered(int chan, const QString &ownCall)
{
    if (termRegisteredOwnCalls.contains(ownCall)) return;
    if (!axProc) return;
    termRegisteredOwnCalls.insert(ownCall);
    QMetaObject::invokeMethod(axProc, "registerCallsign", Qt::QueuedConnection,
                              Q_ARG(int, TERM_FIXED_CLIENT),
                              Q_ARG(int, chan),
                              Q_ARG(QString, ownCall));
}

void webServer::onAxLinkEstablished(int client, int chan,
                                    const QString &peerCall, const QString &ownCall,
                                    bool incoming)
{
    (void)client;
    TerminalSession *s = termFindByEndpoints(chan, ownCall, peerCall);
    if (!s) {
        // Inbound to a registered own_call: create a session record so the
        // browser can attach.  The user might not have a UI tab open yet —
        // termList will surface it on next refresh.
        s = new TerminalSession();
        s->sid = termMakeSid();
        s->chan = chan;
        s->ownCall = ownCall;
        s->peerCall = peerCall;
        s->incoming = true;
        s->createdMs = QDateTime::currentMSecsSinceEpoch();
        s->lastActivityMs = s->createdMs;
        termSessions.insert(s->sid, s);
    }
    // The station answered a connect on its own: nobody's command, so
    // nobody's 'tx' line.  Named here, with the far end's call (letters,
    // digits and the SSID dash only: it came off the air).
    if (incoming && sharedMode_ && access_) {
        static const QRegularExpression notCall(QStringLiteral("[^A-Za-z0-9-]"));
        access_->audit("tx", QStringLiteral("-@-"), QString("packet link from %1 to %2 %3")
                       .arg(QString(peerCall).remove(notCall).left(12), QString(ownCall).remove(notCall).left(12), operatingText()));
    }
    s->state = TerminalSession::Connected;
    // Session first, data second: a brand-new (inbound) sid must reach the
    // browser as a termSession so the tab is created and promoted; the
    // termData then lands in that tab.  The browser only pulls termHistory
    // when the active tab changes, so without the termData broadcast these
    // info lines were invisible until a reload.
    QJsonObject e = termScrollbackEntry(QStringLiteral("info"),
        QString("*** CONNECTED to %1").arg(peerCall).toUtf8());
    termAppendScrollback(s, e);
    termBroadcastSession(s);
    termBroadcastData(s->sid, e);
    qInfo().noquote() << "Web: AX.25 link up" << s->sid
                      << ownCall << "<->" << peerCall
                      << (incoming ? "(inbound)" : "(outbound)");
}

void webServer::onAxLinkTerminated(int client, int chan,
                                   const QString &peerCall, const QString &ownCall,
                                   int timeout)
{
    (void)client;
    TerminalSession *s = termFindByEndpoints(chan, ownCall, peerCall);
    if (!s) return;
    s->state = TerminalSession::Disconnected;
    QString reason = timeout ? QStringLiteral("*** DISCONNECTED (link timeout)")
                             : QStringLiteral("*** DISCONNECTED");
    QJsonObject e = termScrollbackEntry(QStringLiteral("info"), reason.toUtf8());
    termAppendScrollback(s, e);
    termBroadcastSession(s);
    termBroadcastData(s->sid, e);
    qInfo().noquote() << "Web: AX.25 link down" << s->sid
                      << "timeout=" << timeout;
}

void webServer::onAxRxData(int client, int chan,
                           const QString &peerCall, const QString &ownCall,
                           int pid, const QByteArray &data)
{
    (void)client; (void)pid;
    TerminalSession *s = termFindByEndpoints(chan, ownCall, peerCall);
    if (!s) {
        qWarning() << "Web: AX.25 rxData for unknown session"
                   << ownCall << "<->" << peerCall << "chan=" << chan;
        return;
    }
    // Split the incoming stream into ordinary text + YAPP frames.  YAPP
    // frames (SOH-led) are dispatched by yappHandleFrame; what comes back
    // in textOut is just the non-YAPP bytes, which become normal scrollback.
    QByteArray textOut;
    yappFeedIncoming(s, data, textOut);
    if (!textOut.isEmpty()) {
        QJsonObject entry = termScrollbackEntry(QStringLiteral("rx"), textOut);
        termAppendScrollback(s, entry);
        termBroadcastData(s->sid, entry);
    }
}

void webServer::onAxDataAcked(int client, int chan,
                              const QString &ownCall, const QString &peerCall,
                              int count)
{
    (void)client;
    if (count <= 0) return;
    TerminalSession *s = termFindByEndpoints(chan, ownCall, peerCall);
    if (!s) return;     // ack for a session we don't track — silent drop
    QJsonObject notify;
    notify["type"]  = "termAck";
    notify["sid"]   = s->sid;
    notify["count"] = count;
    sendJsonToAll(notify);
}

// ---- YAPP framing (per IW3FQG spec, www.ir3ip.net/iw3fqg/doc/yapp.htm) ----
//
// Each packet is identified by its leading control byte; the remaining
// bytes are either a fixed 1-byte signature (for ENQ/ACK/ETX forms) or
// a length-prefixed payload (for SOH/STX/CAN forms).
//
//   SI (Send_Init)  ENQ(0x05) 0x01
//   RR (Rcv_Rdy)    ACK(0x06) 0x01
//   AF (Ack_EOF)    ACK(0x06) 0x03
//   HD (Header)     SOH(0x01) len  "<filename>\0<size-ascii>\0"  [data also
//                                   optionally carries date/time per YAPP-C]
//   DT (Data)       STX(0x02) len  <bytes>   ; len==0 means 256 bytes
//   EF (End_Of_File) ETX(0x03) 0x01
//   CN (Cancel)     CAN(0x18) len  [optional ASCII reason]
//
// The earlier implementation used SOH-led frames with a type letter
// inside — that framing interoperates only with its mirror image and
// fails against real YAPP peers (BPQ, classic YAPP clients).

QByteArray webServer::yappBuildSI() { return QByteArray("\x05\x01", 2); }
QByteArray webServer::yappBuildRR() { return QByteArray("\x06\x01", 2); }
QByteArray webServer::yappBuildRF() { return QByteArray("\x06\x02", 2); }
QByteArray webServer::yappBuildAF() { return QByteArray("\x06\x03", 2); }
QByteArray webServer::yappBuildAT() { return QByteArray("\x06\x04", 2); }
QByteArray webServer::yappBuildEF() { return QByteArray("\x03\x01", 2); }
QByteArray webServer::yappBuildET() { return QByteArray("\x04\x01", 2); }

QByteArray webServer::yappBuildHD(const QString &name, qint64 size)
{
    QByteArray body;
    body.append(name.toUtf8());
    body.append('\0');
    body.append(QString::number(size).toLatin1());
    body.append('\0');
    // No date/time — classic YAPP accepts an HD with just name\0size\0.
    Q_ASSERT(body.size() > 0 && body.size() <= 255);
    QByteArray out;
    out.reserve(body.size() + 2);
    out.append((char)0x01);                        // SOH
    out.append((char)(uchar)body.size());
    out.append(body);
    return out;
}

QByteArray webServer::yappBuildDT(const QByteArray &chunk)
{
    Q_ASSERT(chunk.size() > 0 && chunk.size() <= 256);
    QByteArray out;
    out.reserve(chunk.size() + 2);
    out.append((char)0x02);                        // STX
    // len=0 encodes 256 per spec — only legal when chunk is exactly 256
    out.append((char)(uchar)(chunk.size() == 256 ? 0 : chunk.size()));
    out.append(chunk);
    return out;
}

QByteArray webServer::yappBuildCN(const QString &reason)
{
    QByteArray body = reason.toUtf8();
    if (body.size() > 255) body.truncate(255);
    QByteArray out;
    out.reserve(body.size() + 2);
    out.append((char)0x18);                        // CAN
    out.append((char)(uchar)body.size());
    out.append(body);
    return out;
}

void webServer::yappFeedIncoming(TerminalSession *s, const QByteArray &chunk,
                                 QByteArray &textOut)
{
    YappRxState &y = s->yapp;
    for (int i = 0; i < chunk.size(); i++) {
        quint8 b = (quint8)chunk[i];
        switch (y.phase) {
        case YappRxState::Idle:
            switch (b) {
            case 0x05:                             // ENQ → SI start
                y.phase = YappRxState::AwaitSISig;
                break;
            case 0x06:                             // ACK → RR or AF
                y.phase = YappRxState::AwaitACKSub;
                break;
            case 0x01:                             // SOH → HD
                y.pendingKind = YappKind::HD;
                y.phase = YappRxState::AwaitLen;
                break;
            case 0x02:                             // STX → DT
                y.pendingKind = YappKind::DT;
                y.phase = YappRxState::AwaitLen;
                break;
            case 0x03:                             // ETX → EF
                y.phase = YappRxState::AwaitEFSig;
                break;
            case 0x04:                             // EOT → ET (session end)
                y.phase = YappRxState::AwaitETSig;
                break;
            case 0x18:                             // CAN → CN
                y.pendingKind = YappKind::CN;
                y.phase = YappRxState::AwaitLen;
                break;
            default:
                // Plain terminal text — everything else falls through
                // to the scrollback.  Control bytes that *aren't* YAPP
                // openings (e.g., BEL, VT, FF) also land here; they're
                // rare in practice and a mis-triggered YAPP parse is a
                // bigger UX hit than a stray control char.
                textOut.append((char)b);
                break;
            }
            break;

        case YappRxState::AwaitSISig:
            // Per spec, SI is exactly ENQ+0x01.  If the second byte is
            // not 0x01, treat the ENQ as noise and drop it (do not push
            // the current byte to textOut — it may still be a valid
            // YAPP lead byte, but the preceding stray ENQ is gone).
            if (b == 0x01) yappHandleFrame(s, YappKind::SI, QByteArray());
            y.phase = YappRxState::Idle;
            break;

        case YappRxState::AwaitACKSub:
            switch (b) {
            case 0x01: yappHandleFrame(s, YappKind::RR, QByteArray()); break;
            case 0x02: yappHandleFrame(s, YappKind::RF, QByteArray()); break;
            case 0x03: yappHandleFrame(s, YappKind::AF, QByteArray()); break;
            case 0x04: yappHandleFrame(s, YappKind::AT, QByteArray()); break;
            case 0x05: yappHandleFrame(s, YappKind::CA, QByteArray()); break;
            // 0x06 (ACK ACK = RT, YappC enable) and other variants
            // are silently dropped — we only speak base YAPP today.
            default: break;
            }
            y.phase = YappRxState::Idle;
            break;

        case YappRxState::AwaitEFSig:
            if (b == 0x01) yappHandleFrame(s, YappKind::EF, QByteArray());
            y.phase = YappRxState::Idle;
            break;

        case YappRxState::AwaitETSig:
            if (b == 0x01) yappHandleFrame(s, YappKind::ET, QByteArray());
            y.phase = YappRxState::Idle;
            break;

        case YappRxState::AwaitLen: {
            // Spec: DT treats len=0 as 256 bytes.  HD and CN don't have
            // a documented 256-byte form — a zero-length HD/CN means
            // "no payload" and is dispatched immediately.
            int len = (b == 0 && y.pendingKind == YappKind::DT)
                          ? 256 : (int)b;
            if (len == 0) {
                yappHandleFrame(s, y.pendingKind, QByteArray());
                y.phase = YappRxState::Idle;
            } else {
                y.remaining = len;
                y.buffer.clear();
                y.phase = YappRxState::AwaitData;
            }
            break;
        }

        case YappRxState::AwaitData:
            y.buffer.append((char)b);
            if (--y.remaining == 0) {
                yappHandleFrame(s, y.pendingKind, y.buffer);
                y.phase = YappRxState::Idle;
            }
            break;
        }
    }
}

void webServer::xferBroadcastStart(const TerminalSession *s)
{
    QJsonObject notify;
    notify["type"]  = "termXferStart";
    notify["sid"]   = s->sid;
    notify["dir"]   = s->xfer.dir;
    notify["name"]  = s->xfer.name;
    notify["total"] = (qint64)s->xfer.total;
    notify["phase"] = s->xfer.phase;
    sendJsonToAll(notify);
    qInfo().noquote() << "Web: xferStart" << s->sid << s->xfer.dir
                      << s->xfer.phase
                      << s->xfer.name << s->xfer.total << "B"
                      << "wsClients=" << wsClients.size();
}

void webServer::xferBroadcastProgress(TerminalSession *s, bool force)
{
    // Throttle to at most 10 updates/sec so WS doesn't get flooded on
    // large files.
    qint64 now = QDateTime::currentMSecsSinceEpoch();
    if (!force && now - s->xfer.lastProgressMs < 100) return;
    s->xfer.lastProgressMs = now;

    QJsonObject notify;
    notify["type"]  = "termXferProgress";
    notify["sid"]   = s->sid;
    notify["done"]  = (qint64)s->xfer.done;
    notify["total"] = (qint64)s->xfer.total;
    sendJsonToAll(notify);
    qInfo().noquote() << "Web: xferProgress" << s->sid
                      << s->xfer.done << "/" << s->xfer.total;
}

void webServer::xferBroadcastEnd(const TerminalSession *s, bool aborted)
{
    QJsonObject notify;
    notify["type"]    = "termXferEnd";
    notify["sid"]     = s->sid;
    notify["aborted"] = aborted;
    sendJsonToAll(notify);
}

void webServer::yappHandleFrame(TerminalSession *s, YappKind kind, const QByteArray &data)
{
    YappRxState &y = s->yapp;
    switch (kind) {
    case YappKind::SI: {             // peer wants to send a file
        if (s->xfer.active) {
            // Already busy with another xfer; reject.
            yappSendAB(s);
            return;
        }
        // YAPP SI carries no payload — the sender identity comes from
        // the AX.25 source callsign (which we already have in peerCall).
        QString senderInfo = s->peerCall.isEmpty()
            ? QStringLiteral("(unknown)") : s->peerCall;
        s->xfer.active = true;
        s->xfer.dir    = QStringLiteral("rx");
        s->xfer.phase  = QStringLiteral("awaiting_accept");
        s->xfer.name.clear();
        s->xfer.total  = 0;
        s->xfer.done   = 0;

        QJsonObject notify;
        notify["type"]       = "termXferRequest";
        notify["sid"]        = s->sid;
        notify["senderInfo"] = senderInfo;
        sendJsonToAll(notify);

        QByteArray info = QString("*** %1 wants to send you a file — accept or reject")
            .arg(senderInfo).toUtf8();
        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
        termAppendScrollback(s, e);
        termBroadcastData(s->sid, e);
        qInfo().noquote() << "Web: YAPP SI received" << s->sid << "from" << senderInfo;
        break;
    }

    case YappKind::RR:               // peer accepted our SI
        if (s->xfer.active && s->xfer.dir == "tx" && s->xfer.phase == "awaiting_rr") {
            yappStartDataPhase(s);
        } else {
            qWarning().noquote() << "Web: unexpected YAPP RR" << s->sid
                                 << "active=" << s->xfer.active
                                 << "dir="    << s->xfer.dir
                                 << "phase="  << s->xfer.phase;
        }
        break;

    case YappKind::AF:               // peer ACKed our EF — TX transfer done
        if (s->xfer.active && s->xfer.dir == "tx"
            && s->xfer.phase == "awaiting_af") {
            QByteArray info = QString("*** File sent: %1 (%2 bytes)")
                .arg(s->xfer.name).arg(s->xfer.total).toUtf8();
            QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
            termAppendScrollback(s, e);
            termBroadcastData(s->sid, e);
            xferBroadcastEnd(s, /*aborted=*/false);
            qInfo().noquote() << "Web: YAPP TX complete (AF received)" << s->sid
                              << s->xfer.name << s->xfer.total << "B";
            s->xfer = XferState{};
        } else {
            qWarning().noquote() << "Web: unexpected YAPP AF" << s->sid
                                 << "active=" << s->xfer.active
                                 << "dir="    << s->xfer.dir
                                 << "phase="  << s->xfer.phase;
        }
        break;

    case YappKind::HD: {             // HD — new file starting
        int nul1 = data.indexOf('\0');
        if (nul1 < 0) return;
        QString name = QString::fromUtf8(data.constData(), nul1);
        int nul2 = data.indexOf('\0', nul1 + 1);
        QString szStr = (nul2 < 0)
            ? QString::fromLatin1(data.constData() + nul1 + 1, data.size() - nul1 - 1)
            : QString::fromLatin1(data.constData() + nul1 + 1, nul2 - nul1 - 1);
        qint64 sz = szStr.toLongLong();
        y.filename = name;
        y.filesize = sz;
        y.fileBuf.clear();
        y.active = true;

        // Kick off the shared transfer widget on the UI.
        s->xfer.active = true;
        s->xfer.dir    = QStringLiteral("rx");
        s->xfer.name   = name;
        s->xfer.total  = sz;
        s->xfer.done   = 0;
        xferBroadcastStart(s);

        QByteArray info = QString("*** Incoming file: %1 (%2 bytes)")
            .arg(name).arg(sz).toUtf8();
        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
        termAppendScrollback(s, e);
        termBroadcastData(s->sid, e);
        qInfo().noquote() << "Web: YAPP RX start" << s->sid << name << sz << "B";

        // Per the IW3FQG state table, the receiver must send RF
        // (ACK 0x02) after HD before the sender will start streaming
        // DT chunks.  Without this the link goes silent right after
        // the file header parses.
        yappSendRF(s);
        break;
    }

    case YappKind::RF:               // peer ACKed our HD — start data
        // We don't currently gate DT TX on RF (yappStartDataPhase
        // queues HD+DTs+EF up-front and pumps them).  Logged for
        // visibility; once we add gated-TX, this is where it'd fire.
        qInfo().noquote() << "Web: YAPP RF received (peer ready for DT)" << s->sid;
        break;

    case YappKind::AT:               // peer ACKed end-of-transmission (multi-file)
    case YappKind::CA:               // peer ACKed our cancel — finalize teardown
        // Single-file flows don't normally see these; nothing to do
        // beyond noting that they arrived.
        qInfo().noquote() << "Web: YAPP" << (kind == YappKind::AT ? "AT" : "CA")
                          << "received" << s->sid;
        break;

    case YappKind::ET:               // peer's "end of transmission" — session done
        // Sender is telling us no more files will come in this YAPP
        // session.  We must ACK with AT or the sender stays in
        // YAPP-transfer state and rejects any subsequent terminal text
        // as "Unexpected message during YAPP Transfer".  BPQ sends ET
        // immediately after we AF the last EF.
        yappSendAT(s);
        qInfo().noquote() << "Web: YAPP ET received — AT sent" << s->sid;
        break;

    case YappKind::DT:               // DT — data block
        if (y.active) {
            y.fileBuf.append(data);
            s->xfer.done = y.fileBuf.size();
            xferBroadcastProgress(s);
        }
        break;

    case YappKind::EF: {             // EF — end of file
        if (!y.active) return;
        s->xfer.done = y.fileBuf.size();
        xferBroadcastProgress(s, /*force=*/true);

        // Tell the sender we got the whole file — per spec, the
        // receiver owes AF in response to EF.
        yappSendAF(s);

        QByteArray info = QString("*** File complete: %1 (%2 bytes)")
            .arg(y.filename).arg(y.fileBuf.size()).toUtf8();
        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
        termAppendScrollback(s, e);
        termBroadcastData(s->sid, e);

        QJsonObject notify;
        notify["type"]    = "termFile";
        notify["sid"]     = s->sid;
        notify["name"]    = y.filename;
        notify["bytes"]   = (qint64)y.fileBuf.size();
        notify["dataB64"] = QString::fromLatin1(y.fileBuf.toBase64());
        sendJsonToAll(notify);

        xferBroadcastEnd(s, /*aborted=*/false);
        s->xfer = XferState{};

        qInfo().noquote() << "Web: YAPP RX complete" << s->sid
                          << y.filename << y.fileBuf.size() << "B";

        y.filename.clear();
        y.fileBuf.clear();
        y.filesize = 0;
        y.active = false;
        break;
    }

    case YappKind::CN: {             // cancel from peer
        if (!s->xfer.active) return;
        QString peerReason = QString::fromUtf8(data).trimmed();
        QString reason;
        if (s->xfer.dir == "tx") {
            reason = (s->xfer.phase == "awaiting_rr")
                ? QStringLiteral("*** Peer rejected the transfer")
                : QStringLiteral("*** Transfer aborted by peer");
        } else {
            reason = QString("*** Transfer aborted by sender: %1").arg(y.filename);
        }
        if (!peerReason.isEmpty()) reason += QString(" (%1)").arg(peerReason);
        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), reason.toUtf8());
        termAppendScrollback(s, e);
        termBroadcastData(s->sid, e);

        xferBroadcastEnd(s, /*aborted=*/true);
        s->xfer = XferState{};

        y.filename.clear();
        y.fileBuf.clear();
        y.filesize = 0;
        y.active = false;
        qInfo().noquote() << "Web: YAPP cancel from peer" << s->sid
                          << "reason=" << peerReason;
        break;
    }
    }
}

void webServer::yappSendFile(TerminalSession *s, const QString &name,
                             const QByteArray &data)
{
    if (!axProc || s->state != TerminalSession::Connected) return;
    if (s->xfer.active) return;     // already transferring

    // Classic YAPP handshake: announce intent with SI, wait for RR
    // before any file bytes hit the air.  SI carries no payload per
    // spec — the sender's identity comes from the AX.25 source call.
    QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                              Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                              Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                              Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
                              Q_ARG(QByteArray, yappBuildSI()));

    s->xfer.active       = true;
    s->xfer.dir          = QStringLiteral("tx");
    s->xfer.name         = name;
    s->xfer.total        = data.size();
    s->xfer.done         = 0;
    s->xfer.abortPending = false;
    s->xfer.phase        = QStringLiteral("awaiting_rr");
    s->xfer.pendingData  = data;
    xferBroadcastStart(s);

    QByteArray info = QString("*** Requesting to send %1 (%2 bytes) — awaiting peer acceptance...")
        .arg(name).arg(data.size()).toUtf8();
    QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
    termAppendScrollback(s, e);
    termBroadcastData(s->sid, e);
    qInfo().noquote() << "Web: YAPP SI sent" << s->sid
                      << name << data.size() << "B — awaiting RR";

    // Safety net: if the peer never replies within 60 s, tear down.
    QString sid = s->sid;
    QTimer::singleShot(60000, this, [this, sid]() {
        TerminalSession *cur = termSessions.value(sid, nullptr);
        if (!cur || !cur->xfer.active) return;
        if (cur->xfer.phase != "awaiting_rr") return;
        QByteArray info = QStringLiteral("*** Transfer timed out — peer did not respond").toUtf8();
        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
        termAppendScrollback(cur, e);
        termBroadcastData(cur->sid, e);
        xferBroadcastEnd(cur, /*aborted=*/true);
        cur->xfer = XferState{};
    });
}

void webServer::yappSendRR(TerminalSession *s)
{
    if (!axProc) return;
    QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                              Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                              Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                              Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
                              Q_ARG(QByteArray, yappBuildRR()));
}

void webServer::yappSendAF(TerminalSession *s)
{
    if (!axProc) return;
    QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                              Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                              Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                              Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
                              Q_ARG(QByteArray, yappBuildAF()));
}

void webServer::yappSendRF(TerminalSession *s)
{
    if (!axProc) return;
    QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                              Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                              Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                              Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
                              Q_ARG(QByteArray, yappBuildRF()));
}

void webServer::yappSendAT(TerminalSession *s)
{
    if (!axProc) return;
    QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                              Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                              Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                              Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
                              Q_ARG(QByteArray, yappBuildAT()));
}

void webServer::yappSendAB(TerminalSession *s)
{
    // "AB" in the old type-letter framing; in real YAPP it's a Cancel
    // frame (CAN) with an optional reason.  Callers ignore the reason,
    // so send it empty.
    if (!axProc) return;
    QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                              Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                              Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                              Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
                              Q_ARG(QByteArray, yappBuildCN()));
}

void webServer::yappStartDataPhase(TerminalSession *s)
{
    s->xfer.phase = QStringLiteral("active");

    // Build the complete YAPP frame list up front: HD + DTs + EF.
    // Frames are then pumped out one at a time via onPacketTxReady so
    // at most one frame ever sits in ax25_link's I-frame queue.
    QByteArray payload = s->xfer.pendingData;
    s->xfer.pendingData.clear();

    s->xfer.pendingYappFrames.clear();
    s->xfer.pendingYappFrames.append(yappBuildHD(s->xfer.name, s->xfer.total));

    // DT chunk size: keep each DT inside one I-frame.  AX.25 paclen is
    // baud-scaled (64 on HF/300, 128 on 1200, 256 on 9600); subtract 2
    // for the STX + len YAPP header.  YAPP's len=0=256 special case
    // means the encoded DT frame is at most 258 bytes, so paclen=256
    // emits 256-byte data chunks correctly via yappBuildDT.
    int paclen = AX25LinkProcessor::currentPaclen();
    if (paclen < 8)   paclen = 8;
    if (paclen > 256) paclen = 256;
    const int kDataChunk = paclen - 2;
    for (int off = 0; off < payload.size(); off += kDataChunk) {
        s->xfer.pendingYappFrames.append(yappBuildDT(payload.mid(off, kDataChunk)));
    }
    s->xfer.pendingYappFrames.append(yappBuildEF());
    s->xfer.framesPlanned = s->xfer.pendingYappFrames.size();
    s->xfer.framesSent = 0;

    QByteArray info = QString("*** Peer accepted — sending %1 (%2 bytes, %3 frames)")
        .arg(s->xfer.name).arg(s->xfer.total).arg(s->xfer.framesPlanned).toUtf8();
    QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
    termAppendScrollback(s, e);
    termBroadcastData(s->sid, e);

    // Re-broadcast xferStart so the UI transitions from "awaiting" to "active".
    xferBroadcastStart(s);
    qInfo().noquote() << "Web: YAPP TX start (post-RR)" << s->sid
                      << s->xfer.name << s->xfer.total << "B"
                      << s->xfer.framesPlanned << "frames";

    // Queue the first frame; subsequent frames are pumped from
    // onPacketTxReady once the previous one's audio is ready.
    yappPumpNextFrame(s);
}

void webServer::yappPumpNextFrame(TerminalSession *s)
{
    if (!axProc || !s->xfer.active || s->xfer.dir != "tx") return;

    // Abort interrupts the pump.  AB jumps the queue: we clear any
    // remaining YAPP frames that haven't been handed to ax25_link yet,
    // then send AB as the very next frame.
    if (s->xfer.abortPending) {
        s->xfer.pendingYappFrames.clear();
        QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
            Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
            Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
            Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
            Q_ARG(QByteArray, yappBuildCN(QStringLiteral("user abort"))));
        QByteArray info = QStringLiteral("*** Transfer aborted").toUtf8();
        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
        termAppendScrollback(s, e);
        termBroadcastData(s->sid, e);
        xferBroadcastEnd(s, /*aborted=*/true);
        s->xfer = XferState{};
        return;
    }

    if (s->xfer.pendingYappFrames.isEmpty()) return;

    QByteArray frame = s->xfer.pendingYappFrames.takeFirst();
    QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
        Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
        Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
        Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
        Q_ARG(QByteArray, frame));
}

webServer::TerminalSession *webServer::yappFindActiveTxXfer()
{
    for (TerminalSession *s : termSessions) {
        if (s->xfer.active && s->xfer.dir == "tx"
            && s->xfer.phase == "active") return s;
    }
    return nullptr;
}

void webServer::yappAbortSend(TerminalSession *s)
{
    if (!s || !s->xfer.active) return;
    if (s->xfer.dir == "tx") {
        // Flagged: the timer will send AB and tear down next tick.
        s->xfer.abortPending = true;
    } else {
        // RX-side abort: send CN and clear our state.
        if (axProc) {
            QMetaObject::invokeMethod(axProc, "sendData", Qt::QueuedConnection,
                Q_ARG(int, TERM_FIXED_CLIENT), Q_ARG(int, s->chan),
                Q_ARG(QString, s->ownCall), Q_ARG(QString, s->peerCall),
                Q_ARG(QStringList, s->digis), Q_ARG(int, 0xF0),
                Q_ARG(QByteArray, yappBuildCN(QStringLiteral("user abort"))));
        }
        QByteArray info = QStringLiteral("*** Transfer aborted").toUtf8();
        QJsonObject e = termScrollbackEntry(QStringLiteral("info"), info);
        termAppendScrollback(s, e);
        termBroadcastData(s->sid, e);
        xferBroadcastEnd(s, /*aborted=*/true);
        s->xfer = XferState{};
        s->yapp.active = false;
        s->yapp.fileBuf.clear();
        s->yapp.filename.clear();
        s->yapp.filesize = 0;
    }
}

void webServer::onRxConverted(audioPacket audio)
{
    // Fan decoded PCM out to the packet processor. Independent of audio clients:
    // decoding can happen even when no browser is listening to audio.
    if (packetEnabled) {
        emit sendToPacketRx(audio);
    }

    if (audioClients.isEmpty()) return;

    // Binary format: [0x02][0x00][seq_u16LE][rateDiv_u16LE][PCM_Int16LE...]
    // rateDiv = sampleRate / 1000 (e.g. 48 for 48kHz)
    quint16 rateDiv = static_cast<quint16>(rigSampleRate / 1000);
    QByteArray msg;
    int headerSize = 6;
    msg.resize(headerSize + audio.data.size());
    msg[0] = 0x02;  // msgType: RX audio
    msg[1] = 0x00;  // reserved

    quint16 seq = audioSeq++;
    memcpy(msg.data() + 2, &seq, 2);
    memcpy(msg.data() + 4, &rateDiv, 2);
    memcpy(msg.data() + headerSize, audio.data.constData(), audio.data.size());

    sendBinaryToAudioClients(msg);
}


void webServer::setupUsbAudio(quint32 sampleRate, QString preferredInputName,
                              QString preferredOutputName)
{
    if (sampleRate > 0) {
        rigSampleRate = sampleRate;
    }

    if (audioConfigured) {
        return;
    }

#ifdef Q_OS_WIN
    // Ensure COM is initialized on this thread (required for Windows audio APIs).
    CoInitializeEx(NULL, COINIT_MULTITHREADED);
#endif

    // Prefer the resolved name (so we pin to the same physical device the
    // rigCommander side picked). Fall back to the legacy USB/CODEC heuristic
    // for single-CODEC setups where no name was supplied.
#if (QT_VERSION < QT_VERSION_CHECK(6,0,0))
    QAudioDeviceInfo usbDevice;
    bool found = false;
    qInfo() << "Web: Available audio input devices:";
    QList<QAudioDeviceInfo> inputDevices = QAudioDeviceInfo::availableDevices(QAudio::AudioInput);
    for (const QAudioDeviceInfo &dev : inputDevices) {
        qInfo() << "Web:  " << dev.deviceName();
    }
    if (inputDevices.isEmpty()) {
        // A working backend always lists something (ALSA reports at least
        // "default"), so an empty list means no Qt audio backend plugin is
        // loaded.  On Debian/Ubuntu the ALSA and PulseAudio backends ship in
        // libqt5multimedia5-plugins, not in libqt5multimedia5 (#98).
        qWarning() << "Web: Qt Multimedia found no audio input devices at all:"
                   << "no audio backend plugin is loaded. On Debian/Ubuntu install"
                   << "libqt5multimedia5-plugins.";
    }
    if (!preferredInputName.isEmpty()) {
        for (const QAudioDeviceInfo &dev : inputDevices) {
            if (dev.deviceName() == preferredInputName) {
                usbDevice = dev;
                found = true;
                qInfo() << "Web: Selected rig audio device (exact match):" << dev.deviceName();
                break;
            }
        }
        if (!found) {
            for (const QAudioDeviceInfo &dev : inputDevices) {
                if (dev.deviceName().contains(preferredInputName, Qt::CaseInsensitive)) {
                    usbDevice = dev;
                    found = true;
                    qInfo() << "Web: Selected rig audio device (substring match):" << dev.deviceName();
                    break;
                }
            }
        }
    }
    if (!found) {
        for (const QAudioDeviceInfo &dev : inputDevices) {
            if (dev.deviceName().contains("USB", Qt::CaseInsensitive) ||
                dev.deviceName().contains("CODEC", Qt::CaseInsensitive)) {
                usbDevice = dev;
                found = true;
                qInfo() << "Web: Selected rig audio device:" << dev.deviceName();
                break;
            }
        }
    }
    if (!found) {
        qWarning() << "Web: No rig audio device found for direct capture";
        audioErrorReason = inputDevices.isEmpty()
            ? "No audio backend loaded (on Debian/Ubuntu install libqt5multimedia5-plugins)."
            : "No compatible audio device found.";
        if (!wsClients.isEmpty()) {
            QJsonObject err;
            err["type"] = "audioError";
            err["reason"] = audioErrorReason;
            sendJsonToAll(err);
        }
        return;
    }

    QAudioFormat format;
    format.setSampleRate(sampleRate);
    format.setChannelCount(1);
    format.setSampleSize(16);
    format.setSampleType(QAudioFormat::SignedInt);
    format.setByteOrder(QAudioFormat::LittleEndian);
    format.setCodec("audio/pcm");

    rigCaptureDeviceName = usbDevice.deviceName();
    if (!usbDevice.isFormatSupported(format)) {
        // Try stereo (some USB codecs only support stereo)
        format.setChannelCount(2);
        if (!usbDevice.isFormatSupported(format)) {
            format = usbDevice.nearestFormat(format);
            qInfo() << "Web: Using nearest format:" << format.sampleRate()
                     << "ch=" << format.channelCount()
                     << "size=" << format.sampleSize();
        }
    }

    usbAudioInput = new QAudioInput(usbDevice, format, this);

#ifdef Q_OS_WIN
    // Monitor state changes (Windows audio diagnostics)
    connect(usbAudioInput, &QAudioInput::stateChanged, this, &webServer::onAudioStateChanged);
#endif

#else
    QAudioDevice usbDevice;
    bool found = false;
    QList<QAudioDevice> inputDevices = QMediaDevices::audioInputs();
    for (const QAudioDevice &dev : inputDevices) {
        qInfo() << "Web:  " << dev.description();
    }
    if (!preferredInputName.isEmpty()) {
        for (const QAudioDevice &dev : inputDevices) {
            if (dev.description() == preferredInputName) {
                usbDevice = dev;
                found = true;
                qInfo() << "Web: Selected rig audio device (exact match):" << dev.description();
                break;
            }
        }
        if (!found) {
            for (const QAudioDevice &dev : inputDevices) {
                if (dev.description().contains(preferredInputName, Qt::CaseInsensitive)) {
                    usbDevice = dev;
                    found = true;
                    qInfo() << "Web: Selected rig audio device (substring match):" << dev.description();
                    break;
                }
            }
        }
    }
    if (!found) {
        for (const QAudioDevice &dev : inputDevices) {
            if (dev.description().contains("USB", Qt::CaseInsensitive) ||
                dev.description().contains("CODEC", Qt::CaseInsensitive)) {
                usbDevice = dev;
                found = true;
                qInfo() << "Web: Selected rig audio device:" << dev.description();
                break;
            }
        }
    }
    if (!found) {
        qWarning() << "Web: No rig audio device found for direct capture";
        audioErrorReason = "No compatible audio device found.";
        if (!wsClients.isEmpty()) {
            QJsonObject err;
            err["type"] = "audioError";
            err["reason"] = audioErrorReason;
            sendJsonToAll(err);
        }
        return;
    }

    QAudioFormat format;
    format.setSampleRate(sampleRate);
    format.setChannelCount(1);
    format.setSampleFormat(QAudioFormat::Int16);

    rigCaptureDeviceName = usbDevice.description();
    usbAudioInput = new QAudioSource(usbDevice, format, this);
#ifdef Q_OS_WIN
    connect(usbAudioInput, &QAudioSource::stateChanged, this, &webServer::onAudioStateChanged);
#endif
#endif

    rigSampleRate = format.sampleRate();

    usbAudioDevice = usbAudioInput->start();
    if (!usbAudioDevice) {
        qWarning() << "Web: Failed to start USB audio capture";
        delete usbAudioInput;
        usbAudioInput = nullptr;
        audioErrorReason = "Found audio device but failed to open it. It may be in use by another application.";
        if (!wsClients.isEmpty()) {
            QJsonObject err;
            err["type"] = "audioError";
            err["reason"] = audioErrorReason;
            sendJsonToAll(err);
        }
        return;
    }

    connect(usbAudioDevice, &QIODevice::readyRead, this, &webServer::readUsbAudio);

    // readyRead is not reliably emitted for QAudioInput in pull mode on
    // Windows and ALSA backends.  Use a poll timer as a fallback.
    usbAudioPollTimer = new QTimer(this);
    connect(usbAudioPollTimer, &QTimer::timeout, this, &webServer::readUsbAudio);
    usbAudioPollTimer->start(20);  // 20ms = 960 samples at 48kHz

    audioConfigured = true;

    createDvModem();

    // Dire Wolf packet processor (mirrors the LAN path in setupAudio()).
    if (!dwProc) {
        dwProc = new DireWolfProcessor();
        dwThread = new QThread(this);
        dwThread->setObjectName("webPacket()");
        dwProc->moveToThread(dwThread);

        connect(this, &webServer::setupPacket, dwProc, &DireWolfProcessor::init);
        connect(this, &webServer::sendToPacketRx, dwProc, &DireWolfProcessor::processRx);
        connect(dwProc, &DireWolfProcessor::rxFrameDecoded, this, &webServer::onPacketRxDecoded);
        connect(dwProc, &DireWolfProcessor::txFrameDecoded, this, &webServer::onPacketTxDecoded);
        connect(dwProc, &DireWolfProcessor::txReady, this, &webServer::onPacketTxReady);
        connect(dwProc, &DireWolfProcessor::txFailed, this, &webServer::onPacketTxFailed);
        connect(dwThread, &QThread::finished, dwProc, &QObject::deleteLater);

        dwThread->start();
        emit setupPacket(rigSampleRate);
    }

    if (!axProc) {
        axProc = new AX25LinkProcessor(this);
        connect(axProc, &AX25LinkProcessor::transmitFrameBytes,
                dwProc, &DireWolfProcessor::transmitFrameBytes,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::linkEstablished,
                this,   &webServer::onAxLinkEstablished,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::linkTerminated,
                this,   &webServer::onAxLinkTerminated,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::rxData,
                this,   &webServer::onAxRxData,
                Qt::QueuedConnection);
        connect(axProc, &AX25LinkProcessor::dataAcked,
                this,   &webServer::onAxDataAcked,
                Qt::QueuedConnection);
        axProc->start();

        // APRS layer.  Mirrors the LAN-audio path in setupAudio(): without
        // this the USB capture path decodes UI frames into the Monitor view
        // but the Heard Stations list never populates because nothing is
        // listening on rxFrameDecoded for parsing.
        aprsProc = new AprsProcessor(this);
        connect(dwProc, &DireWolfProcessor::rxFrameDecoded,
                aprsProc, &AprsProcessor::onRxFrame,
                Qt::QueuedConnection);
        connect(aprsProc, &AprsProcessor::stationUpdated,
                this, &webServer::onAprsStationUpdated);
        connect(aprsProc, &AprsProcessor::stationsCleared,
                this, &webServer::onAprsStationsCleared);
        connect(aprsProc, &AprsProcessor::txBeaconRequested,
                this, &webServer::onAprsBeaconRequested);

        // Load persisted enable/mode state, then apply it to the processors
        // and broadcast a packetStatus so the UI picks up the restored value.
        packetLoadSettings();
        QMetaObject::invokeMethod(axProc, "setLinkParamsForBaud", Qt::QueuedConnection,
                                  Q_ARG(int, packetMode));
        QMetaObject::invokeMethod(dwProc, "setMode", Qt::QueuedConnection,
                                  Q_ARG(int, packetMode));
        if (packetEnabled) {
            QMetaObject::invokeMethod(dwProc, "setEnabled", Qt::QueuedConnection,
                                      Q_ARG(bool, true));
        }
    }

    qInfo() << "Web: USB audio capture configured, sampleRate=" << rigSampleRate
            << "channels=" << format.channelCount();

    // Also configure USB audio output (playback) for TX audio.
    // Same matching strategy as the input above.
#if (QT_VERSION < QT_VERSION_CHECK(6,0,0))
    QAudioDeviceInfo usbOutDevice;
    bool outFound = false;
    QList<QAudioDeviceInfo> outputDevices = QAudioDeviceInfo::availableDevices(QAudio::AudioOutput);
    if (!preferredOutputName.isEmpty()) {
        for (const QAudioDeviceInfo &dev : outputDevices) {
            if (dev.deviceName() == preferredOutputName) {
                usbOutDevice = dev;
                outFound = true;
                qInfo() << "Web: Found rig audio output device (exact match):" << dev.deviceName();
                break;
            }
        }
        if (!outFound) {
            for (const QAudioDeviceInfo &dev : outputDevices) {
                if (dev.deviceName().contains(preferredOutputName, Qt::CaseInsensitive)) {
                    usbOutDevice = dev;
                    outFound = true;
                    qInfo() << "Web: Found rig audio output device (substring match):" << dev.deviceName();
                    break;
                }
            }
        }
    }
    if (!outFound) {
        for (const QAudioDeviceInfo &dev : outputDevices) {
            if (dev.deviceName().contains("USB", Qt::CaseInsensitive) ||
                dev.deviceName().contains("CODEC", Qt::CaseInsensitive)) {
                usbOutDevice = dev;
                outFound = true;
                qInfo() << "Web: Found rig audio output device:" << dev.deviceName();
                break;
            }
        }
    }
    if (outFound) {
        QAudioFormat outFormat;
        outFormat.setSampleRate(sampleRate);
        outFormat.setChannelCount(1);
        outFormat.setSampleSize(16);
        outFormat.setSampleType(QAudioFormat::SignedInt);
        outFormat.setByteOrder(QAudioFormat::LittleEndian);
        outFormat.setCodec("audio/pcm");

        usbOutputChannels = 1;
        if (!usbOutDevice.isFormatSupported(outFormat)) {
            outFormat.setChannelCount(2);
            usbOutputChannels = 2;
            if (!usbOutDevice.isFormatSupported(outFormat)) {
                outFormat = usbOutDevice.nearestFormat(outFormat);
                usbOutputChannels = outFormat.channelCount();
                qInfo() << "Web: TX using nearest format:" << outFormat.sampleRate()
                         << "ch=" << outFormat.channelCount()
                         << "size=" << outFormat.sampleSize();
            }
        }

        usbAudioOutput = new QAudioOutput(usbOutDevice, outFormat, this);
#ifdef Q_OS_MACOS
        usbAudioOutput->setBufferSize(outFormat.bytesForDuration(MODEM_USB_MAC_BUFFER_MS * 1000));
#endif
        connect(usbAudioOutput, &QAudioOutput::stateChanged,
                this, &webServer::onUsbAudioOutputStateChanged);
        // Device starts stopped; it is started fresh on each enableMic=true via pre-buffer.
        txAudioConfigured = true;
        qInfo() << "Web: USB audio output configured for TX, channels=" << usbOutputChannels;
    }
#else
    QAudioDevice usbOutDevice;
    bool outFound = false;
    QList<QAudioDevice> outputDevices = QMediaDevices::audioOutputs();
    if (!preferredOutputName.isEmpty()) {
        for (const QAudioDevice &dev : outputDevices) {
            if (dev.description() == preferredOutputName) {
                usbOutDevice = dev;
                outFound = true;
                qInfo() << "Web: Found rig audio output device (exact match):" << dev.description();
                break;
            }
        }
        if (!outFound) {
            for (const QAudioDevice &dev : outputDevices) {
                if (dev.description().contains(preferredOutputName, Qt::CaseInsensitive)) {
                    usbOutDevice = dev;
                    outFound = true;
                    qInfo() << "Web: Found rig audio output device (substring match):" << dev.description();
                    break;
                }
            }
        }
    }
    if (!outFound) {
        for (const QAudioDevice &dev : outputDevices) {
            if (dev.description().contains("USB", Qt::CaseInsensitive) ||
                dev.description().contains("CODEC", Qt::CaseInsensitive)) {
                usbOutDevice = dev;
                outFound = true;
                qInfo() << "Web: Found rig audio output device:" << dev.description();
                break;
            }
        }
    }
    if (outFound) {
        QAudioFormat outFormat;
        outFormat.setSampleRate(sampleRate);
        outFormat.setChannelCount(1);
        outFormat.setSampleFormat(QAudioFormat::Int16);

        usbOutputChannels = 1;
        // Qt6 QAudioSink handles format negotiation internally

        usbAudioOutput = new QAudioSink(usbOutDevice, outFormat, this);
        connect(usbAudioOutput, &QAudioSink::stateChanged,
                this, &webServer::onUsbAudioOutputStateChanged);
#ifdef Q_OS_MACOS
        usbAudioOutput->setBufferSize(outFormat.bytesForDuration(MODEM_USB_MAC_BUFFER_MS * 1000));
#endif
        usbAudioOutputDevice = usbAudioOutput->start();
        if (usbAudioOutputDevice) {
            txAudioConfigured = true;
            qInfo() << "Web: USB audio output configured for TX";
        } else {
            qWarning() << "Web: Failed to start USB audio output";
            delete usbAudioOutput;
            usbAudioOutput = nullptr;
        }
    }
#endif

    // Notify connected clients
    if (!wsClients.isEmpty()) {
        QJsonObject notify;
        notify["type"] = "audioAvailable";
        notify["available"] = true;
        notify["sampleRate"] = (int)rigSampleRate;
        notify["txAudioAvailable"] = txAudioConfigured;
        notify["rigAudioInputName"] = rigCaptureDeviceName;
        sendJsonToAll(notify);
    }
}

void webServer::onAudioStateChanged(QAudio::State state)
{
#ifdef Q_OS_WIN
    if (state == QAudio::StoppedState && usbAudioInput && usbAudioInput->error() != QAudio::NoError) {
        qWarning() << "Web: Audio stopped with error, attempting restart...";
        QTimer::singleShot(1000, this, [this]() {
            if (usbAudioInput && usbAudioInput->state() == QAudio::StoppedState) {
                usbAudioDevice = usbAudioInput->start();
                if (usbAudioDevice) {
                    connect(usbAudioDevice, &QIODevice::readyRead, this, &webServer::readUsbAudio);
                    qInfo() << "Web: Audio restart successful";
                } else {
                    qWarning() << "Web: Audio restart failed";
                }
            }
        });
    }
#else
    Q_UNUSED(state)
#endif
}

void webServer::readUsbAudio()
{
    if (!usbAudioDevice) return;
    // How long since the device last gave us a block, for the check below;
    // more than 10 s is a device that was stopped, not a late read.
    const qint64 usbRxNow = QDateTime::currentMSecsSinceEpoch();
    const qint64 usbRxGap = (usbRxLastRead && usbRxNow - usbRxLastRead < 10000) ? usbRxNow - usbRxLastRead : 0;
    usbRxLastRead = usbRxNow;
    // Forward whenever *any* consumer cares: browser audio clients, an
    // active packet modem, or anything we need to drain so the input
    // buffer doesn't pile up.
    bool haveConsumer = !audioClients.isEmpty();
    haveConsumer = haveConsumer || packetEnabled;
    if (!haveConsumer) {
        // Still drain so the input buffer stays healthy.
        usbAudioDevice->readAll();
        return;
    }

    QByteArray data = usbAudioDevice->readAll();
    if (data.isEmpty()) return;

    // Received audio that was lost on its way in.  The device keeps one
    // buffer's worth; a read that comes later than that, or an error from
    // the device, means samples are gone, and a digital voice receiver
    // does not take a slip (NORA V2: 10 ms dropped garbles the rest of the
    // over).  Said in the log, since nothing else would.
    if (usbAudioInput) {
        const qint64 now = usbRxNow, gap = usbRxGap;
        const int msBytes = qMax(1, usbAudioInput->format().bytesForDuration(1000));
        const int heldMs = usbAudioInput->bufferSize() / msBytes;
        const bool late = heldMs >= 20 && gap > heldMs + 20;
        const bool failed = usbAudioInput->error() != QAudio::NoError;
        if (late || failed) {
            usbRxLost++;
            if (now - usbRxLostLogged > 5000) {
                usbRxLostLogged = now;
                qWarning().noquote() << QStringLiteral("Web: USB RX audio lost - %1 (the device holds %2 ms), %3 time(s) so far")
                                            .arg(late ? QStringLiteral("no read for %1 ms").arg(gap)
                                                      : QStringLiteral("the device reports error %1").arg((int)usbAudioInput->error()))
                                            .arg(heldMs).arg(usbRxLost);
            }
        }
    }

    // If stereo, mix down to mono (average L+R)
    int channels = usbAudioInput ? usbAudioInput->format().channelCount() : 1;
    if (channels == 2) {
        int numSamples = data.size() / (2 * channels); // 16-bit stereo
        QByteArray mono;
        mono.resize(numSamples * 2);
        const qint16 *src = reinterpret_cast<const qint16 *>(data.constData());
        qint16 *dst = reinterpret_cast<qint16 *>(mono.data());
        for (int i = 0; i < numSamples; i++) {
            dst[i] = static_cast<qint16>((static_cast<qint32>(src[i*2]) + src[i*2+1]) / 2);
        }
        data = mono;
    }

    // Digital voice RX path: decode the modem signal before sending to browser.
    // This also works during TX when the radio's MONITOR is on,
    // providing a loopback test of the full TX/RX chain.
    // When freedvMonitor is set, bypass decoding to hear raw SSB.
    if (freedvEnabled && !freedvMonitor) {
        audioPacket pkt;
        pkt.data = data;
        pkt.time = QTime::currentTime();
        pkt.seq = audioSeq++;
        pkt.sent = 0;
        pkt.volume = 1.0;
        emit sendToDvRx(pkt);
        return;
    }

    // Fan out to the Dire Wolf demod.  The LAN path feeds packet via the
    // audioConverter (onRxConverted); USB is already PCM Int16 at
    // rigSampleRate, so send it straight in.
    if (packetEnabled) {
        audioPacket pkt;
        pkt.data = data;
        pkt.time = QTime::currentTime();
        pkt.seq = audioSeq;
        pkt.sent = 0;
        pkt.volume = 1.0;
        emit sendToPacketRx(pkt);
    }

    if (audioClients.isEmpty()) return;

    // Build binary message: [0x02][0x00][seq_u16LE][rateDiv_u16LE][PCM_Int16LE...]
    quint16 rateDiv = static_cast<quint16>(rigSampleRate / 1000);
    QByteArray msg;
    int headerSize = 6;
    msg.resize(headerSize + data.size());
    msg[0] = 0x02;
    msg[1] = 0x00;

    quint16 seq = audioSeq++;
    memcpy(msg.data() + 2, &seq, 2);
    memcpy(msg.data() + 4, &rateDiv, 2);
    memcpy(msg.data() + headerSize, data.constData(), data.size());

    sendBinaryToAudioClients(msg);
}

// ===========================================================================
// Shared Station (--shared): accounts, sessions and the routes that mint them
// ===========================================================================
// AccessControl (include/access.h) owns the accounts; this layer maps HTTP
// onto it.  A browser logs in at POST /api/v1/auth/login and gets a
// session cookie (HttpOnly, SameSite=Strict, Secure on TLS) that rides on
// every later request, the WebSocket upgrade included; a script uses an
// API token as "Authorization: Bearer".  With --shared, every /api/v1/
// route but these needs one or the other, and a WebSocket without a live
// session is closed with 4401 after one authRequired message.

static QJsonObject jsonBody(const QByteArray &body);

QString webServer::sharedSetupCode() const
{
    QMutexLocker lock(&sharedMutex_);
    return sharedSetupCode_;
}

void webServer::updateSharedStats()
{
    if (!access_) return;
    sharedUsers_ = access_->userCount();
    QMutexLocker lock(&sharedMutex_);
    sharedSetupCode_ = access_->setupCode();
}

void webServer::configureTls(const QString &certFile, const QString &keyFile)
{
    auto settings = openSettings();
    tlsCertFile_ = certFile.isEmpty() ? settings->value("Web/CertFile").toString() : certFile;
    tlsKeyFile_ = keyFile.isEmpty() ? settings->value("Web/KeyFile").toString() : keyFile;
    if (tlsCertFile_.isEmpty() != tlsKeyFile_.isEmpty())
        fatalConfig("Web: --cert and --key (Web/CertFile, Web/KeyFile) go together");
}

void webServer::configureShared(bool enableOverride, const QString &dirOverride,
                                bool resetAdmin, const QString &trustProxyOverride)
{
    auto settings = openSettings();

    // Trusted proxies count with or without --shared: the client address in
    // the log is then the one in X-Forwarded-For, and X-Forwarded-Proto
    // https makes a plain-HTTP hop count as secure (cookie flags, --shared).
    const QString proxies = trustProxyOverride.isEmpty()
            ? settings->value("Shared/TrustProxy").toString() : trustProxyOverride;
    trustedProxies_.clear();
    const QStringList items = proxies.split(',', Qt::SkipEmptyParts);
    for (const QString &item : items) {
        const QPair<QHostAddress, int> subnet = QHostAddress::parseSubnet(item.trimmed());
        if (subnet.first.isNull() || subnet.second < 0) {
            fatalConfig("Shared: --trust-proxy: not an address or CIDR block: " + item.trimmed());
            return;
        }
        trustedProxies_.append(subnet);
    }

    const bool enabled = enableOverride || settings->value("Shared/Enabled", false).toBool();
    if (!enabled) {
        if (resetAdmin) qWarning() << "Shared: --shared-reset-admin does nothing without --shared";
        return;
    }

    QString dir = dirOverride.isEmpty() ? settings->value("Shared/Dir").toString() : dirOverride;
    if (dir.isEmpty())
        dir = QDir(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation)).filePath("shared");
    access_.reset(new AccessControl(dir));
    const int iterations = settings->value("Shared/PasswordIterations", 0).toInt();
    if (iterations >= 10000) access_->setIterations(iterations);
    else if (iterations != 0) qWarning() << "Shared: PasswordIterations" << iterations << "ignored (10000 at least)";
    QString err;
    if (!access_->load(&err)) {
        access_.reset();
        fatalConfig("Shared: " + err);
        return;
    }
    access_->ensureDecoy();   // here, not on the first login for a name that does not exist
    if (resetAdmin) access_->enableRecovery();
    reservations_.reset(new Reservations(dir));
    if (!reservations_->load(&err)) {
        // Kept aside: the next slot added would write a new file over it.
        const QString file = QDir(dir).filePath("reservations.json");
        const QString aside = file + ".unreadable-" + QDateTime::currentDateTimeUtc().toString("yyyyMMdd-HHmmss");
        const bool moved = QFile::rename(file, aside);
        qWarning().noquote() << "Shared: reservations not loaded:" << err
                             << (moved ? "- the file is kept as " + aside + ", the schedule starts empty" : QString());
        reservations_.reset(new Reservations(dir));
    }
    sharedMode_ = true;
    updateSharedStats();

    // The policy the admin sets from the page, remembered across restarts.
    // A visitor is never more than control without logging in.
    sharedAnonymous_ = Access::roleFromName(settings->value("Shared/Anonymous", "none").toString());
    if (sharedAnonymous_ > Access::Role::Control) sharedAnonymous_ = Access::Role::Control;
    txInhibit_ = settings->value("Shared/TxInhibit", false).toBool();
    txInhibitBands_ = settings->value("Shared/TxInhibitBands").toStringList();
    txTimeoutSecs_ = qBound(0, settings->value("Shared/TxTimeoutSecs", 600).toInt(), 3600);
    maxClients_ = qBound(1, settings->value("Shared/MaxClients", 20).toInt(), 500);
    seatEnabled_ = settings->value("Shared/Seat", true).toBool();
    seatIdleSecs_ = qBound(0, settings->value("Shared/SeatIdleSecs", 600).toInt(), 86400);
    seatRequestSecs_ = qBound(0, settings->value("Shared/SeatRequestSecs", 60).toInt(), 3600);
    seatMaxSecs_ = qBound(0, settings->value("Shared/SeatMaxSecs", 0).toInt(), 86400);
    seatPreemptHigher_ = settings->value("Shared/SeatPreemptHigher", false).toBool();
    listenIn_ = settings->value("Shared/ListenIn", true).toBool();
    allowPrivate_ = settings->value("Shared/AllowPrivate", false).toBool();
    qInfo().noquote() << "Shared: visitors without a login:"
                      << (sharedAnonymous_ == Access::Role::None ? "refused" : Access::roleName(sharedAnonymous_))
                      << "| TX inhibit" << (txInhibit_ ? "ON" : "off")
                      << (txInhibitBands_.isEmpty() ? QString() : "(never on " + txInhibitBands_.join(' ') + ")")
                      << "| TX time-out" << txTimeoutSecs_ << "s | at most" << maxClients_ << "connections";

    qInfo().noquote() << "Shared: access control on," << access_->userCount() << "accounts in" << dir
                      << (AccessControl::nativePbkdf2Available() ? "(PBKDF2 via libcrypto," : "(PBKDF2 via Qt,")
                      << access_->iterations() << "rounds)";
    if (!trustedProxies_.isEmpty())
        qInfo().noquote() << "Shared: trusting X-Forwarded-For / X-Forwarded-Proto from" << proxies;
    const QString code = access_->setupCode();
    if (access_->recoveryMode())
        qWarning().noquote() << "Shared: ADMIN RECOVERY - open the web page and enter setup code" << code
                             << "with the account to reset (or a new admin name)";
    else if (!code.isEmpty())
        qWarning().noquote() << "Shared: no admin account yet - open the web page and enter setup code" << code;
}

bool webServer::trustedProxy(const QHostAddress &peer) const
{
    return AccessControl::inSubnets(peer, trustedProxies_);
}

// wfweb, open or shared, is meant for a local network or a VPN.  A client
// from a public address means a port forward, a public host or a VPN that
// routes the internet in: say so on the console page and in the log, once
// per address (the first few: a scanner brings hundreds).  Never refused --
// a wrong guess must not lock anyone out of their station.  A client handed
// on by a --trust-proxy proxy is the identity-aware proxy's to vet.
void webServer::notePublicPeer(const QHostAddress &peer)
{
    if (!AccessControl::publicAddress(peer) || trustedProxy(peer) || onOwnIpv6Prefix(peer)) return;
    static const int kLoggedAddresses = 10;
    const QString ip = peerIp(peer);
    int seen;
    bool fresh;
    {
        QMutexLocker lock(&exposureMutex_);
        exposure_.client = ip + " at " + QDateTime::currentDateTime().toString("hh:mm");
        fresh = !publicPeers_.contains(ip) && publicPeers_.size() < 4096;
        if (fresh) publicPeers_.insert(ip);
        exposure_.clients = publicPeers_.size();
        seen = exposure_.clients;
    }
    if (!fresh || seen > kLoggedAddresses) return;
    qWarning().noquote() << "Network: a connection from the public address" << ip
                         << "- this server is reachable from the internet. wfweb is meant for a local"
                            " network or a VPN, never the open internet (SHARED_STATION.md, Deployment)";
    if (seen == kLoggedAddresses)
        qWarning() << "Network: further public addresses are counted on the status page, not logged";
}

// A LAN client that reaches us by our global IPv6 address (the router's DNS
// or mDNS hands it out) comes from a global address of its own, on our
// prefix: the same network, not the internet.  So is this host itself.
bool webServer::onOwnIpv6Prefix(const QHostAddress &peer)
{
    bool v4 = false;
    peer.toIPv4Address(&v4);
    if (v4 || peer.protocol() != QAbstractSocket::IPv6Protocol) return false;
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    if (now - ownIpv6PrefixesMs_ > 60000) {   // prefixes move (ISP renumbering), slowly
        ownIpv6PrefixesMs_ = now;
        ownIpv6Prefixes_.clear();
        for (const QNetworkInterface &iface : QNetworkInterface::allInterfaces())
            for (const QNetworkAddressEntry &entry : iface.addressEntries())
                if (entry.ip().protocol() == QAbstractSocket::IPv6Protocol && entry.prefixLength() > 0)
                    ownIpv6Prefixes_.append({entry.ip(), qBound(48, entry.prefixLength(), 64)});
    }
    return AccessControl::inSubnets(peer, ownIpv6Prefixes_);
}

// A public IPv4 address on an interface (a VPS, a host in the DMZ): the
// server is likely reachable from anywhere unless a firewall says otherwise.
// IPv6 is left out: nearly every home host has a global IPv6 address, kept
// out of reach by the router's firewall.
void webServer::checkPublicInterfaces(quint16 port)
{
    for (const QNetworkInterface &iface : QNetworkInterface::allInterfaces()) {
        const QNetworkInterface::InterfaceFlags flags = iface.flags();
        if (!(flags & QNetworkInterface::IsUp) || (flags & QNetworkInterface::IsLoopBack)) continue;
        for (const QNetworkAddressEntry &entry : iface.addressEntries()) {
            const QHostAddress ip = entry.ip();
            if (ip.protocol() != QAbstractSocket::IPv4Protocol || !AccessControl::publicAddress(ip)) continue;
            {
                QMutexLocker lock(&exposureMutex_);
                exposure_.iface = ip.toString();
            }
            qWarning().noquote() << QString("Network: this host has the public address %1 on %2 - unless a "
                                            "firewall lets only your LAN or VPN reach port %3, the internet can. "
                                            "wfweb is meant for a local network or a VPN (SHARED_STATION.md, "
                                            "Deployment)").arg(ip.toString(), iface.name()).arg(port);
            return;
        }
    }
}

webServer::Exposure webServer::exposure() const
{
    QMutexLocker lock(&exposureMutex_);
    return exposure_;
}

webServer::RequestContext webServer::requestContext(QTcpSocket *socket, const QByteArray &headerSection)
{
    RequestContext ctx;
    const QHostAddress peer = clientAddress(socket->peerAddress(), socket->peerPort(), socket->localPort());
    ctx.ip = peerIp(peer);
    ctx.secure = connectionIsSecure(socket);
    ctx.restPort = socket->property("isRestPort").toBool();
    ctx.userAgent = QString::fromLatin1(headerValue(headerSection, "User-Agent")).left(200);
    if (trustedProxy(peer)) {
        // The rightmost address that is not a proxy of ours: the first entry
        // is whatever the client put there (Cloudflare and nginx append).
        ctx.ip = peerIp(AccessControl::forwardedClient(peer,
                                                       headerValues(headerSection, "X-Forwarded-For"), trustedProxies_));
        // What the proxy says the browser's side of it was, either way: a
        // proxy that also serves port 80 and speaks TLS to us made a login
        // over plain HTTP look secure.
        const QByteArray proto = headerValue(headerSection, "X-Forwarded-Proto").toLower();
        if (!proto.isEmpty()) ctx.secure = proto == "https";
    }
    if (sharedMode_ && access_) {
        ctx.who = access_->resolveSession(AccessControl::cookieValue(headerValue(headerSection, "Cookie"), "wfweb_session"));
        if (!ctx.who.authenticated)
            ctx.who = access_->resolveToken(AccessControl::bearerToken(headerValue(headerSection, "Authorization")));
    }
    return ctx;
}

QJsonObject webServer::userJson(const AccessPrincipal &who)
{
    return QJsonObject{{"id", who.userId}, {"name", who.name}, {"callsign", who.callsign},
                       {"onAir", who.onAirOwn ? QStringLiteral("own") : QStringLiteral("station")},
                       {"role", Access::roleName(who.role)}};
}

// What the page is told about itself: who, what it may do (so it refuses
// locally what the server would refuse anyway), and the policy in force.
QJsonObject webServer::accessJson(const AccessPrincipal &who) const
{
    QJsonObject o{{"type", "access"}, {"shared", sharedMode_.load()}};
    if (!sharedMode_) return o;
    o["user"] = who.authenticated ? QJsonValue(userJson(who)) : QJsonValue(QJsonValue::Null);
    o["anonymous"] = !who.authenticated;
    o["role"] = Access::roleName(who.role);
    // A visitor's LOG IN opens the setup form while there is no admin yet,
    // or while --shared-reset-admin is on: the page must know which.
    if (!who.authenticated && access_) {
        if (access_->setupRequired()) o["setupRequired"] = true;
        if (access_->recoveryMode()) o["recovery"] = true;
    }
    o["can"] = QJsonObject{{"control", Access::roleAllows(who.role, Access::Cap::Control)},
                           {"tx", Access::roleAllows(who.role, Access::Cap::Tx)},
                           {"admin", Access::roleAllows(who.role, Access::Cap::Admin)}};
    // command -> the role it needs, so the page can say why in its toast.
    QJsonObject denied;
    const QStringList list = Access::commandsDeniedTo(who.role);
    for (const QString &cmd : list)
        denied[cmd] = Access::roleName(Access::capRole(Access::commandCapability(cmd)));
    o["denied"] = denied;
    // What needs the seat, so the page refuses that locally too.
    QJsonObject needsSeat;
    const QStringList seatList = Access::commandsNeedingSeat();
    for (const QString &cmd : seatList) needsSeat[cmd] = true;
    o["needsSeat"] = needsSeat;
    o["policy"] = policyJson();
    return o;
}

QJsonObject webServer::policyJson() const
{
    return QJsonObject{
        {"anonymous", sharedAnonymous_ == Access::Role::None ? QStringLiteral("none") : Access::roleName(sharedAnonymous_)},
        {"txInhibit", txInhibit_},
        {"txInhibitBands", QJsonArray::fromStringList(txInhibitBands_)},
        {"txTimeoutSecs", txTimeoutSecs_},
        {"maxClients", maxClients_},
        {"seat", seatEnabled_},
        {"seatIdleSecs", seatIdleSecs_},
        {"seatRequestSecs", seatRequestSecs_},
        {"seatMaxSecs", seatMaxSecs_},
        {"seatPreemptHigher", seatPreemptHigher_},
        {"listenIn", listenIn_},
        {"allowPrivate", allowPrivate_},
    };
}

void webServer::broadcastPolicy()
{
    sendJsonToAll(QJsonObject{{"type", "sharedPolicy"}, {"policy", policyJson()}});
}

// A policy change from the page or REST: validated field by field, written
// to the settings file, applied to whoever it touches at once.
void webServer::applyPolicy(const QJsonObject &in, const QString &by)
{
    QStringList changes;
    if (in.contains("anonymous")) {
        const QString name = in.value("anonymous").toString().trimmed().toLower();
        Access::Role r = name == "none" ? Access::Role::None : Access::roleFromName(name);
        if (r > Access::Role::Control) r = Access::Role::Control;
        if (r != sharedAnonymous_) {
            sharedAnonymous_ = r;
            changes << "anonymous=" + (r == Access::Role::None ? QStringLiteral("none") : Access::roleName(r));
            reroleAnonymousClients();
        }
    }
    if (in.contains("txInhibit")) {
        const bool v = in.value("txInhibit").toBool();
        if (v != txInhibit_) {
            txInhibit_ = v;
            changes << (v ? "tx-inhibit=on" : "tx-inhibit=off");
            if (v && pttSinceMs) forceUnkey(QStringLiteral("transmitting inhibited by the admin"));
            if (v) stopCwKeyer();
        }
    }
    if (in.contains("txInhibitBands")) {
        // Band names as the rig file has them ("20m"); "Gen" is every
        // frequency, which is what TX inhibit itself is for.
        QStringList v;
        const QJsonArray arr = in.value("txInhibitBands").toArray();
        for (const QJsonValue &b : arr) {
            const QString name = b.toString().trimmed().left(16);
            if (name.isEmpty() || name.contains(' ') || name.startsWith("gen", Qt::CaseInsensitive)) continue;
            if (!v.contains(name, Qt::CaseInsensitive) && v.size() < 64) v << name;
        }
        // Not QStringList's operator!=: Qt 5.15.2's QList compares through
        // stdext::make_checked_array_iterator, which MSVC 14.51 no longer has.
        if (v.join(',') != txInhibitBands_.join(',')) {
            txInhibitBands_ = v;
            changes << "tx-inhibit-bands=" + (v.isEmpty() ? QStringLiteral("none") : v.join(','));
            const QString band = inhibitedBand();
            if (!band.isEmpty() && pttSinceMs) forceUnkey(txBlockedReason());
            if (!band.isEmpty()) stopCwKeyer();
        }
    }
    if (in.contains("txTimeoutSecs")) {
        const int v = qBound(0, in.value("txTimeoutSecs").toInt(), 3600);
        if (v != txTimeoutSecs_) {
            txTimeoutSecs_ = v;
            changes << QString("tx-timeout=%1").arg(v);
            if (txTimeoutTimer && pttSinceMs) {
                if (v > 0) txTimeoutTimer->start(v * 1000);
                else txTimeoutTimer->stop();
            }
        }
    }
    if (in.contains("maxClients")) {
        const int v = qBound(1, in.value("maxClients").toInt(), 500);
        if (v != maxClients_) {
            maxClients_ = v;
            changes << QString("max-clients=%1").arg(v);
        }
    }
    bool seatChanged = false;
    if (in.contains("seat")) {
        const bool v = in.value("seat").toBool();
        if (v != seatEnabled_) {
            if (!v) {
                // Off first: freeing the seat must not offer it to the line.
                seatEnabled_ = false;
                seatFree(QStringLiteral("the seat is off"));
                // No line and no offer for a seat that is not there.
                seat_.queue.clear();
                seat_.offerTo = nullptr;
                seat_.offerUntilMs = 0;
                seat_.requester = nullptr;
                seat_.requestDeadlineMs = 0;
            } else if (pttSinceMs) {
                // Whoever is keyed has no seat: with it on they could not
                // even send their own key-up.
                forceUnkey(QStringLiteral("the seat was switched on"));
            }
            seatEnabled_ = v;
            changes << (v ? "seat=on" : "seat=off");
            seatChanged = true;
        }
    }
    auto intKnob = [&](const char *key, int &var, int lo, int hi, const char *label) {
        if (!in.contains(key)) return;
        const int v = qBound(lo, in.value(key).toInt(), hi);
        if (v == var) return;
        var = v;
        changes << QString("%1=%2").arg(label).arg(v);
        seat_.warnedIdle = seat_.warnedMax = false;
        seatChanged = true;
    };
    intKnob("seatIdleSecs", seatIdleSecs_, 0, 86400, "seat-idle");
    intKnob("seatRequestSecs", seatRequestSecs_, 0, 3600, "seat-request");
    intKnob("seatMaxSecs", seatMaxSecs_, 0, 86400, "seat-max");
    if (in.contains("seatPreemptHigher")) {
        const bool v = in.value("seatPreemptHigher").toBool();
        if (v != seatPreemptHigher_) { seatPreemptHigher_ = v; changes << (v ? "seat-preempt=higher" : "seat-preempt=admin"); seatChanged = true; }
    }
    if (in.contains("listenIn")) {
        const bool v = in.value("listenIn").toBool();
        if (v != listenIn_) { listenIn_ = v; changes << (v ? "listen-in=on" : "listen-in=off"); seatChanged = true; }
    }
    if (in.contains("allowPrivate")) {
        const bool v = in.value("allowPrivate").toBool();
        if (v != allowPrivate_) {
            allowPrivate_ = v;
            if (!v) seat_.privateMode = false;
            changes << (v ? "private=allowed" : "private=off");
            seatChanged = true;
        }
    }
    if (changes.isEmpty()) return;
    auto settings = openSettings();
    settings->setValue("Shared/Anonymous", sharedAnonymous_ == Access::Role::None ? "none" : Access::roleName(sharedAnonymous_));
    settings->setValue("Shared/TxInhibit", txInhibit_);
    settings->setValue("Shared/TxInhibitBands", txInhibitBands_);
    settings->setValue("Shared/TxTimeoutSecs", txTimeoutSecs_);
    settings->setValue("Shared/MaxClients", maxClients_);
    settings->setValue("Shared/Seat", seatEnabled_);
    settings->setValue("Shared/SeatIdleSecs", seatIdleSecs_);
    settings->setValue("Shared/SeatRequestSecs", seatRequestSecs_);
    settings->setValue("Shared/SeatMaxSecs", seatMaxSecs_);
    settings->setValue("Shared/SeatPreemptHigher", seatPreemptHigher_);
    settings->setValue("Shared/ListenIn", listenIn_);
    settings->setValue("Shared/AllowPrivate", allowPrivate_);
    if (access_) access_->audit("policy", by, changes.join(' '));
    qInfo().noquote() << "Shared: policy changed by" << by << ":" << changes.join(' ');
    broadcastPolicy();
    if (seatChanged) broadcastSeat();
    if (seatChanged) applyOnAirCall();   // the seat off: everyone is on the station call
}

// Visitors follow the anonymous policy as it changes: a lower level is
// applied in place (the page learns its new denied list), none ends them.
void webServer::reroleAnonymousClients()
{
    const QList<QWebSocket *> clients = wsClients;
    for (QWebSocket *c : clients) {
        auto it = wsInfo.find(c);
        if (it == wsInfo.end() || it->who.authenticated) continue;
        if (sharedAnonymous_ == Access::Role::None) {
            cutClient(c, QStringLiteral("visitors are no longer admitted"));
            continue;
        }
        it->who.role = sharedAnonymous_;
        it->warnedTxAudio = false;
        sendJsonTo(c, accessJson(it->who));
        // A visitor who may no longer tune leaves the seat and the line: it
        // could not even give them up (seatRelease needs the level).
        if (!seatMayHold(c)) {
            if (c == seat_.holder) seatFree(QStringLiteral("visitors may no longer control the radio"));
            else seatLeaveQueue(c);
        }
    }
    seatOfferNext();
    broadcastSeat();
}

// A connection the server ends: a kick, a logout, an account disabled or
// removed, a password reset, a session that expired, visitors no longer
// admitted.  It is not a holder who dropped off and may come back: the seat
// frees now, with no grace (a kicked holder used to have it back by
// reloading within 30 s, and "kept for X" stood for an account that was
// gone, 2026-11-21).  close() waits behind whatever the peer has not read,
// so the socket loses its level at once and is cut for good two seconds on.
void webServer::cutClient(QWebSocket *c, const QString &reason)
{
    if (!c) return;
    if (c == seat_.holder) seatFree(reason);
    else if (seat_.queue.contains(c) || seat_.requester == c || seat_.offerTo == c) {
        const bool hadOffer = seat_.offerTo == c;
        seatLeaveQueue(c);
        if (hadOffer) seatOfferNext();
        broadcastSeat();
    }
    if (c == pttClient && pttSinceMs) forceUnkey(reason);
    auto it = wsInfo.find(c);
    if (it != wsInfo.end()) it->who.role = Access::Role::None;
    sendJsonTo(c, QJsonObject{{"type", "authRequired"}, {"reason", reason}});
    c->close(static_cast<QWebSocketProtocol::CloseCode>(4401), reason);
    QTimer::singleShot(2000, c, [c]() { c->abort(); });
}

QJsonArray webServer::connectionsJson() const
{
    QJsonArray arr;
    for (QWebSocket *c : wsClients) {
        const WsClient info = wsInfo.value(c);
        arr.append(QJsonObject{
            {"id", info.id}, {"name", info.who.authenticated ? info.who.name : QString()},
            {"anonymous", !info.who.authenticated}, {"role", Access::roleName(info.who.role)},
            {"callsign", info.who.callsign}, {"ip", info.ip},
            {"since", QDateTime::fromMSecsSinceEpoch(info.sinceMs, Qt::UTC).toString(Qt::ISODate)},
            {"keying", c == pttClient},
            {"seat", c == seat_.holder},
        });
    }
    return arr;
}

void webServer::handleSharedPolicyRequest(QTcpSocket *socket, const QString &method, const QByteArray &body,
                                          const RequestContext &ctx)
{
    if (ctx.who.role != Access::Role::Admin) {
        sendRestResponse(socket, 403, QJsonObject{{"error", "admin only"}});
        return;
    }
    if (method == "GET") {
        sendRestResponse(socket, 200, QJsonObject{{"policy", policyJson()}});
        return;
    }
    if (method == "PUT" || method == "POST" || method == "PATCH") {
        const QJsonObject in = jsonBody(body);
        if (in.contains("anonymous")) {
            const QString a = in.value("anonymous").toString().trimmed().toLower();
            if (a != "none" && a != "listen" && a != "control") {
                sendRestResponse(socket, 400, QJsonObject{{"error", "anonymous: none, listen or control"}});
                return;
            }
        }
        // A value of the wrong type is refused.  Read leniently it was
        // false or zero: {"txInhibit":"true"} from a script switched TX
        // inhibit OFF, {"txTimeoutSecs":"600"} set no time-out at all.
        for (const char *key : {"txInhibit", "seat", "seatPreemptHigher", "listenIn", "allowPrivate"}) {
            if (in.contains(key) && !in.value(key).isBool()) {
                sendRestResponse(socket, 400, QJsonObject{{"error", QString("%1: true or false").arg(key)}});
                return;
            }
        }
        for (const char *key : {"txTimeoutSecs", "maxClients", "seatIdleSecs", "seatRequestSecs", "seatMaxSecs"}) {
            if (!in.contains(key)) continue;
            const QJsonValue v = in.value(key);
            if (!v.isDouble() || v.toDouble() != double(v.toInt()) || v.toInt() < 0) {
                sendRestResponse(socket, 400, QJsonObject{{"error", QString("%1: a whole number").arg(key)}});
                return;
            }
        }
        if (in.contains("txInhibitBands") && !in.value("txInhibitBands").isArray()) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "txInhibitBands: a list of band names"}});
            return;
        }
        applyPolicy(in, AccessControl::who(ctx.who.name, ctx.ip));
        sendRestResponse(socket, 200, QJsonObject{{"policy", policyJson()}});
        return;
    }
    sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
}

// Who is connected right now, and a way to drop one of them.  A dropped
// browser sees the login sheet; the account is untouched (disable it to
// keep them out).
void webServer::handleSharedConnectionsRequest(QTcpSocket *socket, const QString &method, const QString &path,
                                               const RequestContext &ctx)
{
    if (ctx.who.role != Access::Role::Admin) {
        sendRestResponse(socket, 403, QJsonObject{{"error", "admin only"}});
        return;
    }
    const QString sub = path.mid(int(strlen("/api/v1/shared/connections")));
    if (sub.isEmpty() && method == "GET") {
        sendRestResponse(socket, 200, QJsonObject{{"connections", connectionsJson()}, {"max", maxClients_}});
        return;
    }
    if (sub.startsWith('/') && method == "DELETE") {
        const QString id = sub.mid(1);
        const QList<QWebSocket *> clients = wsClients;
        for (QWebSocket *c : clients) {
            const WsClient info = wsInfo.value(c);
            if (info.id != id) continue;
            if (info.who.authenticated && info.who.userId == ctx.who.userId && info.who.sessionHash == ctx.who.sessionHash) {
                sendRestResponse(socket, 409, QJsonObject{{"error", "that is your own connection"}});
                return;
            }
            cutClient(c, QStringLiteral("disconnected by an admin"));
            if (access_) access_->audit("kick", AccessControl::who(ctx.who.name, ctx.ip),
                                        AccessControl::who(info.who.authenticated ? info.who.name : QStringLiteral("anonymous"), info.ip));
            sendRestResponse(socket, 200, QJsonObject{{"ok", true}});
            return;
        }
        sendRestResponse(socket, 404, QJsonObject{{"error", "no such connection"}});
        return;
    }
    sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
}

Access::Role webServer::clientRole(QWebSocket *client) const
{
    if (!sharedMode_) return Access::Role::Admin;
    return wsInfo.value(client).who.role;
}

void webServer::deny(QWebSocket *client, const QString &cmd, Access::Cap cap, const QString &reason)
{
    if (!client) return;
    const QString need = Access::roleName(Access::capRole(cap));
    sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", cmd}, {"need", need},
                                   {"reason", reason.isEmpty() ? QString("needs %1 access").arg(need) : reason}});
}

// Where a key lands.  In split the rig transmits on the VFO that is not
// the operating one: Main / Sub on a dual-receiver rig, the unselected VFO
// on an A / B rig.  The band inhibit read the operating VFO alone, so with
// split on a closed band was one VFO B away, and the audit log named the
// receive frequency (2026-11-21).  0 = not known.
quint64 webServer::txFrequencyHz(bool *splitOut)
{
    if (splitOut) *splitOut = false;
    if (!rigCaps || !queue) return 0;
    const vfoCommandType t = queue->getVfoCommand(vfoA, 0, false);
    const cacheItem f = operatingFreqCache(t);
    const quint64 operating = f.value.isValid() ? f.value.value<freqt>().Hz : 0;
    if (!rigCaps->commands.contains(funcSplitStatus)) return operating;
    const cacheItem split = queue->getCache(funcSplitStatus, 0);
    if (!split.value.isValid() || !split.value.toBool()) return operating;
    cacheItem other;
    if (rigCaps->hasCommand29) {
        // Main and Sub are receivers 0 and 1 of the same command.
        const uchar rx = queue->getState().vfo == vfoSub ? 0 : 1;
        const vfoCommandType o = queue->getVfoCommand(rx ? vfoB : vfoA, rx, false);
        if (o.freqFunc != funcNone) other = queue->getCache(o.freqFunc, rx);
    } else if (rigCaps->commands.contains(funcUnselectedFreq)) {
        other = queue->getCache(funcUnselectedFreq, 0);
    }
    if (!other.value.isValid()) return operating;   // not read yet: the dial is the best we have
    const quint64 hz = other.value.value<freqt>().Hz;
    if (!hz) return operating;
    if (splitOut) *splitOut = true;
    return hz;
}

// The band the admin closed to transmitting that a key would land on now.
// Names are the rig file's; a band listed there in several pieces (40m per
// region) matches on any of them.
QString webServer::inhibitedBand()
{
    if (txInhibitBands_.isEmpty() || !rigCaps || !queue) return QString();
    const quint64 hz = txFrequencyHz();
    if (!hz) return QString();
    for (const bandType &b : rigCaps->bands) {
        if (b.band == bandUnknown || hz < b.lowFreq || hz > b.highFreq) continue;
        if (txInhibitBands_.contains(b.name, Qt::CaseInsensitive)) return b.name;
    }
    return QString();
}

QString webServer::txBlockedReason()
{
    if (!sharedMode_) return QString();
    if (txInhibit_) return QStringLiteral("transmitting is inhibited by the admin");
    const QString band = inhibitedBand();
    if (!band.isEmpty()) return QString("transmitting on %1 is inhibited by the admin").arg(band);
    return QString();
}

QString webServer::operatingText()
{
    if (!queue) return QString();
    const vfoCommandType t = queue->getVfoCommand(vfoA, 0, false);
    const cacheItem m = operatingModeCache(t);
    // The frequency the signal is on: in split, not the one being listened to.
    bool split = false;
    const quint64 hz = txFrequencyHz(&split);
    QString s;
    if (hz)
        s = QString("%1.%2.%3").arg(hz / 1000000).arg((hz / 1000) % 1000, 3, 10, QChar('0')).arg(hz % 1000, 3, 10, QChar('0'));
    if (m.value.isValid()) s += (s.isEmpty() ? QString() : QStringLiteral(" ")) + m.value.value<modeInfo>().name;
    if (split) s += QStringLiteral(" split");
    return s;
}

// Called on every setPTT, whoever sent it: the audit log gets a key-down
// with the frequency and mode and a key-up with the duration, and the
// time-out timer runs between the two.  Open mode: nothing to write, no
// time-out -- the behaviour without --shared does not change.
void webServer::pttAccounting(bool on, QWebSocket *client)
{
    if (!sharedMode_) return;
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    if (on) {
        if (pttSinceMs) return;   // a repeat from a latched key
        pttSinceMs = now;
        if (client) {
            pttWho = wsWho(client);
        } else {
            // Not a browser: rigctld.  REST does not key a shared station
            // (the gate in onHttpReadyRead).
            pttWho = QStringLiteral("rigctld@127.0.0.1");
        }
        const QString what = operatingText();
        if (access_) access_->audit("key-down", pttWho, what);
        if (access_ && client) access_->noteTx(wsInfo.value(client).who.userId, what);
        if (txTimeoutSecs_ > 0 && txTimeoutTimer) txTimeoutTimer->start(txTimeoutSecs_ * 1000);
    } else {
        if (txTimeoutTimer) txTimeoutTimer->stop();
        if (!pttSinceMs) return;
        if (access_) access_->audit("key-up", pttWho, QString("%1 s").arg((now - pttSinceMs) / 1000.0, 0, 'f', 1));
        pttSinceMs = 0;
        pttWho.clear();
    }
}

QString webServer::wsWho(QWebSocket *client) const
{
    const WsClient c = wsInfo.value(client);
    return AccessControl::who(c.who.authenticated ? c.who.name : QStringLiteral("anonymous"),
                              c.ip.isEmpty() ? peerIp(client->peerAddress()) : c.ip);
}

// One line a minute at most per account and kind: a CW over typed a
// character at a time is one sendCW per character, a terminal session one
// termSend per line.  Open mode: no audit log, nothing to write.
void webServer::auditOnAir(const QString &kind, const QString &who, const QString &userId)
{
    if (!sharedMode_ || !access_ || who.isEmpty()) return;
    const QString what = kind + ' ' + operatingText();
    access_->noteTx(userId, what);
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    const QString key = who + ' ' + kind;
    const qint64 last = onAirAudited_.value(key, 0);
    if (last && now - last < 60000) return;
    if (onAirAudited_.size() > 512) onAirAudited_.clear();
    onAirAudited_.insert(key, now);
    access_->audit("tx", who, what);
}

void webServer::forceUnkey(const QString &reason)
{
    if (!queue) return;
    queue->add(priorityImmediate, queueItem(funcTransceiverStatus, QVariant::fromValue<bool>(false), false, uchar(0)));
    queue->del(funcALCMeter, 0);
    releaseCompressorHold();
    if (dvModem) QMetaObject::invokeMethod(dvModem, "abortOver", Qt::QueuedConnection);
    modemTxReset();     // what the pacer holds is not for an unkeyed rig
    dvOverEnded();
    qWarning().noquote() << "Web: PTT released:" << reason;
    if (access_) access_->audit("unkey", pttWho.isEmpty() ? QStringLiteral("-@-") : pttWho, reason);
    QWebSocket *keyer = pttClient;
    pttClient = nullptr;
    pttAccounting(false, nullptr);
    const QJsonObject note{{"type", "denied"}, {"cmd", "setPTT"}, {"need", "operate"}, {"reason", reason}};
    if (keyer && wsClients.contains(keyer)) sendJsonTo(keyer, note);
    else sendJsonToAll(note);
}

// TX inhibit switched on while the rig's keyer still holds text (up to
// some thirty characters, a quarter of a minute at 20 WPM): it has no key
// of ours to release, so it is told to stop.
void webServer::stopCwKeyer()
{
    if (!queue || !rigCaps || !rigCaps->commands.contains(funcSendCW)) return;
    queue->add(priorityImmediate, queueItem(funcSendCW, QVariant::fromValue<QString>(QString())));
}

// ===========================================================================
// The seat
// ===========================================================================

// A time of day in a text the server writes for a page (a notice, a
// refusal).  The server's own zone meant nothing to a member elsewhere, and
// in Docker it was UTC without saying so: UTC, and said.
static QString hhmmUtc(const QDateTime &t)
{
    return t.toUTC().toString(QStringLiteral("HH:mm")) + QStringLiteral(" UTC");
}

// May this socket have the seat at all?  Asked wherever the seat is GIVEN
// (a reserved slot starting, an unanswered request, a hand-over, an offer,
// the grace period): seatTake asks at the door, but a level lowered or a
// callsign removed since then went unnoticed, and a listener given the seat
// could not even release it.
bool webServer::seatMayHold(QWebSocket *client) const
{
    if (!client || !wsClients.contains(client)) return false;
    const AccessPrincipal who = wsInfo.value(client).who;
    if (!Access::roleAllows(who.role, Access::Cap::Control)) return false;
    return !(who.authenticated && who.onAirOwn && who.callsign.isEmpty());
}

QString webServer::seatLabel(QWebSocket *client) const
{
    const WsClient c = wsInfo.value(client);
    return c.who.authenticated ? c.who.name : QStringLiteral("visitor");
}

bool webServer::seatHolderIs(const QString &userId) const
{
    if (!seat_.holder || userId.isEmpty()) return false;
    const AccessPrincipal who = wsInfo.value(seat_.holder).who;
    return who.authenticated && who.userId == userId;
}

bool webServer::seatRequired(QWebSocket *client, const QString &cmd, Access::Cap cap) const
{
    if (!sharedMode_ || !seatEnabled_) return false;
    if (cap != Access::Cap::Control && cap != Access::Cap::Tx) return false;
    if (Access::seatExempt(cmd)) return false;
    return client != seat_.holder;
}

bool webServer::seatHides(QWebSocket *client) const
{
    if (!sharedMode_ || !seatEnabled_ || !seat_.holder || client == seat_.holder) return false;
    if (listenIn_ && !seat_.privateMode) return false;
    return wsInfo.value(client).who.role != Access::Role::Admin;
}

void webServer::denySeat(QWebSocket *client, const QString &cmd)
{
    if (!client) return;
    QString reason;
    if (seat_.holder) reason = seatLabel(seat_.holder) + " has the seat";
    else if (seat_.graceUntilMs > QDateTime::currentMSecsSinceEpoch()) reason = "the seat is kept for " + seat_.graceName + " for a moment";
    else reason = QStringLiteral("take the seat first");
    sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", cmd}, {"need", "seat"}, {"reason", reason}});
}

void webServer::seatLeaveQueue(QWebSocket *client)
{
    seat_.queue.removeAll(client);
    if (seat_.requester == client) { seat_.requester = nullptr; seat_.requestDeadlineMs = 0; }
    if (seat_.offerTo == client) { seat_.offerTo = nullptr; seat_.offerUntilMs = 0; }
}

void webServer::seatGive(QWebSocket *client, const QString &how)
{
    QWebSocket *prev = seat_.holder;
    if (prev && prev != client) {
        if (pttClient == prev && pttSinceMs) forceUnkey(QStringLiteral("the seat changed hands"));
        sendJsonTo(prev, QJsonObject{{"type", "seatLost"}, {"reason", how}, {"to", seatLabel(client)}});
    }
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    seat_.holder = client;
    seat_.sinceMs = now;
    seat_.lastActivityMs = now;
    seat_.privateMode = false;
    seat_.graceSession.clear();
    seat_.graceName.clear();
    seat_.graceUntilMs = 0;
    seat_.requester = nullptr;
    seat_.requestDeadlineMs = 0;
    seat_.offerTo = nullptr;
    seat_.offerUntilMs = 0;
    seat_.warnedIdle = seat_.warnedMax = false;
    seat_.warnedMaxMs = 0;
    seat_.graceSinceMs = 0;
    seat_.queue.removeAll(client);
    if (access_) access_->audit("seat-take", AccessControl::who(seatLabel(client), wsInfo.value(client).ip), how);
    qInfo().noquote() << "Seat:" << seatLabel(client) << how;
    broadcastSeat();
    applyOnAirCall();
}

void webServer::seatFree(const QString &why, bool tellHolder)
{
    QWebSocket *prev = seat_.holder;
    if (!prev && !seat_.graceUntilMs) return;
    if (prev) {
        if (pttClient == prev && pttSinceMs) forceUnkey(QStringLiteral("the seat was released"));
        if (access_) access_->audit("seat-release", AccessControl::who(seatLabel(prev), wsInfo.value(prev).ip), why);
        if (tellHolder) sendJsonTo(prev, QJsonObject{{"type", "seatLost"}, {"reason", why}});
        qInfo().noquote() << "Seat: released by" << seatLabel(prev) << "-" << why;
    } else if (access_) {
        access_->audit("seat-release", AccessControl::who(seat_.graceName, QString()), why);
    }
    seat_.holder = nullptr;
    seat_.privateMode = false;
    seat_.graceSession.clear();
    seat_.graceName.clear();
    seat_.graceUntilMs = 0;
    seat_.graceSinceMs = 0;
    seat_.requester = nullptr;
    seat_.requestDeadlineMs = 0;
    seat_.warnedIdle = seat_.warnedMax = false;
    seat_.warnedMaxMs = 0;
    seatOfferNext();
    broadcastSeat();
    applyOnAirCall();
}

// The seat is free and somebody is waiting: the first in line has
// seatOfferSecs_ to take it, then the next.  Sockets gone meanwhile fall
// out of the line here.
void webServer::seatOfferNext()
{
    if (seat_.holder || seat_.offerTo || !seatEnabled_) return;
    if (seat_.graceUntilMs > QDateTime::currentMSecsSinceEpoch()) return;   // kept for a holder who dropped off
    // Sockets gone meanwhile, and those who may no longer hold the seat.
    for (auto it = seat_.queue.begin(); it != seat_.queue.end();)
        it = seatMayHold(*it) ? it + 1 : seat_.queue.erase(it);
    if (seat_.queue.isEmpty()) return;
    // The first part of a reserved slot waits for its owner: the line is
    // not a way round what TAKE refuses.  Its owner, if in line, is first.
    QWebSocket *next = seat_.queue.first();
    const Occurrence slot = activeReservation();
    if (slot.valid() && QDateTime::currentMSecsSinceEpoch() < slot.start.toMSecsSinceEpoch() + qint64(kReservationHoldSecs) * 1000) {
        next = nullptr;
        for (QWebSocket *c : qAsConst(seat_.queue))
            if (ownsSlot(c, slot)) { next = c; break; }
        if (!next) return;       // seatTick offers the seat when the hold is over
        seat_.queue.removeAll(next);
        seat_.queue.prepend(next);
    }
    seat_.offerTo = next;
    seat_.offerUntilMs = QDateTime::currentMSecsSinceEpoch() + qint64(seatOfferSecs_) * 1000;
}

void webServer::seatOnDisconnect(QWebSocket *client, const AccessPrincipal &who)
{
    if (!sharedMode_) return;
    const QString label = who.authenticated ? who.name : QStringLiteral("visitor");
    if (client == seat_.holder) {
        seat_.holder = nullptr;
        seat_.privateMode = false;
        seat_.warnedIdle = false;
        if (who.authenticated && seatGraceSecs_ > 0) {
            // A reload, a phone off the network for a moment: the seat waits.
            // So do the clock it has been held on and a request not yet
            // answered: a reload used to start the max time afresh and
            // throw the request away, as often as the holder liked.
            seat_.graceSinceMs = seat_.sinceMs;
            seat_.graceSession = who.sessionHash;
            seat_.graceName = who.name;
            seat_.graceUntilMs = QDateTime::currentMSecsSinceEpoch() + qint64(seatGraceSecs_) * 1000;
            if (access_) access_->audit("seat-grace", AccessControl::who(who.name, QString()),
                                        QString("%1 s to come back").arg(seatGraceSecs_));
        } else {
            seat_.requester = nullptr;
            seat_.requestDeadlineMs = 0;
            seat_.warnedMax = false;
            seat_.warnedMaxMs = 0;
            if (access_) access_->audit("seat-release", AccessControl::who(label, QString()), QStringLiteral("disconnected"));
        }
    }
    const bool hadOffer = seat_.offerTo == client;
    seatLeaveQueue(client);
    if (hadOffer || (!seat_.holder && !seat_.graceUntilMs)) seatOfferNext();
    broadcastSeat();
    applyOnAirCall();   // a holder on their own call left: back to the station call
}

// The holder the seat was kept for is back (the same browser session, on a
// reconnect or by pressing TAKE in another tab): the seat they never left,
// with the same clock and the same request waiting.
void webServer::seatResume(QWebSocket *client)
{
    const qint64 since = seat_.graceSinceMs;
    QWebSocket *requester = seat_.requester;
    const qint64 deadline = seat_.requestDeadlineMs;
    const bool warnedMax = seat_.warnedMax;
    const qint64 warnedMaxMs = seat_.warnedMaxMs;
    seatGive(client, QStringLiteral("back within the grace period"));
    if (since) seat_.sinceMs = since;
    seat_.warnedMax = warnedMax;
    seat_.warnedMaxMs = warnedMaxMs;
    if (requester && requester != client && wsClients.contains(requester) && seat_.queue.contains(requester)) {
        seat_.requester = requester;
        // The holder gets a fair look at the prompt again, no more.
        const qint64 now = QDateTime::currentMSecsSinceEpoch();
        seat_.requestDeadlineMs = deadline ? qMax(deadline, now + 15000) : 0;
    }
    broadcastSeat();
}

void webServer::seatOnConnect(QWebSocket *client)
{
    if (!sharedMode_ || !seatEnabled_ || seat_.holder) return;
    if (seat_.graceUntilMs <= QDateTime::currentMSecsSinceEpoch() || seat_.graceSession.isEmpty()) return;
    const AccessPrincipal who = wsInfo.value(client).who;
    if (!who.authenticated || who.sessionHash != seat_.graceSession) return;
    if (!seatMayHold(client)) return;      // the level or the callsign went meanwhile: the grace runs out
    seatResume(client);
}

void webServer::seatCommand(QWebSocket *client, const QString &type, const QJsonObject &cmd)
{
    if (!seatEnabled_) {
        sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", type}, {"need", "seat"},
                                       {"reason", "the seat is off: everyone with the role controls the radio"}});
        return;
    }
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    const WsClient me = wsInfo.value(client);
    const QString label = seatLabel(client);
    const bool admin = me.who.role == Access::Role::Admin;

    if ((type == "seatTake" || type == "seatAccept") && !seatEligible(client, type)) return;
    if (type == "seatTake") {
        if (seat_.holder == client) { sendJsonTo(client, seatJson(client)); return; }
        if (!seatMayHold(client)) { deny(client, type, Access::Cap::Control); return; }
        if (seat_.offerTo == client) { seatGive(client, QStringLiteral("took the seat offered")); return; }
        const Occurrence slot = activeReservation();
        if (!seat_.holder) {
            const bool mineToResume = me.who.authenticated && me.who.sessionHash == seat_.graceSession;
            if (seat_.graceUntilMs > now && !mineToResume && !admin) { denySeat(client, type); return; }
            if (seat_.graceUntilMs > now && mineToResume) { seatResume(client); return; }
            // The first part of a reserved slot waits for its owner.
            if (slot.valid() && !ownsSlot(client, slot) && !admin
                && now < slot.start.toMSecsSinceEpoch() + qint64(kReservationHoldSecs) * 1000) {
                const QString owner = access_ ? access_->user(slot.res.userId).name : QString();
                sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", type}, {"need", "seat"},
                    {"reason", QString("the seat is reserved for %1 until %2").arg(owner,
                        hhmmUtc(slot.start.addSecs(kReservationHoldSecs)))}});
                return;
            }
            if (seat_.offerTo && seat_.offerTo != client && !admin) {
                if (!seat_.queue.contains(client)) seat_.queue.append(client);
                sendJsonTo(client, QJsonObject{{"type", "seatNotice"},
                           {"text", "the seat is being offered to " + seatLabel(seat_.offerTo) + "; you are in line"}});
                broadcastSeat();
                return;
            }
            seatGive(client, QStringLiteral("took the free seat"));
            return;
        }
        // Held by somebody else.
        if (admin && cmd.value("force").toBool()) { seatGive(client, QStringLiteral("taken by an admin")); return; }
        if (slot.valid() && ownsSlot(client, slot) && !ownsSlot(seat_.holder, slot)) {
            seatGive(client, QString("reserved slot until %1").arg(hhmmUtc(slot.end)));
            return;
        }
        if (!seat_.queue.contains(client)) seat_.queue.append(client);
        if (seat_.requester == client) { sendJsonTo(client, seatJson(client)); return; }
        if (seat_.requester) {
            sendJsonTo(client, QJsonObject{{"type", "seatNotice"},
                       {"text", seatLabel(seat_.requester) + " asked first; you are in line"}});
            broadcastSeat();
            return;
        }
        seat_.requester = client;
        const Access::Role theirs = wsInfo.value(seat_.holder).who.role;
        // Declined a moment ago and asking again: the holder sees it and may
        // hand over, but the time after which silence is consent starts
        // only when a minute has passed since the decline.  (One prompt
        // missed is the seat lost; asked again at once, as often as the
        // asker liked, a decline meant nothing.  The request still has a
        // deadline: one without would keep everyone behind it waiting.)
        const qint64 coolMs = qint64(qMax(60, seatRequestSecs_)) * 1000;
        const bool declinedJustNow = !admin && me.seatDeclinedMs && now - me.seatDeclinedMs < coolMs;
        if (declinedJustNow)
            seat_.requestDeadlineMs = seatRequestSecs_ > 0 ? me.seatDeclinedMs + coolMs + qint64(seatRequestSecs_) * 1000 : 0;
        else if (seatPreemptHigher_ && me.who.role > theirs)
            // a higher role waits half a minute, not forever, and never longer than anyone else
            seat_.requestDeadlineMs = now + qint64(seatRequestSecs_ > 0 ? qMin(30, seatRequestSecs_) : 30) * 1000;
        else
            seat_.requestDeadlineMs = seatRequestSecs_ > 0 ? now + qint64(seatRequestSecs_) * 1000 : 0;
        if (access_) access_->audit("seat-request", AccessControl::who(label, me.ip), "to " + seatLabel(seat_.holder));
        broadcastSeat();
        return;
    }
    if (type == "seatRelease") {
        if (seat_.holder == client) {
            seatFree(QStringLiteral("released"), false);
        } else {
            const bool hadOffer = seat_.offerTo == client;
            seatLeaveQueue(client);
            if (hadOffer) seatOfferNext();
            broadcastSeat();
        }
        return;
    }
    if (type == "seatHandover") {
        if (seat_.holder != client || !seat_.requester) { sendJsonTo(client, seatJson(client)); return; }
        QWebSocket *req = seat_.requester;
        if (cmd.value("accept").toBool()) {
            if (seatMayHold(req)) {
                seatGive(req, "handed over by " + label);
            } else {
                seatLeaveQueue(req);
                sendJsonTo(client, QJsonObject{{"type", "seatNotice"}, {"text", seatLabel(req) + " may no longer take the seat"}});
                broadcastSeat();
            }
        } else {
            seat_.requester = nullptr;
            seat_.requestDeadlineMs = 0;
            { auto it = wsInfo.find(req); if (it != wsInfo.end()) it->seatDeclinedMs = now; }
            if (access_) access_->audit("seat-declined", AccessControl::who(label, me.ip), "to " + seatLabel(req));
            sendJsonTo(req, QJsonObject{{"type", "seatNotice"},
                       {"text", label + " declined; you are in line for when the seat frees"}});
            broadcastSeat();
        }
        return;
    }
    if (type == "seatCancel") {
        const bool hadOffer = seat_.offerTo == client;
        seatLeaveQueue(client);
        if (hadOffer) seatOfferNext();
        broadcastSeat();
        return;
    }
    if (type == "seatAccept") {
        if (seat_.offerTo == client && seatMayHold(client)) seatGive(client, QStringLiteral("took the seat offered"));
        else sendJsonTo(client, QJsonObject{{"type", "seatNotice"}, {"text", "no seat is on offer to you"}});
        return;
    }
    if (type == "seatPrivate") {
        if (seat_.holder != client) { denySeat(client, type); return; }
        if (!allowPrivate_) {
            sendJsonTo(client, QJsonObject{{"type", "denied"}, {"cmd", type}, {"need", "seat"},
                                           {"reason", "private operation is not allowed on this station"}});
            return;
        }
        const bool v = cmd.value("value").toBool();
        if (v != seat_.privateMode) {
            seat_.privateMode = v;
            if (access_) access_->audit("seat-private", AccessControl::who(label, me.ip), v ? "on" : "off");
            broadcastSeat();
        }
        return;
    }
    if (type == "seatClear") {
        seatFree("cleared by " + label);
        broadcastSeat();
        return;
    }
    deny(client, type, Access::Cap::Control, QStringLiteral("unknown seat command"));
}

// Once a second.
void webServer::seatTick()
{
    // A key held while the VFO moves onto a band nobody transmits on.
    if (sharedMode_ && pttSinceMs && !txInhibit_ && !inhibitedBand().isEmpty())
        forceUnkey(txBlockedReason());
    if (!sharedMode_ || !seatEnabled_) return;
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    bool changed = false;

    if (!seat_.holder && seat_.graceUntilMs && now >= seat_.graceUntilMs) {
        if (access_) access_->audit("seat-release", AccessControl::who(seat_.graceName, QString()), QStringLiteral("did not come back"));
        seat_.graceSession.clear();
        seat_.graceName.clear();
        seat_.graceUntilMs = 0;
        seat_.graceSinceMs = 0;
        seat_.requester = nullptr;      // whoever asked is in line, and first
        seat_.requestDeadlineMs = 0;
        seat_.warnedMax = false;
        seat_.warnedMaxMs = 0;
        seatOfferNext();
        changed = true;
    }
    // A free seat with a line and no offer: the 15 minutes a reserved slot
    // waits for its owner are over (or the owner joined the line).
    if (!seat_.holder && !seat_.offerTo && !seat_.graceUntilMs && !seat_.queue.isEmpty()) {
        seatOfferNext();
        if (seat_.offerTo) changed = true;
    }
    if (seat_.offerTo && now >= seat_.offerUntilMs) {
        QWebSocket *passed = seat_.offerTo;
        seat_.queue.removeAll(passed);
        seat_.offerTo = nullptr;
        seat_.offerUntilMs = 0;
        if (wsClients.contains(passed))
            sendJsonTo(passed, QJsonObject{{"type", "seatNotice"}, {"text", "the offer of the seat expired"}});
        seatOfferNext();
        changed = true;
    }

    // The schedule.  A slot that just began: the owner gets the seat if they
    // are here (never mid-transmission; the next tick tries again), or the
    // holder is told they may be asked for it.  Five minutes before a slot,
    // a holder who is not its owner hears it is coming.
    const Occurrence slot = activeReservation();
    const bool holderTransmitting = seat_.holder && pttSinceMs > 0 && pttClient == seat_.holder;
    if (slot.valid()) {
        if (seatResKey_ != slot.key()) {
            const QString owner = access_ ? access_->user(slot.res.userId).name : QString();
            const QString when = hhmmUtc(slot.start);
            QWebSocket *ownerSocket = socketOfUser(slot.res.userId);
            // An owner who may not hold the seat (level lowered since the
            // slot was made, no callsign for an own-call account) is as
            // good as absent.
            if (ownerSocket && !seatMayHold(ownerSocket)) ownerSocket = nullptr;
            if (seat_.holder && ownsSlot(seat_.holder, slot)) {
                seatResKey_ = slot.key();
            } else if (ownerSocket && !holderTransmitting) {
                seatResKey_ = slot.key();
                if (access_) access_->audit("seat-reserved", AccessControl::who(owner, QString()), "slot from " + when);
                seatGive(ownerSocket, QString("reserved by %1 from %2").arg(owner, when));
                return;
            } else if (!ownerSocket) {
                seatResKey_ = slot.key();
                if (seat_.holder)
                    sendJsonTo(seat_.holder, QJsonObject{{"type", "seatNotice"},
                               {"text", QString("%1 has the seat reserved from %2 and may take it on arriving").arg(owner, when)}});
                changed = true;
            }
        }
    } else if (!seatResKey_.isEmpty()) {
        seatResKey_.clear();
        changed = true;
    }
    // The 15 minutes are over: every page hears it once, or the strip went
    // on reading "reserved for X" with no TAKE until something else moved.
    {
        const QString holdKey = slot.valid() && now >= slot.start.toMSecsSinceEpoch() + qint64(kReservationHoldSecs) * 1000
                                ? slot.key() : QString();
        if (holdKey != seatResHoldOverKey_) {
            seatResHoldOverKey_ = holdKey;
            if (!holdKey.isEmpty()) changed = true;
        }
    }
    if (seat_.holder && reservations_) {
        const Occurrence next = reservations_->nextAfter(QDateTime::currentDateTimeUtc(), 300);
        if (next.valid() && !ownsSlot(seat_.holder, next) && seatResWarnKey_ != next.key()) {
            seatResWarnKey_ = next.key();
            const QString owner = access_ ? access_->user(next.res.userId).name : QString();
            sendJsonTo(seat_.holder, QJsonObject{{"type", "seatNotice"},
                       {"text", QString("%1 has the seat reserved from %2").arg(owner, hhmmUtc(next.start))}});
        }
    }
    const bool holderOwnsSlot = seat_.holder && slot.valid() && ownsSlot(seat_.holder, slot);

    if (seat_.holder) {
        const bool transmitting = holderTransmitting;
        const qint64 idleMs = now - seat_.lastActivityMs;
        if (seatIdleSecs_ > 0 && !transmitting) {
            if (!seat_.warnedIdle && seatIdleSecs_ > 60 && idleMs >= qint64(seatIdleSecs_ - 60) * 1000) {
                seat_.warnedIdle = true;
                sendJsonTo(seat_.holder, QJsonObject{{"type", "seatNotice"},
                           {"text", "the seat is released in a minute unless you touch the radio"}});
            }
            if (idleMs >= qint64(seatIdleSecs_) * 1000) {
                seatFree(QString("idle for %1").arg(seatIdleSecs_ >= 120 ? QString("%1 min").arg(seatIdleSecs_ / 60)
                                                                           : QString("%1 s").arg(seatIdleSecs_)));
                return;
            }
        }
        // During their own slot the owner's seat is never handed on unasked.
        if (seat_.requester && seat_.requestDeadlineMs && now >= seat_.requestDeadlineMs && !transmitting && !holderOwnsSlot) {
            if (seatMayHold(seat_.requester)) {
                seatGive(seat_.requester, QStringLiteral("request unanswered, granted"));
                return;
            }
            seatLeaveQueue(seat_.requester);    // lost the level while waiting
            changed = true;
        }
        if (seatMaxSecs_ > 0 && !seat_.queue.isEmpty() && !holderOwnsSlot) {
            const qint64 heldMs = now - seat_.sinceMs;
            if (!seat_.warnedMax && seatMaxSecs_ > 60 && heldMs >= qint64(seatMaxSecs_ - 60) * 1000) {
                seat_.warnedMax = true;
                seat_.warnedMaxMs = now;
                sendJsonTo(seat_.holder, QJsonObject{{"type", "seatNotice"},
                           {"text", "others are waiting: the seat passes on in a minute"}});
            }
            // The minute's notice is a minute: a holder alone past the limit
            // used to get the warning and lose the seat in the same second,
            // the moment somebody asked.
            const bool noticeServed = seatMaxSecs_ <= 60 || (seat_.warnedMax && now - seat_.warnedMaxMs >= 60000);
            if (heldMs >= qint64(seatMaxSecs_) * 1000 && noticeServed && !transmitting) {
                seatFree(QStringLiteral("time is up, others are waiting"));
                return;
            }
        } else if (seat_.warnedMax && seat_.queue.isEmpty()) {
            seat_.warnedMax = false;            // nobody waits any more: the next one gets a notice of their own
            seat_.warnedMaxMs = 0;
        }
    }
    if (changed) broadcastSeat();
}

QJsonObject webServer::seatJson(QWebSocket *client, bool viewerHasAccount) const
{
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    auto secsLeft = [now](qint64 deadline) { return deadline > now ? int((deadline - now + 999) / 1000) : 0; };
    QJsonObject o{{"type", "seat"}, {"enabled", seatEnabled_}};
    if (seat_.holder) {
        const WsClient h = wsInfo.value(seat_.holder);
        o["holder"] = QJsonObject{{"name", seatLabel(seat_.holder)}, {"id", h.id}, {"role", Access::roleName(h.who.role)},
                                  {"since", QDateTime::fromMSecsSinceEpoch(seat_.sinceMs, Qt::UTC).toString(Qt::ISODate)},
                                  {"private", seat_.privateMode},
                                  {"keying", pttClient == seat_.holder && pttSinceMs > 0}};
    } else {
        o["holder"] = QJsonValue(QJsonValue::Null);
    }
    o["mine"] = client != nullptr && client == seat_.holder;
    if (!seat_.holder && seat_.graceUntilMs > now)
        o["grace"] = QJsonObject{{"name", seat_.graceName}, {"secs", secsLeft(seat_.graceUntilMs)}};
    QJsonArray q;
    int pos = 0;
    for (int i = 0; i < seat_.queue.size(); i++) {
        QWebSocket *c = seat_.queue.at(i);
        q.append(QJsonObject{{"name", seatLabel(c)}, {"id", wsInfo.value(c).id}});
        if (c == client) pos = i + 1;
    }
    o["queue"] = q;
    o["position"] = pos;
    if (client && client == seat_.holder && seat_.requester)
        o["request"] = QJsonObject{{"name", seatLabel(seat_.requester)}, {"secs", secsLeft(seat_.requestDeadlineMs)}};
    if (client && client == seat_.requester)
        o["requested"] = QJsonObject{{"secs", secsLeft(seat_.requestDeadlineMs)}};
    if (client && client == seat_.offerTo)
        o["offer"] = QJsonObject{{"secs", secsLeft(seat_.offerUntilMs)}};
    o["privateNow"] = seat_.holder != nullptr && (!listenIn_ || seat_.privateMode);
    o["listenIn"] = listenIn_;
    o["allowPrivate"] = allowPrivate_;
    // The schedule: the slot running now, and the next one within the hour.
    // A visitor gets what the strip shows (whose, when), not the account
    // behind it: the schedule itself is for those with an account.
    const bool account = client ? wsInfo.value(client).who.authenticated : viewerHasAccount;
    const auto forViewer = [account](QJsonObject r) {
        if (!account) { r.remove("userId"); r.remove("callsign"); r.remove("title"); }
        return r;
    };
    const Occurrence slot = activeReservation();
    if (slot.valid()) {
        QJsonObject r = forViewer(occurrenceJson(slot));
        r["mine"] = client != nullptr && ownsSlot(client, slot);
        r["holdUntil"] = slot.start.addSecs(kReservationHoldSecs).toUTC().toString(Qt::ISODate);
        o["reservation"] = r;
    }
    if (reservations_) {
        const Occurrence next = reservations_->nextAfter(QDateTime::currentDateTimeUtc(), 3600);
        if (next.valid()) {
            QJsonObject r = forViewer(occurrenceJson(next));
            r["mine"] = client != nullptr && ownsSlot(client, next);
            o["next"] = r;
        }
    }
    return o;
}

Occurrence webServer::activeReservation() const
{
    if (!reservations_) return Occurrence();
    return reservations_->activeAt(QDateTime::currentDateTimeUtc());
}

bool webServer::ownsSlot(QWebSocket *client, const Occurrence &occ) const
{
    if (!client || !occ.valid()) return false;
    const AccessPrincipal who = wsInfo.value(client).who;
    return who.authenticated && who.userId == occ.res.userId;
}

// The account's connection to hand the seat to: the one that has the seat
// or asked for it if any, else the most recent.
QWebSocket *webServer::socketOfUser(const QString &userId) const
{
    QWebSocket *best = nullptr;
    qint64 bestSince = -1;
    for (QWebSocket *c : wsClients) {
        const WsClient info = wsInfo.value(c);
        if (!info.who.authenticated || info.who.userId != userId) continue;
        if (c == seat_.holder || c == seat_.requester || seat_.queue.contains(c)) return c;
        if (info.sinceMs > bestSince) { best = c; bestSince = info.sinceMs; }
    }
    return best;
}

QJsonObject webServer::occurrenceJson(const Occurrence &occ) const
{
    const AccessUser u = access_ ? access_->user(occ.res.userId) : AccessUser();
    return QJsonObject{{"id", occ.res.id}, {"userId", occ.res.userId}, {"name", u.name}, {"callsign", u.callsign},
                       {"title", occ.res.title}, {"start", occ.start.toUTC().toString(Qt::ISODate)},
                       {"end", occ.end.toUTC().toString(Qt::ISODate)}, {"minutes", occ.res.minutes},
                       {"repeat", Reservation::repeatName(occ.res.repeat)}};
}

// /api/v1/shared/reservations: everyone with an account reads the schedule,
// admins write it.  Overlaps are refused with the one in the way.
void webServer::handleSharedReservationsRequest(QTcpSocket *socket, const QString &method, const QString &path,
                                                const QByteArray &body, const RequestContext &ctx)
{
    if (!reservations_ || !access_) {
        sendRestResponse(socket, 404, QJsonObject{{"error", "shared station mode is off"}});
        return;
    }
    const QString sub = path.mid(int(strlen("/api/v1/shared/reservations")));
    // The schedule names accounts and their callsigns: for those who have
    // one, not for a visitor the station lets in to listen.
    if (!ctx.who.authenticated) {
        sendRestResponse(socket, 401, QJsonObject{{"error", "authentication required"}},
                         "WWW-Authenticate: Bearer realm=\"wfweb\"\r\n");
        return;
    }
    if (sub.isEmpty() && method == "GET") {
        QJsonArray defs;
        const QList<Reservation> all = reservations_->list();
        for (const Reservation &r : all) {
            QJsonObject o = r.toJson();
            const AccessUser u = access_->user(r.userId);
            o["name"] = u.name;
            o["callsign"] = u.callsign;
            defs.append(o);
        }
        const QDateTime now = QDateTime::currentDateTimeUtc();
        QJsonArray upcoming;
        const QList<Occurrence> occ = reservations_->occurrences(now, now.addDays(14));
        for (const Occurrence &o : occ) {
            if (upcoming.size() >= 60) break;
            upcoming.append(occurrenceJson(o));
        }
        QJsonObject out{{"reservations", defs}, {"upcoming", upcoming}};
        const Occurrence active = reservations_->activeAt(now);
        out["active"] = active.valid() ? QJsonValue(occurrenceJson(active)) : QJsonValue(QJsonValue::Null);
        sendRestResponse(socket, 200, out);
        return;
    }
    if (ctx.who.role != Access::Role::Admin) {
        sendRestResponse(socket, 403, QJsonObject{{"error", "admin only"}});
        return;
    }
    if (sub.isEmpty() && method == "POST") {
        const QJsonObject in = jsonBody(body);
        Reservation r;
        bool found = false;
        AccessUser u = access_->user(in.value("userId").toString(), &found);
        if (!found) u = access_->userByName(in.value("username").toString(), &found);
        if (!found) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "no such account"}});
            return;
        }
        if (u.role < Access::Role::Control) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "a listener cannot hold the seat"}});
            return;
        }
        if (u.disabled) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "that account is disabled"}});
            return;
        }
        // A time without a zone is UTC, as the reply gives it back; read as
        // the server's local time it moved the slot by the server's offset.
        const auto isoUtc = [](const QString &text) {
            QDateTime t = QDateTime::fromString(text, Qt::ISODate);
            if (t.isValid() && t.timeSpec() == Qt::LocalTime) t.setTimeSpec(Qt::UTC);
            return t;
        };
        r.userId = u.id;
        r.title = in.value("title").toString().simplified().left(80);
        r.start = isoUtc(in.value("start").toString());
        // A length that is not a whole number of minutes was 60 without a word.
        if (in.contains("minutes") && (!in.value("minutes").isDouble() || in.value("minutes").toDouble() != in.value("minutes").toInt())) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "minutes: a whole number, 5 to 1440"}});
            return;
        }
        r.minutes = in.value("minutes").toInt(60);
        bool ok = true;
        r.repeat = Reservation::repeatFromName(in.value("repeat").toString(), &ok);
        if (!ok) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "repeat: once, daily or weekly"}});
            return;
        }
        if (in.contains("until") && !in.value("until").toString().isEmpty()) {
            r.until = isoUtc(in.value("until").toString());
            if (!r.until.isValid()) {
                sendRestResponse(socket, 400, QJsonObject{{"error", "until: not a date"}});
                return;
            }
        }
        r.createdBy = ctx.who.name;
        QString err, conflict;
        const QString id = reservations_->add(r, &err, &conflict, QDateTime::currentDateTimeUtc());
        if (id.isEmpty()) {
            QJsonObject e{{"error", err}};
            if (!conflict.isEmpty()) e["conflict"] = conflict;
            sendRestResponse(socket, conflict.isEmpty() ? 400 : 409, e);
            return;
        }
        access_->audit("reservation-add", AccessControl::who(ctx.who.name, ctx.ip),
                       QString("%1 %2 %3 min %4").arg(u.name, r.start.toUTC().toString(Qt::ISODate)).arg(r.minutes).arg(Reservation::repeatName(r.repeat)));
        QJsonObject o = reservations_->get(id).toJson();
        o["name"] = u.name;
        broadcastSeat();
        sendRestResponse(socket, 201, QJsonObject{{"reservation", o}});
        return;
    }
    if (sub.startsWith('/') && method == "DELETE") {
        const QString id = sub.mid(1);
        bool found = false;
        const Reservation r = reservations_->get(id, &found);
        if (!found || !reservations_->remove(id)) {
            sendRestResponse(socket, 404, QJsonObject{{"error", "no such reservation"}});
            return;
        }
        access_->audit("reservation-remove", AccessControl::who(ctx.who.name, ctx.ip),
                       QString("%1 %2").arg(access_->user(r.userId).name, r.start.toUTC().toString(Qt::ISODate)));
        if (seatResKey_.startsWith(id + '@')) seatResKey_.clear();
        broadcastSeat();
        sendRestResponse(socket, 200, QJsonObject{{"ok", true}});
        return;
    }
    sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
}

void webServer::broadcastSeat()
{
    if (!sharedMode_) return;
    for (QWebSocket *c : wsClients) {
        auto it = wsInfo.find(c);
        if (it != wsInfo.end()) it->warnedTxAudio = false;   // a new holder's stream gets through
        sendJsonTo(c, seatJson(c));
    }
}

void webServer::handleSharedSeatRequest(QTcpSocket *socket, const QString &method, const RequestContext &ctx)
{
    if (method == "GET") {
        QJsonObject o = seatJson(nullptr, ctx.who.authenticated);
        o.remove("type");
        sendRestResponse(socket, 200, QJsonObject{{"seat", o}});
        return;
    }
    if (method == "DELETE") {
        if (ctx.who.role != Access::Role::Admin) {
            sendRestResponse(socket, 403, QJsonObject{{"error", "admin only"}});
            return;
        }
        seatFree("cleared by " + ctx.who.name + " over REST");
        sendRestResponse(socket, 200, QJsonObject{{"ok", true}});
        return;
    }
    sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
}

QJsonObject webServer::authMeJson(const RequestContext &ctx) const
{
    QJsonObject o{{"shared", sharedMode_.load()}};
    if (!sharedMode_ || !access_) return o;
    o["authenticated"] = ctx.who.authenticated;
    o["user"] = ctx.who.authenticated ? QJsonValue(userJson(ctx.who)) : QJsonValue(QJsonValue::Null);
    o["setupRequired"] = access_->setupRequired();
    o["recovery"] = access_->recoveryMode();
    o["secure"] = ctx.secure;
    o["anonymousAccess"] = sharedAnonymous_ == Access::Role::None ? QStringLiteral("none") : Access::roleName(sharedAnonymous_);
    return o;
}

QByteArray webServer::sessionCookieHeader(const QByteArray &token, bool secure) const
{
    QByteArray h = "Set-Cookie: wfweb_session=" + token + "; Path=/; HttpOnly; SameSite=Strict";
    h += token.isEmpty() ? QByteArray("; Max-Age=0")
                         : "; Max-Age=" + QByteArray::number(AccessControl::kSessionIdleDays * 86400);
    if (secure) h += "; Secure";
    return h + "\r\n";
}

void webServer::closeSessionClients(const QByteArray &sessionHash, const QString &reason)
{
    const QList<QWebSocket *> clients = wsClients;
    for (QWebSocket *c : clients) {
        if (wsInfo.value(c).who.sessionHash != sessionHash) continue;
        cutClient(c, reason);
    }
}

void webServer::closeUserClients(const QString &userId, const QString &reason)
{
    const QList<QWebSocket *> clients = wsClients;
    for (QWebSocket *c : clients) {
        const AccessPrincipal who = wsInfo.value(c).who;
        if (!who.authenticated || who.userId != userId) continue;
        cutClient(c, reason);
    }
}

// Once a minute: idle sessions expire, and a browser whose session went
// (logged out elsewhere, account disabled, expired) is cut.
void webServer::sharedHousekeeping()
{
    if (!access_) return;
    // A page left open sends no request for hours; it is here all the same.
    for (QWebSocket *c : qAsConst(wsClients)) access_->noteSeen(wsInfo.value(c).who.userId);
    access_->expireSessions();
    const QList<QWebSocket *> clients = wsClients;
    for (QWebSocket *c : clients) {
        const AccessPrincipal who = wsInfo.value(c).who;
        if (who.via == "session" && !access_->sessionAlive(who.sessionHash))
            cutClient(c, QStringLiteral("session expired"));
    }
    updateSharedStats();
}

// PBKDF2 on a worker thread; the continuation runs back on this thread,
// where the socket lives.  QPointer: the server may be gone by then.
//
// Two at a time, the rest in line, and a line that is full answers 503
// (pwBusy): every login used to be a thread of its own at once, so a client
// that sent logins and hung up (the lockout never saw those, its count was
// taken in the continuation, behind "is the socket still there") starved
// the audio thread of the CPU, and a thread the system would not give was
// an exception in a slot with nobody to catch it (2026-11-21).
void webServer::pwJob(std::function<QVariant()> work, std::function<void(QVariant)> done)
{
    pwQueue_.append(PwJob{std::move(work), std::move(done)});
    pwPump();
}

void webServer::pwPump()
{
    while (pwRunning_ < kPwMaxRunning && !pwQueue_.isEmpty()) {
        const PwJob job = pwQueue_.takeFirst();
        pwRunning_++;
        QPointer<webServer> self(this);
        try {
            std::thread([self, job]() {
                const QVariant result = job.work();
                if (!self) return;
                QMetaObject::invokeMethod(self.data(), [self, job, result] {
                    if (!self) return;
                    self->pwRunning_--;
                    job.done(result);
                    self->pwPump();
                }, Qt::QueuedConnection);
            }).detach();
        } catch (const std::system_error &e) {
            pwRunning_--;
            qWarning() << "Shared: no thread for a password check:" << e.what();
            job.done(QVariant());   // an empty hash / a failed check: the caller answers for it
        }
    }
}

// True (and the request answered 503) when the line of password checks is
// full.  Asked before anything is queued.
bool webServer::pwBusy(QTcpSocket *socket)
{
    if (pwQueue_.size() < kPwMaxQueued) return false;
    sendRestResponse(socket, 503, QJsonObject{{"error", "busy, try again in a moment"}}, "Retry-After: 3\r\n");
    return true;
}

void webServer::hashPasswordAsync(const QString &password, std::function<void(QString)> done)
{
    const int iterations = access_ ? access_->iterations() : AccessControl::defaultIterations();
    pwJob([password, iterations]() { return QVariant(AccessControl::hashPassword(password, iterations)); },
          [done](const QVariant &r) { done(r.toString()); });
}

// done(1) right, done(0) wrong, done(-1) not checked at all (no thread to
// be had): that one is "try again", never a miss on anybody's count.
void webServer::verifyPasswordAsync(const QString &password, const QString &hash, std::function<void(int)> done)
{
    pwJob([password, hash]() { return QVariant(AccessControl::verifyPassword(password, hash)); },
          [done](const QVariant &r) { done(r.isValid() ? (r.toBool() ? 1 : 0) : -1); });
}

static QJsonObject jsonBody(const QByteArray &body)
{
    if (body.isEmpty()) return QJsonObject();
    QJsonParseError err;
    const QJsonDocument doc = QJsonDocument::fromJson(body, &err);
    return (err.error == QJsonParseError::NoError && doc.isObject()) ? doc.object() : QJsonObject();
}

void webServer::handleAuthRequest(QTcpSocket *socket, const QString &method, const QString &path,
                                  const QByteArray &body, const RequestContext &ctx)
{
    const QString sub = path.mid(int(strlen("/api/v1/auth")));   // "", "/me", "/login", ...

    // Without --shared the only answer is that there is nothing to log in to.
    if (!sharedMode_ || !access_) {
        if (sub == "/me" && method == "GET") sendRestResponse(socket, 200, authMeJson(ctx));
        else sendRestResponse(socket, 404, QJsonObject{{"error", "shared station mode is off"}});
        return;
    }

    const QJsonObject in = jsonBody(body);
    const QPointer<QTcpSocket> sock(socket);
    const QString ip = ctx.ip, ua = ctx.userAgent;
    const bool secure = ctx.secure;

    if (sub == "/me" && method == "GET") {
        sendRestResponse(socket, 200, authMeJson(ctx));
        return;
    }

    if (sub == "/login" && method == "POST") {
        // A password on a plain-HTTP hop is a password for everyone on the
        // way: the plain REST port, or no TLS at all.
        if (!secure) {
            sendRestResponse(socket, 403, QJsonObject{{"error", "log in over HTTPS"}});
            return;
        }
        // Cut to a size no real one exceeds (a user name is 32 characters
        // at most, a password 256): a name of megabytes was kept as a key
        // and written to the audit log.  One character over is still wrong.
        const QString name = in.value("username").toString().trimmed().left(64);
        const QString password = in.value("password").toString().left(257);
        if (name.isEmpty() || password.isEmpty()) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "username and password required"}});
            return;
        }
        if (pwBusy(socket)) return;
        const AccessControl::LoginCheck check = access_->loginPrecheck(name, ip);
        if (check.locked) {
            sendRestResponse(socket, 429, QJsonObject{{"error", "too many attempts"}, {"retryAfter", check.retryAfterSecs}},
                             "Retry-After: " + QByteArray::number(check.retryAfterSecs) + "\r\n");
            return;
        }
        verifyPasswordAsync(password, check.hash, [this, sock, name, ip, ua, secure](int checked) {
            if (!access_) return;
            if (checked < 0) {
                if (sock) sendRestResponse(sock, 503, QJsonObject{{"error", "busy, try again in a moment"}}, "Retry-After: 3\r\n");
                return;
            }
            const bool ok = checked == 1;
            // A client that hung up still made its guess: it is counted.
            // (A right password with nobody left to hand the cookie to
            // makes no session.)
            if (!sock) {
                if (!ok) access_->loginFinish(name, false, ip, ua, nullptr, nullptr);
                return;
            }
            QByteArray token;
            int retry = 0;
            switch (access_->loginFinish(name, ok, ip, ua, &token, &retry)) {
            case AccessControl::LoginResult::Ok: {
                const AccessPrincipal who = access_->resolveSession(token);
                updateSharedStats();
                sendRestResponse(sock, 200, QJsonObject{{"authenticated", true}, {"user", userJson(who)}},
                                 sessionCookieHeader(token, secure));
                break;
            }
            case AccessControl::LoginResult::Disabled:
                sendRestResponse(sock, 403, QJsonObject{{"error", "this account is disabled"}});
                break;
            case AccessControl::LoginResult::Locked:
                sendRestResponse(sock, 429, QJsonObject{{"error", "too many attempts"}, {"retryAfter", retry}},
                                 "Retry-After: " + QByteArray::number(retry) + "\r\n");
                break;
            case AccessControl::LoginResult::BadCredentials:
            default:
                sendRestResponse(sock, 401, QJsonObject{{"error", "wrong user name or password"}});
                break;
            }
        });
        return;
    }

    if (sub == "/logout" && method == "POST") {
        if (ctx.who.authenticated && ctx.who.via == "session") {
            closeSessionClients(ctx.who.sessionHash, "logged out");
            access_->logoutSession(ctx.who.sessionHash);
        }
        sendRestResponse(socket, 200, QJsonObject{{"authenticated", false}}, sessionCookieHeader(QByteArray(), secure));
        return;
    }

    if (sub == "/setup" && method == "POST") {
        if (!secure) {
            sendRestResponse(socket, 403, QJsonObject{{"error", "set up over HTTPS"}});
            return;
        }
        if (!access_->setupRequired() && !access_->recoveryMode()) {
            sendRestResponse(socket, 403, QJsonObject{{"error", "setup is already done"}});
            return;
        }
        int retry = 0;
        if (access_->setupLocked(ip, &retry)) {
            sendRestResponse(socket, 429, QJsonObject{{"error", "too many attempts"}, {"retryAfter", retry}},
                             "Retry-After: " + QByteArray::number(retry) + "\r\n");
            return;
        }
        if (!access_->setupCodeMatches(in.value("code").toString())) {
            access_->setupFailed(ip);
            sendRestResponse(socket, 403, QJsonObject{{"error", "wrong setup code"}});
            return;
        }
        const QString name = in.value("username").toString().trimmed();
        const QString password = in.value("password").toString();
        const QString callsign = in.value("callsign").toString();
        QString err;
        if (!AccessControl::nameAllowed(name, &err) || !AccessControl::validPassword(password, &err)) {
            sendRestResponse(socket, 400, QJsonObject{{"error", err}});
            return;
        }
        if (!AccessControl::validCallsign(callsign)) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "callsign: letters, digits and '/' only"}});
            return;
        }
        if (pwBusy(socket)) return;
        hashPasswordAsync(password, [this, sock, name, callsign, ip, ua, secure](const QString &hash) {
            if (!sock || !access_) return;
            if (hash.isEmpty()) {
                sendRestResponse(sock, 503, QJsonObject{{"error", "busy, try again in a moment"}}, "Retry-After: 3\r\n");
                return;
            }
            QString err;
            const QString id = access_->setupAdmin(name, hash, callsign, ip, &err);
            if (id.isEmpty()) {
                sendRestResponse(sock, 400, QJsonObject{{"error", err}});
                return;
            }
            // The new admin is logged in on the spot.
            QByteArray token;
            const AccessControl::LoginResult logged = access_->loginFinish(name, true, ip, ua, &token);
            updateSharedStats();
            qInfo().noquote() << "Shared: admin account" << name << "created from" << ip;
            if (logged != AccessControl::LoginResult::Ok || token.isEmpty()) {
                // The account is made; the page logs in with it.
                sendRestResponse(sock, 200, QJsonObject{{"authenticated", false}, {"created", true}});
                return;
            }
            const AccessPrincipal who = access_->resolveSession(token);
            sendRestResponse(sock, 200, QJsonObject{{"authenticated", true}, {"user", userJson(who)}},
                             sessionCookieHeader(token, secure));
        });
        return;
    }

    // Everything below is for a logged-in user.
    if (!ctx.who.authenticated) {
        sendRestResponse(socket, 401, QJsonObject{{"error", "authentication required"}},
                         "WWW-Authenticate: Bearer realm=\"wfweb\"\r\n");
        return;
    }
    const AccessPrincipal who = ctx.who;

    if (sub == "/password" && method == "POST") {
        if (!secure) {
            sendRestResponse(socket, 403, QJsonObject{{"error", "change the password over HTTPS"}});
            return;
        }
        // From a browser somebody logged in on, like tokens: a leaked API
        // token (no expiry) could otherwise try passwords here for good.
        if (who.via != QLatin1String("session")) {
            sendRestResponse(socket, 403, QJsonObject{{"error", "change the password from a logged-in browser"}});
            return;
        }
        const QString current = in.value("current").toString().left(257);
        const QString next = in.value("password").toString();
        QString err;
        if (!AccessControl::validPassword(next, &err)) {
            sendRestResponse(socket, 400, QJsonObject{{"error", err}});
            return;
        }
        bool found = false;
        const AccessUser u = access_->user(who.userId, &found);
        if (!found) {
            sendRestResponse(socket, 404, QJsonObject{{"error", "no such user"}});
            return;
        }
        // The current password is a guess like any other: counted, locked
        // after five, in the audit log.  (A stolen session used to try as
        // many as it liked here, without a line anywhere.)
        int retry = 0;
        if (access_->passwordChangeLocked(who.userId, &retry)) {
            sendRestResponse(socket, 429, QJsonObject{{"error", "too many attempts"}, {"retryAfter", retry}},
                             "Retry-After: " + QByteArray::number(retry) + "\r\n");
            return;
        }
        if (pwBusy(socket)) return;
        const QString verified = u.passwordHash;
        verifyPasswordAsync(current, verified, [this, sock, who, next, ip, verified](int checked) {
            if (!access_) return;
            if (checked < 0) {
                if (sock) sendRestResponse(sock, 503, QJsonObject{{"error", "busy, try again in a moment"}}, "Retry-After: 3\r\n");
                return;
            }
            const bool ok = checked == 1;
            if (!ok) {
                access_->passwordChangeFailed(who.userId, who.name, ip);
                if (sock) sendRestResponse(sock, 403, QJsonObject{{"error", "current password is wrong"}});
                return;
            }
            if (!sock) return;
            hashPasswordAsync(next, [this, sock, who, ip, verified](const QString &hash) {
                if (!access_) return;
                // The account as it is now: gone, disabled, logged out or
                // given another password by an admin while this was being
                // worked out, it is not changed on the strength of what was
                // true before.
                bool still = false;
                const AccessUser now = access_->user(who.userId, &still);
                if (hash.isEmpty() || !still || now.disabled || now.passwordHash != verified
                        || !access_->sessionAlive(who.sessionHash)) {
                    if (sock) sendRestResponse(sock, 409, QJsonObject{{"error", "the account changed meanwhile: log in again"}});
                    return;
                }
                access_->setPasswordHash(who.userId, hash);
                access_->passwordChangeOk(who.userId);
                // This browser stays logged in; the account's other
                // sessions end.  Whoever changes a password because
                // somebody else got in is not left with them still in.
                access_->logoutOtherSessions(who.userId, who.sessionHash);
                const QList<QWebSocket *> clients = wsClients;
                for (QWebSocket *c : clients) {
                    const AccessPrincipal p = wsInfo.value(c).who;
                    if (p.authenticated && p.userId == who.userId && p.sessionHash != who.sessionHash)
                        cutClient(c, QStringLiteral("password changed"));
                }
                access_->audit("password-changed", AccessControl::who(who.name, ip));
                updateSharedStats();
                if (sock) sendRestResponse(sock, 200, QJsonObject{{"ok", true}});
            });
        });
        return;
    }

    if (sub == "/tokens" || sub.startsWith("/tokens/")) {
        // Tokens are made and revoked from a browser session only: a leaked
        // token must not be able to mint more.
        if (who.via != "session") {
            sendRestResponse(socket, 403, QJsonObject{{"error", "manage tokens from a logged-in browser"}});
            return;
        }
        if (sub == "/tokens" && method == "GET") {
            QJsonArray arr;
            const QJsonArray toks = access_->user(who.userId).toJson(false).value("tokens").toArray();
            for (const QJsonValue &v : toks) arr.append(v);
            sendRestResponse(socket, 200, QJsonObject{{"tokens", arr}});
            return;
        }
        if (sub == "/tokens" && method == "POST") {
            QByteArray token;
            QString err;
            const QString id = access_->createToken(who.userId, in.value("name").toString(), &token, &err);
            if (id.isEmpty()) {
                sendRestResponse(socket, 400, QJsonObject{{"error", err}});
                return;
            }
            // The token itself is shown once; only its hash is kept.
            sendRestResponse(socket, 201, QJsonObject{{"id", id}, {"name", in.value("name").toString()},
                                                      {"token", QString::fromLatin1(token)}});
            return;
        }
        if (sub.startsWith("/tokens/") && method == "DELETE") {
            const QString id = sub.mid(int(strlen("/tokens/")));
            if (access_->revokeToken(who.userId, id)) sendRestResponse(socket, 200, QJsonObject{{"ok", true}});
            else sendRestResponse(socket, 404, QJsonObject{{"error", "no such token"}});
            return;
        }
    }

    sendRestResponse(socket, 404, QJsonObject{{"error", "unknown auth route"}});
}

// Account management, admins only: /api/v1/shared/users[/<id>].
QJsonArray webServer::sharedUsersJson() const
{
    QSet<QString> here;
    for (QWebSocket *c : wsClients) {
        const AccessPrincipal who = wsInfo.value(c).who;
        if (who.authenticated) here.insert(who.userId);
    }
    QJsonArray arr;
    const QList<AccessUser> all = access_->users();
    for (const AccessUser &u : all) {
        QJsonObject o = u.toJson(false);
        o["connected"] = here.contains(u.id);
        arr.append(o);
    }
    return arr;
}

// The audit log for the admins' page.  Names, addresses and who transmitted
// when: like the accounts, for an admin who logged in and never for a token,
// which has no expiry and is taken on the plain-HTTP port.
void webServer::handleSharedAuditRequest(QTcpSocket *socket, const QString &method, const QUrlQuery &query,
                                         const RequestContext &ctx)
{
    if (ctx.who.role != Access::Role::Admin) {
        sendRestResponse(socket, 403, QJsonObject{{"error", "admin only"}});
        return;
    }
    if (ctx.who.via != QLatin1String("session")) {
        sendRestResponse(socket, 403, QJsonObject{{"error", "read the audit log from a logged-in browser"}});
        return;
    }
    if (method != "GET") {
        sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
        return;
    }
    if (!access_) {
        sendRestResponse(socket, 404, QJsonObject{{"error", "shared station mode is off"}});
        return;
    }
    AccessControl::AuditQuery q;
    bool ok = true;
    if (query.hasQueryItem("before")) {
        q.before = query.queryItemValue("before").toLongLong(&ok);
        if (!ok || q.before < 1) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "before: the 'next' of an earlier page"}});
            return;
        }
    }
    if (query.hasQueryItem("limit")) {
        q.limit = query.queryItemValue("limit").toInt(&ok);
        if (!ok || q.limit < 1 || q.limit > AccessControl::kAuditMaxEntries) {
            sendRestResponse(socket, 400, QJsonObject{{"error", QString("limit: 1 to %1").arg(AccessControl::kAuditMaxEntries)}});
            return;
        }
    }
    q.kind = query.queryItemValue("kind");
    if (!q.kind.isEmpty() && !Access::auditKinds().contains(q.kind)) {
        sendRestResponse(socket, 400, QJsonObject{{"error", "kind: " + Access::auditKinds().join(", ")}});
        return;
    }
    q.name = query.queryItemValue("name", QUrl::FullyDecoded);
    const AccessControl::AuditPage page = access_->auditPage(q);
    QJsonArray arr;
    for (const AuditEntry &e : page.entries) arr.append(e.toJson());
    QJsonObject o{{"entries", arr}};
    if (page.next > 0) o["next"] = double(page.next);
    if (page.reached.isValid()) o["reached"] = page.reached.toString(Qt::ISODate);
    sendRestResponse(socket, 200, o);
}

void webServer::handleSharedUsersRequest(QTcpSocket *socket, const QString &method, const QString &path,
                                         const QByteArray &body, const RequestContext &ctx)
{
    if (!sharedMode_ || !access_) {
        sendRestResponse(socket, 404, QJsonObject{{"error", "shared station mode is off"}});
        return;
    }
    if (ctx.who.role != Access::Role::Admin) {
        sendRestResponse(socket, 403, QJsonObject{{"error", "admin only"}});
        return;
    }
    // Accounts are made, changed and exported by an admin who logged in,
    // like API tokens: a token has no expiry, outlives a password change
    // and is taken on the plain-HTTP port, so one that leaked made itself
    // an admin account of its own and took the password hashes with it
    // (2026-11-21).  A token still reads and sets the policy.
    if (ctx.who.via != QLatin1String("session")) {
        sendRestResponse(socket, 403, QJsonObject{{"error", "manage accounts from a logged-in browser"}});
        return;
    }
    const QString sub = path.mid(int(strlen("/api/v1/shared/users")));   // "" or "/<id>"
    const QString targetId = sub.startsWith('/') ? sub.mid(1) : QString();
    const QJsonObject in = jsonBody(body);
    const QPointer<QTcpSocket> sock(socket);
    const AccessPrincipal admin = ctx.who;
    const QString ip = ctx.ip;

    // now: the page counts "seen 2 h ago" from it, not from a clock of its
    // own that may be off.
    auto listJson = [this]() {
        return QJsonObject{{"users", sharedUsersJson()},
                           {"now", QDateTime::currentDateTimeUtc().toString(Qt::ISODate)}};
    };
    // The last enabled admin cannot be demoted, disabled or removed: that
    // would leave the station with nobody to let anyone in but the console.
    auto lastAdmin = [this](const QString &id) {
        bool found = false;
        const AccessUser u = access_->user(id, &found);
        if (!found || u.role != Access::Role::Admin || u.disabled) return false;
        int admins = 0;
        const QList<AccessUser> all = access_->users();
        for (const AccessUser &x : all)
            if (x.role == Access::Role::Admin && !x.disabled) admins++;
        return admins <= 1;
    };

    if (targetId.isEmpty() && method == "GET") {
        sendRestResponse(socket, 200, listJson());
        return;
    }

    // The list as a file: every account with its password hash, so they log
    // in on the station that imports it.  Sessions and API tokens stay here.
    if (targetId == "export" && method == "GET") {
        access_->audit("users-export", AccessControl::who(admin.name, ip), QString("%1 accounts").arg(access_->userCount()));
        sendRestResponse(socket, 200, access_->exportUsers());
        return;
    }
    // {users: [...]}: an export, or a list written by hand with a plain
    // "password" per entry.  Accounts are only ever added: a name that
    // exists is skipped and reported, never replaced.
    if (targetId == "import" && method == "POST") {
        const QJsonArray list = in.value("users").toArray();
        if (list.isEmpty()) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "no users in the file"}});
            return;
        }
        if (list.size() > AccessControl::kMaxImport) {
            sendRestResponse(socket, 400, QJsonObject{{"error", QString("at most %1 accounts at a time").arg(AccessControl::kMaxImport)}});
            return;
        }
        if (pwBusy(socket)) return;
        struct ImportRun { QJsonArray list; int next = 0; QJsonArray added; QJsonArray skipped; };
        auto run = std::make_shared<ImportRun>();
        run->list = list;
        auto step = std::make_shared<std::function<void()>>();
        *step = [this, sock, admin, ip, run, step]() {
            while (sock && access_ && run->next < run->list.size()) {
                const QJsonObject e = run->list.at(run->next++).toObject();
                const QString name = e.value("username").toString(e.value("name").toString()).trimmed();
                auto skip = [&](const QString &why) { run->skipped.append(QJsonObject{{"username", name}, {"reason", why}}); };
                auto add = [this, run, e, name](const QString &hash) {
                    QString err;
                    if (access_->importUser(e, hash, &err).isEmpty())
                        run->skipped.append(QJsonObject{{"username", name}, {"reason", err}});
                    else
                        run->added.append(name);
                };
                QString err;
                bool taken = false;
                access_->userByName(name, &taken);
                if (!AccessControl::nameAllowed(name, &err)) { skip(err); continue; }
                if (taken) { skip(QStringLiteral("that user name is taken")); continue; }
                const QString hash = e.value("passwordHash").toString();
                if (AccessControl::validPasswordHash(hash)) { add(hash); continue; }
                const QString password = e.value("password").toString();
                if (password.isEmpty()) { skip(QStringLiteral("no password")); continue; }
                if (!AccessControl::validPassword(password, &err)) { skip(err); continue; }
                // A plain password is hashed off this thread, one at a time.
                hashPasswordAsync(password, [this, add, step](const QString &h) {
                    if (access_) add(h);   // an empty hash (no thread to be had) is skipped as "no password"
                    const std::function<void()> next = *step;   // a copy: the run clears *step at its end
                    if (next) next();
                });
                return;
            }
            *step = nullptr;   // breaks the step -> lambda -> step cycle; we run from a copy
            if (!access_) return;
            access_->audit("users-import", AccessControl::who(admin.name, ip),
                           QString("%1 added, %2 skipped").arg(run->added.size()).arg(run->skipped.size()));
            updateSharedStats();
            if (!sock) return;
            sendRestResponse(sock, 200, QJsonObject{{"added", run->added}, {"skipped", run->skipped}, {"users", sharedUsersJson()}});
        };
        const std::function<void()> first = *step;
        first();
        return;
    }

    if (targetId.isEmpty() && method == "POST") {
        const QString name = in.value("username").toString().trimmed();
        const QString password = in.value("password").toString();
        const Access::Role role = Access::roleFromName(in.value("role").toString());
        const QString callsign = in.value("callsign").toString();
        const QString notes = in.value("notes").toString();
        QString err;
        if (!AccessControl::nameAllowed(name, &err) || !AccessControl::validPassword(password, &err)) {
            sendRestResponse(socket, 400, QJsonObject{{"error", err}});
            return;
        }
        if (role == Access::Role::None) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "role: listen, control, operate or admin"}});
            return;
        }
        if (!AccessControl::validCallsign(callsign)) {
            sendRestResponse(socket, 400, QJsonObject{{"error", "callsign: letters, digits and '/' only"}});
            return;
        }
        bool taken = false;
        access_->userByName(name, &taken);
        if (taken) {
            sendRestResponse(socket, 409, QJsonObject{{"error", "that user name is taken"}});
            return;
        }
        if (pwBusy(socket)) return;
        hashPasswordAsync(password, [this, sock, admin, ip, name, role, callsign, notes](const QString &hash) {
            if (!sock || !access_) return;
            if (hash.isEmpty()) {
                sendRestResponse(sock, 503, QJsonObject{{"error", "busy, try again in a moment"}}, "Retry-After: 3\r\n");
                return;
            }
            QString err;
            const QString id = access_->addUser(name, hash, role, callsign, &err);
            if (id.isEmpty()) {
                sendRestResponse(sock, 400, QJsonObject{{"error", err}});
                return;
            }
            if (!notes.trimmed().isEmpty()) access_->setNotes(id, notes);
            access_->audit("user-created", AccessControl::who(admin.name, ip), name + " " + Access::roleName(role));
            updateSharedStats();
            sendRestResponse(sock, 201, QJsonObject{{"user", access_->user(id).toJson(false)}});
        });
        return;
    }

    bool found = false;
    const AccessUser target = access_->user(targetId, &found);
    if (!found) {
        sendRestResponse(socket, 404, QJsonObject{{"error", "no such user"}});
        return;
    }

    if (method == "PUT" || method == "PATCH") {
        // Everything is checked before anything is changed.  It used to be
        // applied a field at a time: {"role":"listen","callsign":"??"} was
        // answered 400 with the role already saved, no audit line for it
        // and the member's open page still at the old level (2026-11-21).
        // A value of the wrong type is an error, not false or zero:
        // {"disabled":"true"} re-enabled a disabled account.
        const auto bad = [&](int code, const QString &why) { sendRestResponse(socket, code, QJsonObject{{"error", why}}); };
        const bool hasRole = in.contains("role"), hasCall = in.contains("callsign"), hasOnAir = in.contains("onAir");
        const bool hasNotes = in.contains("notes"), hasDisabled = in.contains("disabled"), hasPassword = in.contains("password");
        Access::Role role = target.role;
        if (hasRole) {
            role = Access::roleFromName(in.value("role").toString());
            if (role == Access::Role::None) { bad(400, "role: listen, control, operate or admin"); return; }
            if (role != Access::Role::Admin && lastAdmin(targetId)) { bad(409, "that is the last admin"); return; }
        }
        QString callsign = target.callsign;
        if (hasCall) {
            if (!in.value("callsign").isString() || !AccessControl::validCallsign(in.value("callsign").toString())) {
                bad(400, "callsign: letters, digits and '/' only");
                return;
            }
            callsign = AccessControl::normalizeCallsign(in.value("callsign").toString());
        }
        if (hasOnAir) {
            const QString v = in.value("onAir").toString();
            if (v != QLatin1String("station") && v != QLatin1String("own")) { bad(400, "onAir: station or own"); return; }
            if (v == QLatin1String("own") && callsign.isEmpty()) { bad(400, "onAir own needs a callsign on the account"); return; }
        }
        if (hasNotes && !in.value("notes").isString()) { bad(400, "notes: text"); return; }
        if (hasDisabled) {
            if (!in.value("disabled").isBool()) { bad(400, "disabled: true or false"); return; }
            if (in.value("disabled").toBool() && lastAdmin(targetId)) { bad(409, "that is the last admin"); return; }
        }
        if (in.contains("kick") && !in.value("kick").isBool()) { bad(400, "kick: true or false"); return; }
        const QString password = in.value("password").toString();
        if (hasPassword) {
            QString err;
            if (!in.value("password").isString() || !AccessControl::validPassword(password, &err)) {
                bad(400, err.isEmpty() ? QStringLiteral("password: at least 8 characters") : err);
                return;
            }
            if (pwBusy(socket)) return;
        }

        QStringList changes;
        if (hasRole) {
            access_->setRole(targetId, role);
            changes << "role=" + Access::roleName(role);
        }
        if (hasCall) {
            access_->setCallsign(targetId, callsign);
            changes << "callsign=" + callsign;
        }
        if (hasOnAir) {
            access_->setOnAir(targetId, in.value("onAir").toString());
            changes << "onair=" + in.value("onAir").toString();
        }
        if (hasRole || hasCall || hasOnAir) refreshUserClients(targetId);
        if (hasNotes) {
            // What the note says stays out of the audit log: it is about a person.
            access_->setNotes(targetId, in.value("notes").toString());
            changes << "notes";
        }
        if (hasDisabled) {
            const bool disabled = in.value("disabled").toBool();
            access_->setDisabled(targetId, disabled);
            if (disabled) closeUserClients(targetId, "account disabled");
            changes << (disabled ? "disabled" : "enabled");
        }
        if (in.value("kick").toBool()) {
            access_->logoutUser(targetId);
            closeUserClients(targetId, "logged out by an admin");
            changes << "kicked";
        }
        // What is done is in the audit log now, password or not: it used to
        // be written when the hash came back, and not at all if the admin's
        // connection had gone by then.
        if (!changes.isEmpty())
            access_->audit("user-updated", AccessControl::who(admin.name, ip), target.name + " " + changes.join(' '));
        updateSharedStats();
        if (hasPassword) {
            hashPasswordAsync(password, [this, sock, admin, ip, targetId, target](const QString &hash) {
                if (!access_) return;
                bool still = false;
                access_->user(targetId, &still);
                if (hash.isEmpty() || !still) {
                    if (sock) sendRestResponse(sock, still ? 503 : 404, QJsonObject{{"error", still ? "busy, try again in a moment" : "no such user"}});
                    return;
                }
                access_->setPasswordHash(targetId, hash);
                // A password set by an admin ends the account's sessions and
                // its API tokens: the person who had them may not be the
                // person who has it now.
                access_->logoutUser(targetId);
                access_->clearTokens(targetId);
                closeUserClients(targetId, "password changed");
                access_->audit("user-updated", AccessControl::who(admin.name, ip), target.name + " password");
                updateSharedStats();
                if (sock) sendRestResponse(sock, 200, QJsonObject{{"user", access_->user(targetId).toJson(false)}});
            });
            return;
        }
        sendRestResponse(socket, 200, QJsonObject{{"user", access_->user(targetId).toJson(false)}});
        return;
    }

    if (method == "DELETE") {
        if (targetId == admin.userId) {
            sendRestResponse(socket, 409, QJsonObject{{"error", "you cannot remove yourself"}});
            return;
        }
        if (lastAdmin(targetId)) {
            sendRestResponse(socket, 409, QJsonObject{{"error", "that is the last admin"}});
            return;
        }
        closeUserClients(targetId, "account removed");
        access_->removeUser(targetId);
        if (reservations_ && reservations_->removeUser(targetId)) broadcastSeat();
        access_->audit("user-removed", AccessControl::who(admin.name, ip), target.name);
        updateSharedStats();
        sendRestResponse(socket, 200, listJson());
        return;
    }

    sendRestResponse(socket, 405, QJsonObject{{"error", "Method not allowed"}});
}
