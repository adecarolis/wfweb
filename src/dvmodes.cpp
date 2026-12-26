#include "dvmodes.h"

namespace {

// RADE V2's gain: its reference level (RADE_INT16_SCALE) peaks at 16500,
// 6.4 dB over its RMS on speech.  0.26 puts those peaks where RADE V1's sat
// after its two scale factors (0.33 x 0.4 of full scale = 4325), the level
// the IC-7300 and the IC-705 were measured at (#158), so the ALC sees what it
// saw.  The average power is 2.5 dB lower than V1's for it: V1 clipped its
// peaks, V2 does not.
const DvMode kModes[] = {
    { "RADEV2", "RADE V2", "freedv", "RADEV2", 0.26f, true, true, false },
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
