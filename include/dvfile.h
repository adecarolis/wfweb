#ifndef DVFILE_H
#define DVFILE_H

#include <QStringList>

// wfweb --dv-file <mode> tx|rx <in.wav> <out.wav> [--call C] [--grid G]
//                 [--rate R] [--overs N]
//
// Runs the server's digital voice modem (DvModem, resamplers included) on
// files, with no rig and no web server, so its plumbing can be checked
// against each mode's reference command-line tools:
//   tx  speech in, the modem signal out at the mode's modem rate
//   rx  a modem signal in, the decoded speech out at the mode's speech rate
// The modem itself runs at --rate (default 48000, the rig's audio rate), the
// files are resampled to and from it.  A JSON line on stdout reports what
// happened (locks, losses, station IDs, levels).  Returns 0 when it ran.
int runDvFile(const QStringList &args);

#endif // DVFILE_H
