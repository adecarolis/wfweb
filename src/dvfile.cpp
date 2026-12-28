#include "dvfile.h"
#include "dvmodem.h"
#include "dvcodec.h"
#include "dvmodes.h"
#include "audio/resampler/speex_resampler.h"

#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QScopedPointer>
#include <QTime>
#include <QtEndian>
#include <cmath>
#include <cstdio>

namespace {

struct Wav {
    int rate = 0;
    QVector<qint16> samples;    // mono
};

bool readWav(const QString &path, Wav *wav, QString *error)
{
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly)) {
        *error = QStringLiteral("cannot open %1").arg(path);
        return false;
    }
    const QByteArray d = f.readAll();
    if (d.size() < 12 || d.mid(0, 4) != "RIFF" || d.mid(8, 4) != "WAVE") {
        *error = QStringLiteral("%1 is not a WAV file").arg(path);
        return false;
    }
    int channels = 0, bits = 0, format = 0;
    int pos = 12;
    while (pos + 8 <= d.size()) {
        const QByteArray id = d.mid(pos, 4);
        const quint32 len = qFromLittleEndian<quint32>(reinterpret_cast<const uchar *>(d.constData() + pos + 4));
        const int body = pos + 8;
        if (id == "fmt " && len >= 16) {
            const uchar *p = reinterpret_cast<const uchar *>(d.constData() + body);
            format = qFromLittleEndian<quint16>(p);
            channels = qFromLittleEndian<quint16>(p + 2);
            wav->rate = (int)qFromLittleEndian<quint32>(p + 4);
            bits = qFromLittleEndian<quint16>(p + 14);
        } else if (id == "data") {
            if (format != 1 || bits != 16 || channels < 1 || wav->rate <= 0) {
                *error = QStringLiteral("%1: only 16-bit PCM is read").arg(path);
                return false;
            }
            const int avail = qMin<qint64>(len, d.size() - body);
            const int frames = avail / (2 * channels);
            wav->samples.resize(frames);
            const uchar *p = reinterpret_cast<const uchar *>(d.constData() + body);
            for (int i = 0; i < frames; i++)    // first channel of each frame
                wav->samples[i] = qFromLittleEndian<qint16>(p + (qint64)i * 2 * channels);
            return true;
        }
        pos = body + (int)len + (len & 1);
    }
    *error = QStringLiteral("%1 has no audio data").arg(path);
    return false;
}

bool writeWav(const QString &path, int rate, const QVector<qint16> &samples, QString *error)
{
    QFile f(path);
    if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        *error = QStringLiteral("cannot write %1").arg(path);
        return false;
    }
    const quint32 bytes = samples.size() * 2;
    QByteArray h(44, 0);
    uchar *p = reinterpret_cast<uchar *>(h.data());
    memcpy(p, "RIFF", 4);
    qToLittleEndian<quint32>(36 + bytes, p + 4);
    memcpy(p + 8, "WAVEfmt ", 8);
    qToLittleEndian<quint32>(16, p + 16);
    qToLittleEndian<quint16>(1, p + 20);
    qToLittleEndian<quint16>(1, p + 22);
    qToLittleEndian<quint32>(rate, p + 24);
    qToLittleEndian<quint32>(rate * 2, p + 28);
    qToLittleEndian<quint16>(2, p + 32);
    qToLittleEndian<quint16>(16, p + 34);
    memcpy(p + 36, "data", 4);
    qToLittleEndian<quint32>(bytes, p + 40);
    f.write(h);
    QByteArray body(bytes, 0);
    for (int i = 0; i < samples.size(); i++)
        qToLittleEndian<qint16>(samples[i], reinterpret_cast<uchar *>(body.data()) + i * 2);
    f.write(body);
    return true;
}

// The whole of a signal from one rate to another, with the filter's delay
// pushed out at the end so the result is as long as the input.
QVector<qint16> convertRate(const QVector<qint16> &in, int inRate, int outRate)
{
    if (inRate == outRate || in.isEmpty()) return in;
    int err = 0;
    SpeexResamplerState *st = wf_resampler_init(1, inRate, outRate, 8, &err);
    wf_resampler_skip_zeros(st);
    const int tail = wf_resampler_get_input_latency(st);
    QVector<float> src(in.size() + tail, 0.0f);
    for (int i = 0; i < in.size(); i++) src[i] = in[i] / 32768.0f;
    spx_uint32_t inLen = src.size();
    spx_uint32_t outLen = (spx_uint32_t)((double)in.size() * outRate / inRate + 0.5);
    QVector<float> dst(outLen + 16);
    spx_uint32_t got = dst.size();
    wf_resampler_process_float(st, 0, src.data(), &inLen, dst.data(), &got);
    wf_resampler_destroy(st);
    got = qMin(got, outLen);
    QVector<qint16> out(got);
    for (spx_uint32_t i = 0; i < got; i++)
        out[i] = (qint16)qBound(-32768, qRound(dst[i] * 32768.0f), 32767);
    return out;
}

QJsonObject levels(const QVector<qint16> &s)
{
    double sum = 0.0;
    int peak = 0;
    for (qint16 v : s) {
        sum += (double)v * v;
        peak = qMax(peak, qAbs((int)v));
    }
    const double rms = s.isEmpty() ? 0.0 : std::sqrt(sum / s.size());
    return QJsonObject{{"rms", rms}, {"peak", peak}};
}

int usage()
{
    fprintf(stderr,
            "usage: wfweb --dv-file <mode> tx|rx <in.wav> <out.wav>\n"
            "                [--call CALLSIGN] [--grid GRID] [--rate HZ] [--overs N]\n"
            "                [--receiver original|rade2rx[,...]] [--switch-every SECONDS]\n"
            "                [--reset-at SECONDS] [--level on]\n"
            "--level on is for tx: the microphone levelling the server uses.\n"
            "--receiver is for RADEV2 rx; with several names the receiver changes from\n"
            "one to the next while the file plays, every --switch-every seconds (5).\n"
            "modes: %s\n", qPrintable(Dv::ids().join(' ')));
    return 2;
}

}

int runDvFile(const QStringList &args)
{
    if (args.size() < 4) return usage();
    const QString mode = args[0];
    const QString dir = args[1];
    const QString inPath = args[2];
    const QString outPath = args[3];
    QString call, grid;
    int rate = 48000;
    int overs = 1;
    QStringList receivers;
    double switchEvery = 5.0;
    double resetAt = -1.0;
    bool levelling = false;
    for (int i = 4; i + 1 < args.size(); i += 2) {
        if (args[i] == "--call") call = args[i + 1];
        else if (args[i] == "--grid") grid = args[i + 1];
        else if (args[i] == "--rate") rate = args[i + 1].toInt();
        else if (args[i] == "--overs") overs = qMax(1, args[i + 1].toInt());
        else if (args[i] == "--receiver") receivers = args[i + 1].split(',');
        else if (args[i] == "--switch-every") switchEvery = args[i + 1].toDouble();
        else if (args[i] == "--reset-at") resetAt = args[i + 1].toDouble();
        else if (args[i] == "--level" && (args[i + 1] == "on" || args[i + 1] == "off")) levelling = args[i + 1] == "on";
        else return usage();
    }
    for (const QString &r : receivers)
        if (!Dv::isReceiver(r.toStdString())) return usage();
    if (!receivers.isEmpty() && (dir != "rx" || !Dv::find(mode) || !Dv::find(mode)->hasReceivers)) return usage();
    if (switchEvery <= 0.0) return usage();
    if (!Dv::find(mode) || (dir != "tx" && dir != "rx") || rate < 8000) return usage();

    // The rates of the two files come from the codec.
    QScopedPointer<DvCodec> probe(Dv::createCodec(mode.toStdString()));
    if (!probe) return usage();
    const int modemRate = probe->modemRate();
    const int speechRate = probe->speechRate();
    probe.reset();

    QString error;
    Wav in;
    if (!readWav(inPath, &in, &error)) {
        fprintf(stderr, "%s\n", qPrintable(error));
        return 1;
    }
    const QVector<qint16> feed = convertRate(in.samples, in.rate, rate);

    DvModem modem;
    QVector<qint16> out;            // at the modem's rig rate
    QJsonArray events;
    QJsonArray tails;
    bool idSent = true;
    bool sync = false;
    qint64 fed = 0;                 // samples given to the modem so far
    double snrSum = 0.0, offSum = 0.0, offMax = 0.0;
    int syncStats = 0;
    const auto now = [&]() { return (double)fed / rate; };

    QObject::connect(&modem, &DvModem::txIdStatus, [&](bool sent) { idSent = sent; });
    const auto collect = [&](audioPacket pkt) {
        const int n = pkt.data.size() / 2;
        const int at = out.size();
        out.resize(at + n);
        memcpy(out.data() + at, pkt.data.constData(), n * 2);
    };
    QObject::connect(&modem, &DvModem::txReady, collect);
    QObject::connect(&modem, &DvModem::rxReady, collect);
    QObject::connect(&modem, &DvModem::statsUpdate, [&](float snr, bool s, float off, int, float inputDb) {
        if (s != sync) {
            sync = s;
            events.append(QJsonObject{{"t", now()}, {"event", s ? "lock" : "lost"}, {"offsetHz", off},
                                      {"inputDb", qRound(inputDb)}});
        }
        if (s) {
            snrSum += snr;
            offSum += off;
            offMax = qMax(offMax, (double)qAbs(off));
            syncStats++;
        }
    });
    QObject::connect(&modem, &DvModem::rxCallsign, [&](const QString &c, const QString &g) {
        events.append(QJsonObject{{"t", now()}, {"event", "id"}, {"call", c}, {"grid", g}});
    });

    QObject::connect(&modem, &DvModem::receiverStatus, [&](const QString &name, const QString &why) {
        QJsonObject e{{"t", now()}, {"event", "receiver"}, {"receiver", name}};
        if (!why.isEmpty()) e["error"] = why;
        events.append(e);
    });

    QObject::connect(&modem, &DvModem::initFailed, [](const QString &, const QString &why) {
        fprintf(stderr, "%s\n", qPrintable(why));
    });

    modem.setTxId(call, grid);
    modem.setMicLevelling(levelling);
    if (!receivers.isEmpty()) modem.setReceiver(receivers.first());
    if (!modem.init(mode, rate)) {
        fprintf(stderr, "the %s modem did not start\n", qPrintable(mode));
        return 1;
    }

    // 20 ms at a time, as the rig's audio and the browser's microphone come.
    const int chunk = rate / 50;
    int onReceiver = 0;
    const auto feedAll = [&](bool tx) {
        for (int at = 0; at < feed.size(); at += chunk) {
            const int n = qMin(chunk, feed.size() - at);
            audioPacket pkt;
            pkt.data = QByteArray(reinterpret_cast<const char *>(feed.constData() + at), n * 2);
            pkt.time = QTime::currentTime();
            pkt.seq = 0;
            pkt.sent = 0;
            if (!tx && onReceiver + 1 < receivers.size() && now() >= (onReceiver + 1) * switchEvery)
                modem.setReceiver(receivers[++onReceiver]);
            if (!tx && resetAt >= 0.0 && now() >= resetAt) {
                modem.resetRx();
                resetAt = -1.0;
            }
            fed += n;
            if (tx) modem.processTx(pkt);
            else modem.processRx(pkt);
        }
    };

    if (dir == "tx") {
        for (int over = 0; over < overs; over++) {
            if (over) {
                // A second of unkeyed rig between two overs.
                out.insert(out.end(), rate, 0);
                fed += rate;
            }
            modem.beginOver();
            feedAll(true);
            modem.endOver();
            tails.append(modem.tailMs());
        }
    } else {
        feedAll(false);
        // A second of silence behind the file lets the receiver finish what
        // it still holds and say that the signal is gone.
        audioPacket quiet;
        quiet.data = QByteArray(chunk * 2, 0);
        quiet.time = QTime::currentTime();
        quiet.seq = 0;
        quiet.sent = 0;
        for (int i = 0; i < 50; i++) {
            fed += chunk;
            modem.processRx(quiet);
        }
    }

    const int outRate = dir == "tx" ? modemRate : speechRate;
    const QVector<qint16> file = convertRate(out, rate, outRate);
    if (!writeWav(outPath, outRate, file, &error)) {
        fprintf(stderr, "%s\n", qPrintable(error));
        return 1;
    }

    QJsonObject report{
        {"mode", mode},
        {"direction", dir},
        {"rate", rate},
        {"inSeconds", (double)in.samples.size() / in.rate},
        {"outSeconds", (double)file.size() / outRate},
        {"outRate", outRate},
        {"level", levels(file)},
        {"events", events},
    };
    if (dir == "tx") {
        report["tailMs"] = tails;
        report["idSent"] = idSent;
    } else {
        report["snrDb"] = syncStats ? snrSum / syncStats : 0.0;
        report["offsetHz"] = syncStats ? offSum / syncStats : 0.0;
        report["offsetMaxHz"] = offMax;
        report["lockedAtEnd"] = sync;
    }
    printf("%s\n", QJsonDocument(report).toJson(QJsonDocument::Compact).constData());
    fflush(stdout);
    return 0;
}
