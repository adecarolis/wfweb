#include "launchconfig.h"

#include <QProcess>
#include <QSettings>

QStringList LaunchConfig::toArguments(const QString &logFile) const
{
    QStringList args;
    // A pipe on stdin already disables the status page; the flag makes the
    // behaviour independent of how the handles were inherited.
    args << "--no-tui";
    // -d takes the next argument as its file unless that starts with a
    // dash, so it goes ahead of -l and never last before a path.
    if (debugLog) args << "-d";
    args << "-l" << logFile;

    if (transport == Lan) {
        args << "--lan" << lanHost.trimmed();
        if (!lanUser.isEmpty()) args << "--lan-user" << lanUser;
        if (!lanPassword.isEmpty()) args << "--lan-pass" << lanPassword;
        if (noAutoConnect) args << "--no-autoconnect";
        if (lanControlPort > 0) args << "--lan-control" << QString::number(lanControlPort);
        if (lanSerialPort > 0) args << "--lan-serial" << QString::number(lanSerialPort);
        if (lanAudioPort > 0) args << "--lan-audio" << QString::number(lanAudioPort);
    } else {
        // Nothing for the serial port when empty: the server's own "auto"
        // looks for an Icom by USB serial number.
        if (!serialPort.isEmpty()) args << "--serial-port" << serialPort;
        if (manufacturer != Icom) args << "--manufacturer" << QString::number(int(manufacturer));
        if (!civAddress.trimmed().isEmpty()) args << "--civ" << civAddress.trimmed();
        if (!audioDevice.isEmpty()) args << "--audio-device" << audioDevice;
    }

    if (webPort > 0 && webPort != defaultWebPort) args << "-p" << QString::number(webPort);
    if (!nameTag.trimmed().isEmpty()) args << "-n" << nameTag.trimmed();
    if (!settingsFile.isEmpty()) args << "-s" << settingsFile;
    if (audioSystem >= 0 && audioSystem <= 2) args << "--audio-system" << QString::number(audioSystem);

    if (!certFile.isEmpty() && !keyFile.isEmpty())
        args << "--cert" << certFile << "--key" << keyFile;

    if (rigCtl == On) args << "--rigctld-port" << QString::number(rigCtlPort);
    else if (rigCtl == Off) args << "--no-rigctld";
    if (rigCtlBindAll && rigCtl != Off) args << "--rigctld-bind-all";

    if (!logbookFile.isEmpty()) args << "--logbook" << logbookFile;
    if (!sstvDir.isEmpty()) args << "--sstv-dir" << sstvDir;
    if (!contestDir.isEmpty()) args << "--contest-dir" << contestDir;

    if (shared) {
        args << "--shared";
        if (!sharedDir.isEmpty()) args << "--shared-dir" << sharedDir;
        if (!trustProxy.trimmed().isEmpty()) args << "--trust-proxy" << trustProxy.trimmed();
        if (sharedResetAdminOnce) args << "--shared-reset-admin";
    }

    if (remoteLog == On) {
        args << "--remote-log" << remoteLogTarget.trimmed();
        if (remoteLogDecodes) args << "--remote-log-decodes";
    } else if (remoteLog == Off) {
        args << "--no-remote-log";
    }

    args << QProcess::splitCommand(extraArguments);
    return args;
}

QString LaunchConfig::displayLine(const QStringList &args)
{
    QStringList parts;
    bool password = false;
    for (const QString &arg : args) {
        QString shown = password ? QStringLiteral("****") : arg;
        if (shown.contains(' ') || shown.isEmpty())
            shown = '"' + shown + '"';
        parts << shown;
        password = (arg == "--lan-pass");
    }
    return parts.join(' ');
}

QStringList LaunchConfig::problems() const
{
    QStringList out;
    if (transport == Lan && lanHost.trimmed().isEmpty())
        out << "Enter the radio's LAN address.";
    return out + optionProblems();
}

QStringList LaunchConfig::optionProblems() const
{
    QStringList out;
    if (certFile.isEmpty() != keyFile.isEmpty())
        out << "The HTTPS certificate needs both files: the certificate and its private key.";
    if (rigCtl == On && (rigCtlPort < 1 || rigCtlPort > 65535))
        out << "The rigctld port must be between 1 and 65535.";
    if (rigCtl == On && (rigCtlPort == webPort || rigCtlPort == webPort + 1))
        out << QString("rigctld cannot use port %1: the web server has it.").arg(rigCtlPort);
    if (remoteLog == On && remoteLogTarget.trimmed().isEmpty())
        out << "Remote logging is on but has no address (host or host:port).";
    return out;
}

QStringList LaunchConfig::optionSummary() const
{
    QStringList out;
    if (!settingsFile.isEmpty()) out << "own settings file";
    if (shared) out << "Shared Station";
    if (rigCtl == On)
        out << QString("rigctld on %1%2").arg(rigCtlPort).arg(rigCtlBindAll ? " (all interfaces)" : "");
    else if (rigCtl == Off)
        out << "rigctld off";
    else if (rigCtlBindAll)
        out << "rigctld on all interfaces";
    if (remoteLog == On) out << QString("remote log to %1").arg(remoteLogTarget.trimmed());
    else if (remoteLog == Off) out << "remote log off";
    if (!certFile.isEmpty() && !keyFile.isEmpty()) out << "own certificate";
    if (!logbookFile.isEmpty() || !sstvDir.isEmpty() || !contestDir.isEmpty()) out << "own data folders";
    if (audioSystem >= 0 && audioSystem <= 2) out << "audio system";
    if (transport == Lan && (lanControlPort > 0 || lanSerialPort > 0 || lanAudioPort > 0)) out << "LAN ports";
    if (debugLog) out << "debug log";
    if (!extraArguments.trimmed().isEmpty()) out << "extra arguments";
    return out;
}

void LaunchConfig::resetServerOptions()
{
    LaunchConfig d;
    lanControlPort = d.lanControlPort;
    lanSerialPort = d.lanSerialPort;
    lanAudioPort = d.lanAudioPort;
    audioSystem = d.audioSystem;
    settingsFile = d.settingsFile;
    debugLog = d.debugLog;
    extraArguments = d.extraArguments;
    certFile = d.certFile;
    keyFile = d.keyFile;
    rigCtl = d.rigCtl;
    rigCtlPort = d.rigCtlPort;
    rigCtlBindAll = d.rigCtlBindAll;
    logbookFile = d.logbookFile;
    sstvDir = d.sstvDir;
    contestDir = d.contestDir;
    shared = d.shared;
    sharedDir = d.sharedDir;
    trustProxy = d.trustProxy;
    sharedResetAdminOnce = d.sharedResetAdminOnce;
    remoteLog = d.remoteLog;
    remoteLogTarget = d.remoteLogTarget;
    remoteLogDecodes = d.remoteLogDecodes;
}

QStringList LaunchConfig::restProbeUrls() const
{
    return QStringList{
        QString("http://127.0.0.1:%1/api/v1/radio/info").arg(webPort + 1),
        QString("http://127.0.0.1:%1/api/v1/radio/info").arg(webPort),
    };
}

QString LaunchConfig::webUrl(bool https) const
{
    return QString("%1://localhost:%2/").arg(https ? "https" : "http").arg(webPort);
}

namespace {
LaunchConfig::Tri triOf(int v)
{
    return v == LaunchConfig::On ? LaunchConfig::On
         : v == LaunchConfig::Off ? LaunchConfig::Off : LaunchConfig::FromSettings;
}
int portOf(const QVariant &v, int fallback)
{
    const int port = v.toInt();
    return (port >= 1 && port <= 65535) ? port : fallback;
}
}

void LaunchConfig::load(const QSettings &s)
{
    transport = s.value("transport", int(Usb)).toInt() == int(Lan) ? Lan : Usb;
    serialPort = s.value("serialPort").toString();
    int man = s.value("manufacturer", int(Icom)).toInt();
    manufacturer = (man == Kenwood) ? Kenwood : (man == Yaesu) ? Yaesu : Icom;
    civAddress = s.value("civAddress").toString();
    audioDevice = s.value("audioDevice").toString();
    lanHost = s.value("lanHost").toString();
    lanUser = s.value("lanUser").toString();
    lanPassword = s.value("lanPassword").toString();
    noAutoConnect = s.value("noAutoConnect", false).toBool();
    webPort = s.value("webPort", defaultWebPort).toInt();
    if (webPort <= 0 || webPort > 65535) webPort = defaultWebPort;
    nameTag = s.value("nameTag").toString();
    settingsFile = s.value("settingsFile").toString();
    extraArguments = s.value("extraArguments").toString();
    lanControlPort = portOf(s.value("lanControlPort"), 0);
    lanSerialPort = portOf(s.value("lanSerialPort"), 0);
    lanAudioPort = portOf(s.value("lanAudioPort"), 0);
    audioSystem = s.value("audioSystem", -1).toInt();
    if (audioSystem < 0 || audioSystem > 2) audioSystem = -1;
    debugLog = s.value("debugLog", false).toBool();
    certFile = s.value("certFile").toString();
    keyFile = s.value("keyFile").toString();
    rigCtl = triOf(s.value("rigCtl", int(FromSettings)).toInt());
    rigCtlPort = portOf(s.value("rigCtlPort"), defaultRigCtlPort);
    rigCtlBindAll = s.value("rigCtlBindAll", false).toBool();
    logbookFile = s.value("logbookFile").toString();
    sstvDir = s.value("sstvDir").toString();
    contestDir = s.value("contestDir").toString();
    shared = s.value("shared", false).toBool();
    sharedDir = s.value("sharedDir").toString();
    trustProxy = s.value("trustProxy").toString();
    sharedResetAdminOnce = false;
    remoteLog = triOf(s.value("remoteLog", int(FromSettings)).toInt());
    remoteLogTarget = s.value("remoteLogTarget").toString();
    remoteLogDecodes = s.value("remoteLogDecodes", false).toBool();
    startServerOnOpen = s.value("startServerOnOpen", false).toBool();
    openBrowserOnStart = s.value("openBrowserOnStart", true).toBool();
}

void LaunchConfig::save(QSettings &s) const
{
    s.setValue("transport", int(transport));
    s.setValue("serialPort", serialPort);
    s.setValue("manufacturer", int(manufacturer));
    s.setValue("civAddress", civAddress);
    s.setValue("audioDevice", audioDevice);
    s.setValue("lanHost", lanHost);
    s.setValue("lanUser", lanUser);
    s.setValue("lanPassword", lanPassword);
    s.setValue("noAutoConnect", noAutoConnect);
    s.setValue("webPort", webPort);
    s.setValue("nameTag", nameTag);
    s.setValue("settingsFile", settingsFile);
    s.setValue("extraArguments", extraArguments);
    s.setValue("lanControlPort", lanControlPort);
    s.setValue("lanSerialPort", lanSerialPort);
    s.setValue("lanAudioPort", lanAudioPort);
    s.setValue("audioSystem", audioSystem);
    s.setValue("debugLog", debugLog);
    s.setValue("certFile", certFile);
    s.setValue("keyFile", keyFile);
    s.setValue("rigCtl", int(rigCtl));
    s.setValue("rigCtlPort", rigCtlPort);
    s.setValue("rigCtlBindAll", rigCtlBindAll);
    s.setValue("logbookFile", logbookFile);
    s.setValue("sstvDir", sstvDir);
    s.setValue("contestDir", contestDir);
    s.setValue("shared", shared);
    s.setValue("sharedDir", sharedDir);
    s.setValue("trustProxy", trustProxy);
    s.setValue("remoteLog", int(remoteLog));
    s.setValue("remoteLogTarget", remoteLogTarget);
    s.setValue("remoteLogDecodes", remoteLogDecodes);
    s.setValue("startServerOnOpen", startServerOnOpen);
    s.setValue("openBrowserOnStart", openBrowserOnStart);
}
