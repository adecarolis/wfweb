// Unit test for the Windows launcher's pure helpers (launcher/src):
// LaunchConfig::toArguments() must produce exactly the wfweb command line a
// user would type, and LogParser must recognise the strings the server
// really logs. Built and run by tests/test_cpp_units.py (Qt5Core only).
#include "../launcher/src/launchconfig.h"
#include "../launcher/src/logparser.h"
#include "../launcher/src/portowner.h"

#include <QDebug>
#include <QDir>
#include <QFile>
#include <QSettings>
#include <cstdlib>

namespace {
void require(bool condition, const char *message)
{
    if (!condition) { qCritical() << "FAIL:" << message; ::exit(1); }
}

int indexOfFlag(const QStringList &args, const QString &flag)
{
    return args.indexOf(flag);
}

// The value following a flag, or an empty string when the flag is absent.
QString valueOf(const QStringList &args, const QString &flag)
{
    const int i = indexOfFlag(args, flag);
    return (i >= 0 && i + 1 < args.size()) ? args.at(i + 1) : QString();
}

LogEvent classified(const char *message)
{
    return LogParser::classify(QString::fromUtf8(message));
}
}

int main()
{
    const QString log = "C:/Users/me/AppData/Local/wfweb/launcher/wfweb-server.log";

    // --- toArguments -----------------------------------------------------

    // USB with everything at its default: only the launcher's own flags.
    {
        LaunchConfig c;
        const QStringList args = c.toArguments(log);
        require(args == QStringList{"--no-tui", "-l", log},
                "USB/auto with defaults adds nothing beyond --no-tui and -l");
    }

    // USB with an explicit port, manufacturer, CI-V address and audio device.
    {
        LaunchConfig c;
        c.serialPort = "COM7";
        c.manufacturer = LaunchConfig::Kenwood;
        c.civAddress = " 0x94 ";
        c.audioDevice = "USB Audio CODEC";
        const QStringList args = c.toArguments(log);
        require(valueOf(args, "--serial-port") == "COM7", "--serial-port carries the port");
        require(valueOf(args, "--manufacturer") == "1", "Kenwood is manufacturer 1");
        require(valueOf(args, "--civ") == "0x94", "--civ is trimmed");
        require(valueOf(args, "--audio-device") == "USB Audio CODEC", "device name stays one argument");
        require(indexOfFlag(args, "--lan") < 0, "no LAN flags in USB mode");
        require(indexOfFlag(args, "-p") < 0, "default web port needs no -p");
    }

    // Icom is the server default: no --manufacturer.
    {
        LaunchConfig c;
        c.manufacturer = LaunchConfig::Icom;
        require(indexOfFlag(c.toArguments(log), "--manufacturer") < 0, "Icom adds no --manufacturer");
    }

    // LAN: host and credentials, and the USB fields are ignored even if set.
    {
        LaunchConfig c;
        c.transport = LaunchConfig::Lan;
        c.lanHost = "192.168.1.50 ";
        c.lanUser = "alain";
        c.lanPassword = "secret";
        c.noAutoConnect = true;
        c.serialPort = "COM7";
        c.audioDevice = "USB Audio CODEC";
        const QStringList args = c.toArguments(log);
        require(valueOf(args, "--lan") == "192.168.1.50", "--lan carries the trimmed host");
        require(valueOf(args, "--lan-user") == "alain", "--lan-user");
        require(valueOf(args, "--lan-pass") == "secret", "--lan-pass");
        require(indexOfFlag(args, "--no-autoconnect") >= 0, "--no-autoconnect in LAN mode");
        require(indexOfFlag(args, "--serial-port") < 0, "no serial flag in LAN mode");
        require(indexOfFlag(args, "--audio-device") < 0, "no audio flag in LAN mode");
    }

    // --no-autoconnect is LAN only.
    {
        LaunchConfig c;
        c.noAutoConnect = true;
        require(indexOfFlag(c.toArguments(log), "--no-autoconnect") < 0, "--no-autoconnect ignored for USB");
    }

    // Server fields and extra arguments.
    {
        LaunchConfig c;
        c.webPort = 8090;
        c.nameTag = "Shack";
        c.settingsFile = "C:/Users/me/wfweb/contest.ini";
        c.extraArguments = "--rigctld-port 4532 --remote-log \"127.0.0.1:2237\"";
        const QStringList args = c.toArguments(log);
        require(valueOf(args, "-p") == "8090", "-p for a non-default port");
        require(valueOf(args, "-n") == "Shack", "-n carries the name tag");
        require(valueOf(args, "-s") == "C:/Users/me/wfweb/contest.ini", "-s carries the settings file");
        require(valueOf(args, "--rigctld-port") == "4532", "extra arguments are appended");
        require(valueOf(args, "--remote-log") == "127.0.0.1:2237", "quoted extra arguments are unquoted");
        require(args.last() == "127.0.0.1:2237", "extra arguments come last");
    }

    // Server options: nothing set, nothing added.
    {
        LaunchConfig c;
        require(c.problems().isEmpty(), "the defaults can be started");
        require(c.optionSummary().isEmpty(), "the defaults have no option summary");
    }

    // -d never swallows a path: it sits ahead of -l.
    {
        LaunchConfig c;
        c.debugLog = true;
        const QStringList args = c.toArguments(log);
        const int d = indexOfFlag(args, "-d");
        require(d >= 0 && args.value(d + 1) == "-l", "-d is followed by -l, not by a file name");
        require(valueOf(args, "-l") == log, "-l still carries the log file with -d");
    }

    // rigctld: left to the settings, on with a port, off.
    {
        LaunchConfig c;
        c.rigCtlBindAll = true;
        QStringList args = c.toArguments(log);
        require(indexOfFlag(args, "--rigctld-port") < 0 && indexOfFlag(args, "--no-rigctld") < 0,
                "rigctld left to the settings adds neither flag");
        require(indexOfFlag(args, "--rigctld-bind-all") >= 0, "bind-all goes with the settings' rigctld");

        c.rigCtl = LaunchConfig::On;
        c.rigCtlPort = 4533;
        args = c.toArguments(log);
        require(valueOf(args, "--rigctld-port") == "4533", "--rigctld-port carries the port");
        require(c.optionSummary().join(',').contains("rigctld on 4533"), "summary names the rigctld port");

        c.rigCtl = LaunchConfig::Off;
        args = c.toArguments(log);
        require(indexOfFlag(args, "--no-rigctld") >= 0, "--no-rigctld when off");
        require(indexOfFlag(args, "--rigctld-port") < 0, "no port when off");
        require(indexOfFlag(args, "--rigctld-bind-all") < 0, "no bind-all when off");

        c.rigCtl = LaunchConfig::On;
        c.rigCtlPort = 8081;
        require(!c.problems().isEmpty(), "rigctld on the REST port is refused");
        c.rigCtlPort = 8080;
        require(!c.problems().isEmpty(), "rigctld on the web port is refused");
    }

    // Remote logger.
    {
        LaunchConfig c;
        c.remoteLogDecodes = true;
        require(indexOfFlag(c.toArguments(log), "--remote-log-decodes") < 0,
                "decodes are not forwarded unless remote logging is on from here");
        c.remoteLog = LaunchConfig::On;
        require(!c.problems().isEmpty(), "remote logging on without an address is refused");
        c.remoteLogTarget = " 127.0.0.1:2237 ";
        require(c.problems().isEmpty(), "with an address it can start");
        QStringList args = c.toArguments(log);
        require(valueOf(args, "--remote-log") == "127.0.0.1:2237", "--remote-log carries the trimmed target");
        require(indexOfFlag(args, "--remote-log-decodes") >= 0, "--remote-log-decodes with it");
        c.remoteLog = LaunchConfig::Off;
        args = c.toArguments(log);
        require(indexOfFlag(args, "--no-remote-log") >= 0 && indexOfFlag(args, "--remote-log") < 0,
                "--no-remote-log alone when off");
    }

    // Certificate: both files or neither.
    {
        LaunchConfig c;
        c.certFile = "C:/certs/shack.pem";
        require(!c.problems().isEmpty(), "a certificate without its key is refused");
        require(indexOfFlag(c.toArguments(log), "--cert") < 0, "half a pair adds no flag");
        c.keyFile = "C:/certs/shack.key";
        require(c.problems().isEmpty(), "the pair can start");
        const QStringList args = c.toArguments(log);
        require(valueOf(args, "--cert") == "C:/certs/shack.pem" && valueOf(args, "--key") == "C:/certs/shack.key",
                "--cert and --key carry the files");
    }

    // Data locations and the audio system.
    {
        LaunchConfig c;
        c.logbookFile = "D:/ham/log.adi";
        c.sstvDir = "D:/ham/sstv pictures";
        c.contestDir = "D:/ham/contests";
        c.audioSystem = 2;
        const QStringList args = c.toArguments(log);
        require(valueOf(args, "--logbook") == "D:/ham/log.adi", "--logbook");
        require(valueOf(args, "--sstv-dir") == "D:/ham/sstv pictures", "--sstv-dir stays one argument");
        require(valueOf(args, "--contest-dir") == "D:/ham/contests", "--contest-dir");
        require(valueOf(args, "--audio-system") == "2", "--audio-system");
        require(LaunchConfig::displayLine(args).contains("\"D:/ham/sstv pictures\""),
                "a path with a space is quoted in the shown command line");
    }

    // LAN ports only for a LAN rig, only when set.
    {
        LaunchConfig c;
        c.lanControlPort = 50011;
        c.lanAudioPort = 50013;
        require(indexOfFlag(c.toArguments(log), "--lan-control") < 0, "no LAN ports for a USB rig");
        c.transport = LaunchConfig::Lan;
        c.lanHost = "192.168.1.50";
        const QStringList args = c.toArguments(log);
        require(valueOf(args, "--lan-control") == "50011", "--lan-control");
        require(indexOfFlag(args, "--lan-serial") < 0, "an unset LAN port adds nothing");
        require(valueOf(args, "--lan-audio") == "50013", "--lan-audio");
    }

    // Shared Station; the admin reset is one start's and never saved.
    {
        LaunchConfig c;
        c.sharedDir = "D:/club/shared";
        c.trustProxy = "10.0.0.2";
        c.sharedResetAdminOnce = true;
        QStringList args = c.toArguments(log);
        require(indexOfFlag(args, "--shared-dir") < 0 && indexOfFlag(args, "--trust-proxy") < 0
                    && indexOfFlag(args, "--shared-reset-admin") < 0,
                "Shared Station's options add nothing while it is off");
        c.shared = true;
        args = c.toArguments(log);
        require(indexOfFlag(args, "--shared") >= 0, "--shared");
        require(valueOf(args, "--shared-dir") == "D:/club/shared", "--shared-dir");
        require(valueOf(args, "--trust-proxy") == "10.0.0.2", "--trust-proxy");
        require(indexOfFlag(args, "--shared-reset-admin") >= 0, "--shared-reset-admin for this start");

        const QString ini = QDir::temp().filePath("wfweb_launcher_test.ini");
        QFile::remove(ini);
        {
            QSettings out(ini, QSettings::IniFormat);
            c.rigCtl = LaunchConfig::On;
            c.rigCtlPort = 4540;
            c.remoteLog = LaunchConfig::Off;
            c.debugLog = true;
            c.save(out);
        }
        LaunchConfig back;
        {
            QSettings in(ini, QSettings::IniFormat);
            back.load(in);
        }
        QFile::remove(ini);
        require(back.shared && back.sharedDir == "D:/club/shared" && back.trustProxy == "10.0.0.2",
                "Shared Station survives save and load");
        require(back.rigCtl == LaunchConfig::On && back.rigCtlPort == 4540, "rigctld survives save and load");
        require(back.remoteLog == LaunchConfig::Off && back.debugLog, "remote log and debug survive save and load");
        require(!back.sharedResetAdminOnce, "the admin reset is not saved");

        back.resetServerOptions();
        require(back.optionSummary().isEmpty() && !back.shared, "reset puts the server options back");
    }

    // The LAN password is masked wherever a command line is shown.
    {
        const QString shown = LaunchConfig::displayLine({"--lan", "192.168.1.5", "--lan-pass", "top secret", "-p", "8090"});
        require(!shown.contains("secret") && shown.contains("--lan-pass **** -p"), "displayLine masks the password");
    }

    // Probe URLs and browser URL.
    {
        LaunchConfig c;
        require(c.restProbeUrls() == QStringList{"http://127.0.0.1:8081/api/v1/radio/info",
                                                 "http://127.0.0.1:8080/api/v1/radio/info"},
                "REST probe tries the HTTPS-companion port first, then the web port");
        require(c.webUrl(true) == "https://localhost:8080/", "https browser URL");
        require(c.webUrl(false) == "http://localhost:8080/", "http browser URL");
    }

    // --- LogParser::parse ------------------------------------------------

    {
        LogLine l;
        require(LogParser::parse("2026-10-13 12:01:03.123 INF default: Web HTTPS server listening on port 8080", l),
                "a log record parses");
        require(l.level == LogLine::Info, "INF is Info");
        require(l.category == "default", "category before the colon");
        require(l.message == "Web HTTPS server listening on port 8080", "message after the colon");
        require(l.timestamp.isValid() && l.timestamp.time().msec() == 123, "timestamp with milliseconds");

        require(LogParser::parse("2026-10-13 12:01:03.124 WRN system: Could not find an Icom serial port.", l),
                "warning record parses");
        require(l.level == LogLine::Warning && l.category == "system", "WRN system");

        require(!LogParser::parse("Operating System: Windows 11 Version 24H2", l), "a continuation line is not a record");
        require(!LogParser::parse("", l), "an empty line is not a record");
    }

    // --- LogParser::tidy / classify -------------------------------------

    require(LogParser::tidy("\"Have new rig ID: 0x94\"") == "Have new rig ID: 0x94", "tidy strips QDebug quotes");
    require(LogParser::tidy("Opened port:  \"COM4\"") == "Opened port: \"COM4\"", "tidy squeezes double spaces");

    {
        LogEvent e = classified("Web HTTPS server listening on port 8080");
        require(e.kind == LogEvent::WebListening && e.https && e.detail == "8080", "HTTPS listening");
        e = classified("Web HTTP server listening on port 8080");
        require(e.kind == LogEvent::WebListening && !e.https && e.detail == "8080", "HTTP listening");
        e = classified("Web plain HTTP REST server listening on port 8081 (use http:// on this port for scripts/microcontrollers)");
        require(e.kind == LogEvent::Plain, "the REST listening line is not the web listening line");
        e = classified("Web HTTPS server failed to listen on port 8080");
        require(e.kind == LogEvent::WebFailed && e.detail == "8080", "HTTPS bind failure");
        e = classified("Web plain HTTP REST server failed to listen on port 8081");
        require(e.kind == LogEvent::WebFailed && e.detail == "8081", "REST bind failure");
        e = classified("Web: SSL not supported on this system, using plain HTTP");
        require(e.kind == LogEvent::WebPlainHttp, "plain HTTP fallback");

        e = classified("Opened port:  \"COM4\"");
        require(e.kind == LogEvent::SerialOpened && e.detail == "COM4", "serial opened");
        e = classified("Could not open serial port  \"COM4\"  , please check Radio Access under Settings.");
        require(e.kind == LogEvent::SerialFailed && e.detail == "COM4", "serial open failure");
        e = classified("Icom Serial Port found:  \"COM4\" S/N \"IC-7300 03001234\"");
        require(e.kind == LogEvent::SerialAutoDetected && e.detail == "COM4 (IC-7300 03001234)", "serial auto-detect");
        e = classified("Could not find an Icom serial port. Falling back to OS default. Use --serial-port to specify, or modify preferences.");
        require(e.kind == LogEvent::SerialFallback, "serial fallback");

        e = classified("\"Loading Rig: IC-7300 version 2.00 from C:/wfweb/rigs/IC-7300.rig\"");
        require(e.kind == LogEvent::RigModel && e.detail == "IC-7300", "rig model from the quoted Loading Rig line");
        e = classified("\"Loading Rig: IC-9700 version 1.10 from /usr/share/wfview/rigs/IC-9700.rig\"");
        require(e.detail == "IC-9700", "rig model with a different name");

        e = classified("icomUdpHandler : Invalid Username/Password");
        require(e.kind == LogEvent::LanLoginFailed, "LAN login failure");
        e = classified("icomUdpHandler : Radio not responding.");
        require(e.kind == LogEvent::LanFailed && e.detail == "radio not responding", "LAN not responding");
        e = classified("icomUdpHandler : Connection failed, wait a few minutes or reboot the radio.");
        require(e.kind == LogEvent::LanFailed, "LAN connection failed");
        e = classified("icomUdpHandler : Got radio disconnected.");
        require(e.kind == LogEvent::LanFailed, "LAN disconnected");

        e = classified("Web: No rig audio device found for direct capture");
        require(e.kind == LogEvent::AudioWarning, "audio warning (web capture)");
        e = classified("No local audio devices found for \"IC-7300\" - skipping local audio setup (LAN audio unaffected)");
        require(e.kind == LogEvent::AudioWarning, "audio warning (no local devices)");

        e = classified("Shared: no admin account yet - open the web page and enter setup code K7QF-M2XP");
        require(e.kind == LogEvent::SetupCode && e.detail == "K7QF-M2XP" && !e.recovery, "first-admin setup code");
        e = classified("Shared: ADMIN RECOVERY - open the web page and enter setup code K7QF-M2XP with the account to reset (or a new admin name)");
        require(e.kind == LogEvent::SetupCode && e.detail == "K7QF-M2XP" && e.recovery, "admin recovery setup code");

        e = classified("Serial port overridden via CLI: \"COM4\"");
        require(e.kind == LogEvent::Note, "CLI override note");
        e = classified("Loading settings from: \"C:/Users/me/wfweb/contest.ini\"");
        require(e.kind == LogEvent::Note, "settings path note");

        e = classified("Auto Information enabled for meters");
        require(e.kind == LogEvent::Plain, "an unrelated line is plain");
        e = classified("\"wfweb version: 0.9.2 (Git:7b3b6a6 on Oct 13 2026 at 10:00:00 by build@wfweb.org)\\nOperating System: Windows 11\"");
        require(e.kind == LogEvent::Plain, "the version banner is plain");
    }

    // --- PortOwner::classify / masked ------------------------------------

    {
        const QString logPath = "C:/Users/me/AppData/Local/wfweb/launcher/wfweb-server.log";
        PortOwner o;
        o.image = "wfweb.exe";
        o.commandLine = "C:\\wfweb\\wfweb.exe --no-tui -l C:\\Users\\me\\AppData\\Local\\wfweb\\launcher\\wfweb-server.log "
                        "--lan 192.168.1.5 --lan-user u --lan-pass secret";
        o.classify(logPath);
        require(o.isWfweb, "wfweb.exe is wfweb");
        require(o.isLan, "a bare --lan is a LAN instance");
        require(o.fromLauncher, "the launcher's -l path is recognised across slash styles");
        const QString masked = PortOwner::masked(o.commandLine);
        require(!masked.contains("secret") && masked.contains("--lan-pass ****"), "the LAN password is masked");
        require(PortOwner::masked("wfweb --lan-pass \"two words\" -p 8090").contains("--lan-pass **** -p"),
                "a quoted password is masked whole");

        PortOwner console;
        console.image = "WFWEB.EXE";
        console.commandLine = "wfweb.exe --debug x.log --lan-user u";
        console.classify(logPath);
        require(console.isWfweb, "image name compares case-insensitively");
        require(!console.isLan, "--lan-user alone is not --lan");
        require(!console.fromLauncher, "no -l path means not started by the launcher");

        PortOwner other;
        other.image = "node.exe";
        other.commandLine = "node server.js";
        other.classify(logPath);
        require(!other.isWfweb, "another program is not wfweb");
        require(PortOwner::masked("no password here") == "no password here", "masking leaves other lines alone");
    }

    qInfo() << "launcher_test: all checks passed";
    return 0;
}
