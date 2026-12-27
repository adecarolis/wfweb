#ifndef DVMODES_H
#define DVMODES_H

#include <QString>
#include <QStringList>

// The digital voice modes, one row each.  Everything that used to ask
// "is this RADE?" reads a column here instead, so a new modem is a row and a
// codec (DvCodec), not another branch in the web server.
//
// The page has the same table in resources/web-shared/dv-modes.js: keep the
// ids and labels in step.  The id is the wire name (setFreeDV {mode},
// freedvMode, the freedvModes list in rigInfo); the label is the mode's name
// as its authors write it.
struct DvMode {
    const char *id;
    const char *label;
    // Which spotting service knows this mode, and by what name.  A mode is
    // reported to that one service and never to another: "freedv" is the
    // FreeDV Reporter (qso.freedv.org), "hamdv" the map at hamdv.rfcake.com,
    // which the operator switches on by itself.  Empty: not spotted.
    const char *reporter;
    const char *reporterMode;
    // Fixed gain on the modem's output on its way to the rig, USB and LAN
    // alike.  The codecs hand over their signal at the level their reference
    // tools write it (see DvCodec); this brings it to what the rig's
    // modulator input wants.  No ALC loop on top: on a full-duty signal it
    // is a one-way ratchet.
    float txGain;
    bool hasFreqOffset;     // the receiver reports a frequency offset
    bool hasMistune;        // ... and which way to tune when it cannot lock
    bool sendsGrid;         // the station ID carries the grid as well
    bool hasReceivers;      // it can be heard with either receiver of Dv::isReceiver
};

namespace Dv {

// nullptr for a name that is no mode.  "RADE" is what RADE V1 was called on
// the wire: pages loaded before the upgrade and ?m=RADE links still say it,
// and it now means the one RADE there is.
const DvMode *find(const QString &id);
QStringList ids();
QString defaultId();

}

#endif // DVMODES_H
