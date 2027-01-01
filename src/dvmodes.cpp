#include "dvmodes.h"

namespace {

// RADE V2's gain: its reference level (RADE_INT16_SCALE) peaks at 16500,
// 6.4 dB over its RMS on speech.  0.26 puts those peaks where RADE V1's sat
// after its two scale factors (0.33 x 0.4 of full scale = 4325), the level
// the IC-7300 and the IC-705 were measured at (#158), so the ALC sees what it
// saw.  The average power is 2.5 dB lower than V1's for it: V1 clipped its
// peaks, V2 does not.
//
// Mondrian, Mondrian Lite, NORA V1 and NORA V2 (N4IP): their reference tools
// write files that peak near 26000 whatever the mode (25650 to 26050 on the
// test speech), so 0.165 puts their peaks where RADE V2's are.  Computed
// from the files, not measured on a rig.  They belong to another spotting
// service than FreeDV's, hamdv.rfcake.com, under these names; Mondrian and
// Mondrian Lite are one signal on the air and one name there.  They tune
// themselves (150 to 200 Hz) and give no tuning hint.
//
// PACE V1 (N4IP): one carrier of constant strength, whose reference file
// peaks at 24330 on the test speech, so 0.176 puts its peaks in the same
// place.  Its average power at that peak is 2.3 dB above NORA V2's (the
// author's figure).  It finds a signal up to 50 Hz off.
const DvMode kModes[] = {
    { "RADEV2",       "RADE V2",       "freedv", "RADEV2",    0.26f,  true, true,  false, true  },
    { "MONDRIAN",     "Mondrian",      "hamdv",  "MONDRIAN1", 0.165f, true, false, true,  false },
    { "MONDRIANLITE", "Mondrian Lite", "hamdv",  "MONDRIAN1", 0.165f, true, false, true,  false },
    { "NORAV1",       "NORA V1",       "hamdv",  "NORAV1",    0.165f, true, false, true,  false },
    { "NORAV2",       "NORA V2",       "hamdv",  "NORAV2",    0.165f, true, false, true,  false },
    { "PACEV1",       "PACE V1",       "hamdv",  "PACEV1",    0.176f, true, false, true,  false },
};

}

namespace Dv {

const DvMode *find(const QString &id)
{
    const QString want = (id == QLatin1String("RADE")) ? QStringLiteral("RADEV2") : id;
    for (const DvMode &m : kModes)
        if (want == QLatin1String(m.id))
            return &m;
    return nullptr;
}

QStringList ids()
{
    QStringList out;
    for (const DvMode &m : kModes)
        out << QString::fromLatin1(m.id);
    return out;
}

QString defaultId()
{
    return QString::fromLatin1(kModes[0].id);
}

}
