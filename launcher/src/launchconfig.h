#ifndef LAUNCHCONFIG_H
#define LAUNCHCONFIG_H

// What the launcher form collects, and the one place the wfweb command line
// is composed from it. The launcher never edits the server's settings: every
// field becomes a CLI flag on each start (the server does not persist CLI
// overrides, see applyCLIOverrides in src/servermain.cpp), so an existing
// user's server settings are left exactly as they were.
//
// Qt5Core only, no Q_OBJECT: tests/launcher_test.cpp links this file through
// tests/test_cpp_units.py with nothing but Qt5Core.

#include <QString>
#include <QStringList>

class QSettings;

struct LaunchConfig {
    enum Transport { Usb = 0, Lan = 1 };
    enum Manufacturer { Icom = 0, Kenwood = 1, Yaesu = 2 };
    // An option the server's settings may also set: leave it to them, or
    // force it on / off from here.
    enum Tri { FromSettings = 0, On = 1, Off = 2 };

    static const int defaultRigCtlPort = 4532;

    static const int defaultWebPort = 8080;

    Transport transport = Usb;

    // USB
    QString serialPort;          // "COM5"; empty = server default ("auto")
    Manufacturer manufacturer = Icom;
    QString civAddress;          // "0x94" or "148"; empty = rig default
    QString audioDevice;         // Qt Multimedia device name; empty = server default

    // LAN (Icom only)
    QString lanHost;
    QString lanUser;
    QString lanPassword;
    bool noAutoConnect = false;  // --no-autoconnect (LAN only)
    int lanControlPort = 0;      // --lan-control; 0 = the server's (50001)
    int lanSerialPort = 0;       // --lan-serial;  0 = the server's (50002)
    int lanAudioPort = 0;        // --lan-audio;   0 = the server's (50003)

    int audioSystem = -1;        // --audio-system 0 Qt, 1 PortAudio, 2 RtAudio; -1 = the server's

    // Server
    int webPort = defaultWebPort;
    QString nameTag;             // -n
    QString settingsFile;        // -s, absolute; empty = server default location
    bool debugLog = false;       // -d
    QString extraArguments;      // appended verbatim, split like a shell would

    // HTTPS certificate (both or neither)
    QString certFile;            // --cert
    QString keyFile;             // --key

    // rigctld
    Tri rigCtl = FromSettings;   // On: --rigctld-port, Off: --no-rigctld
    int rigCtlPort = defaultRigCtlPort;
    bool rigCtlBindAll = false;  // --rigctld-bind-all (not with Off)

    // Where the server keeps things; empty = its data directory
    QString logbookFile;         // --logbook
    QString sstvDir;             // --sstv-dir
    QString contestDir;          // --contest-dir

    // Shared Station
    bool shared = false;         // --shared
    QString sharedDir;           // --shared-dir
    QString trustProxy;          // --trust-proxy
    // --shared-reset-admin for the next start only: never saved or loaded.
    bool sharedResetAdminOnce = false;

    // Remote logger (WSJT-X UDP protocol)
    Tri remoteLog = FromSettings; // On: --remote-log, Off: --no-remote-log
    QString remoteLogTarget;      // host[:port]
    bool remoteLogDecodes = false; // --remote-log-decodes (with On)

    // Launcher behaviour
    bool startServerOnOpen = false;
    bool openBrowserOnStart = true;

    // The wfweb command line for this configuration. logFile is the absolute
    // path the launcher tails, passed as -l on every start.
    QStringList toArguments(const QString &logFile) const;

    // Arguments as one line for the log pane and the options preview:
    // quoted where they hold a space, the LAN password masked.
    static QString displayLine(const QStringList &args);

    // What keeps this configuration from being started, in words for the
    // user; empty when it can be.
    QStringList problems() const;
    // The part of problems() that the server options (everything outside
    // the main window's rig connection) are responsible for.
    QStringList optionProblems() const;

    // The options set beyond the main window's own fields, a few words each
    // ("rigctld on 4532", "Shared Station"), for its summary line.
    QStringList optionSummary() const;

    // The server options back at their defaults; the rig connection, web
    // port, name tag and the launcher's own behaviour are kept.
    void resetServerOptions();

    // Plain-HTTP REST URLs to probe for readiness, most likely first: the
    // REST port next to HTTPS (webPort+1), then the web port itself, which is
    // where REST lives when the server fell back to plain HTTP.
    QStringList restProbeUrls() const;

    // The address to open in the browser once the server listens.
    QString webUrl(bool https) const;

    void load(const QSettings &s);
    void save(QSettings &s) const;
};

#endif // LAUNCHCONFIG_H
