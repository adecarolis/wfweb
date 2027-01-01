// Where a codec finds its weights file in the server build.
//
// The neural modes of resources/mondrian-vocoder, nora-vocoder and pace-vocoder,
// and the RADE V2 receiver of resources/rade2-rx, load their networks from a
// file by path.  The server carries the files as
// Qt resources (resources/dv-weights.qrc, straight from the submodules) and
// writes each to the cache directory the first time its mode is switched on.
// A file is used only when its SHA-256 is the one below: a cache file cut
// short or changed is written again, and a build carrying other weights
// than the ones this table names does not start the mode.
//
// The hashes are the submodules' files at their pins; the Standalone
// build's worker (dv-modem-worker.js) checks the same values on the files
// it downloads, and tests/test_dv_vocoder_interop.py holds the three
// against each other.  A new pin of a submodule that changes a weights file needs its
// hash here and there.

#include "dvcodec.h"

#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QSaveFile>
#include <QStandardPaths>

namespace {

struct Weights {
    const char *name;
    const char *sha256;
};

const Weights kWeights[] = {
    { "mondrian.bin",      "0ed4159a40a8af90926457c9a92584faaeaee7702bd1ce63cf22bf018a75a9aa" },
    { "mondrian_lite.bin", "95e4e54751f27fcf18aa503e65290fa2214d3f05c44efb21058c925de6a4fefc" },
    { "nora.bin",          "bb8011b88d141eff438d658d1449bb492ee36a0eb068b167cccff1e56512c124" },
    { "nora2.bin",         "f0582a627f22b99bd21629b6e9443be68f3c33dcb920acb25cd5d50af082ffe6" },
    { "pace.bin",          "e0d55215878d84804e43a9c984a0eeec13f6f1acd302c83b6b6980dfecbfdbae" },
    // RADE2-RX's voice.bin
    { "rade2rx.bin",       "3761c31ed1c8784015ca182a5e397b110c6caa10f4760faf7e8df596ce4e0825" },
};

QByteArray sha256Hex(const QByteArray &data)
{
    return QCryptographicHash::hash(data, QCryptographicHash::Sha256).toHex();
}

bool fileIs(const QString &path, const QByteArray &sha)
{
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly)) return false;
    QCryptographicHash h(QCryptographicHash::Sha256);
    return h.addData(&f) && h.result().toHex() == sha;
}

// The cache directory, or the temporary one where there is none to write to
// (a container with no home directory).
QStringList cacheDirs()
{
    QStringList dirs;
    const QString cache = QStandardPaths::writableLocation(QStandardPaths::CacheLocation);
    if (!cache.isEmpty()) dirs << cache + QStringLiteral("/dv");
    dirs << QDir::tempPath() + QStringLiteral("/wfweb-dv");
    return dirs;
}

std::string fail(std::string *error, const QString &text)
{
    if (error) *error = text.toStdString();
    return std::string();
}

}

std::string Dv::weightsFile(const std::string &name, std::string *error)
{
    const Weights *w = nullptr;
    for (const Weights &k : kWeights)
        if (name == k.name) w = &k;
    if (!w) return fail(error, QStringLiteral("no such weights file: %1").arg(QString::fromStdString(name)));

    const QString file = QString::fromLatin1(w->name);
    const QByteArray sha(w->sha256);
    const QStringList dirs = cacheDirs();

    // Already there and whole.
    for (const QString &dir : dirs) {
        const QString path = dir + QLatin1Char('/') + file;
        if (fileIs(path, sha)) return QFile::encodeName(QDir::toNativeSeparators(path)).toStdString();
    }

    QFile res(QStringLiteral(":/dv/") + file);
    if (!res.open(QIODevice::ReadOnly))
        return fail(error, QStringLiteral("this build carries no %1").arg(file));
    const QByteArray data = res.readAll();
    if (sha256Hex(data) != sha)
        return fail(error, QStringLiteral("%1 in this build is not the file its mode was added with (SHA-256 differs)").arg(file));

    for (const QString &dir : dirs) {
        if (!QDir().mkpath(dir)) continue;
        const QString path = dir + QLatin1Char('/') + file;
        // Written under another name and renamed: a second server starting
        // the same mode never reads half a file.
        QSaveFile out(path);
        if (!out.open(QIODevice::WriteOnly) || out.write(data) != data.size() || !out.commit()) continue;
        if (fileIs(path, sha)) return QFile::encodeName(QDir::toNativeSeparators(path)).toStdString();
    }
    return fail(error, QStringLiteral("could not write %1 to %2").arg(file, dirs.join(QStringLiteral(" or "))));
}
