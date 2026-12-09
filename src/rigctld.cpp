#include "rigctld.h"
#include "logcategories.h"
#include <QRegularExpression>
#include <QDateTime>



static struct
{
    quint64 mode;
    rigMode_t mk;
    const char* str;
    uchar data=0;
} mode_str[] =
{
    { RIG_MODE_AM, modeAM, "AM" },
    { RIG_MODE_CW, modeCW,  "CW" },
    { RIG_MODE_USB, modeUSB, "USB" },
    { RIG_MODE_LSB, modeLSB, "LSB" },
    { RIG_MODE_RTTY, modeRTTY, "RTTY" },
    { RIG_MODE_FM, modeFM, "FM" },
    { RIG_MODE_WFM, modeWFM, "WFM" },
    { RIG_MODE_CWR, modeCW_R, "CWR" },
    { RIG_MODE_RTTYR, modeRTTY_R, "RTTYR" },
    { RIG_MODE_AMS, modeUnknown, "AMS" },
    { RIG_MODE_PKTLSB, modeLSB, "PKTLSB", 1U},
    { RIG_MODE_PKTUSB, modeUSB, "PKTUSB" , 1U},
    { RIG_MODE_PKTLSB, modeLSB, "LSB-D", 1U},
    { RIG_MODE_PKTLSB, modeUSB, "USB-D", 1U},
    { RIG_MODE_PKTFM,  modeFM, "PKTFM", true},
    { RIG_MODE_PKTFMN, modeUnknown, "PKTFMN", 1U},
    { RIG_MODE_ECSSUSB, modeUnknown, "ECSSUSB" },
    { RIG_MODE_ECSSLSB, modeUnknown, "ECSSLSB" },
    { RIG_MODE_FAX, modeUnknown, "FAX" },
    { RIG_MODE_SAM, modeUnknown, "SAM" },
    { RIG_MODE_SAL, modeUnknown, "SAL" },
    { RIG_MODE_SAH, modeUnknown, "SAH" },
    { RIG_MODE_DSB, modeUnknown, "DSB"},
    { RIG_MODE_FMN, modeUnknown, "FMN" },
    { RIG_MODE_PKTAM, modeUnknown, "PKTAM"},
    { RIG_MODE_P25, modeP25, "P25"},
    { RIG_MODE_DSTAR, modeDV, "D-STAR"},
    { RIG_MODE_DPMR, modedPMR, "DPMR"},
    { RIG_MODE_NXDNVN, modeNXDN_VN, "NXDN-VN"},
    { RIG_MODE_NXDN_N, modeNXDN_N, "NXDN-N"},
    { RIG_MODE_DCR, modeUnknown, "DCR"},
    { RIG_MODE_AMN, modeUnknown, "AMN"},
    { RIG_MODE_PSK, modePSK, "PSK"},
    { RIG_MODE_PSKR, modePSK_R, "PSKR"},
    { RIG_MODE_C4FM, modeUnknown, "C4FM"},
    { RIG_MODE_SPEC, modeUnknown, "SPEC"},
    { RIG_MODE_NONE, modeUnknown, "" },
};



// The AGC level: hamlib's agc_level_e on the wire, the rig's own AGC Status
// value on the radio. The values differ per rig (IC-7300 1-3 = FAST-SLOW,
// IC-7600 0-2, Kenwood GC 0 = OFF then SLOW up), so they go through the
// names the rig file gives them (AGC\N\Num, Name).
static const struct { const char *name; int level; } agcHamlibLevels[] = {
    {"OFF", 0}, {"FAST", 2}, {"SLOW", 3}, {"MID", 5},   // RIG_AGC_OFF/FAST/SLOW/MEDIUM
};

static int agcToHamlib(const rigCapabilities *caps, int rigVal)
{
    for (const genericType &g : caps->agcModes) {
        if (g.num != rigVal) continue;
        for (const auto &l : agcHamlibLevels)
            if (g.name == QLatin1String(l.name)) return l.level;
    }
    return 0;
}

// -1 = the rig has no such setting (MEDIUM on a FAST / SLOW rig).
static int agcFromHamlib(const rigCapabilities *caps, int level)
{
    for (const auto &l : agcHamlibLevels) {
        if (l.level != level) continue;
        for (const genericType &g : caps->agcModes)
            if (g.name == QLatin1String(l.name)) return g.num;
    }
    return -1;
}

static const subCommandStruct levels_str[] =
{
    {"PREAMP",funcPreamp,typeUChar},
    {"ATT",funcAttenuator,typeUChar},
    {"VOXDELAY",funcVOXDelay,typeUChar},
    {"AF",funcAfGain,typeFloat},
    {"RF",funcRfGain,typeFloat},
    {"SQL",funcSquelch,typeFloat},
    {"IF",funcFilterWidth,typeFloat},
    {"APF",funcAPFLevel,typeFloat},
    {"NR",funcNRLevel,typeFloat},
    {"PBT_IN",funcPBTInner,typeFloat},
    {"PBT_OUT",funcPBTOuter,typeFloat},
    {"CWPITCH",funcCwPitch,typeFloat},
    {"RFPOWER",funcRFPower,typeFloat},
    {"MICGAIN",funcMicGain,typeFloat},
    {"KEYSPD",funcKeySpeed,typeUShort},
    {"NOTCHF",funcNotchFilter,typeUChar},
    {"COMP",funcCompressorLevel,typeFloat},
    {"AGC",funcAGC,typeUChar},   // FAST / MID / SLOW / OFF, mapped by name (agcToHamlib)
    {"BKINDL",funcBreakInDelay,typeFloat},
    {"BAL",funcNone,typeFloat},
    {"METER",funcNone,typeFloat},
    {"VOXGAIN",funcVoxGain,typeFloat},
    {"ANTIVOX",funcAntiVoxGain,typeFloat},
    {"SLOPE_LOW",funcNone,typeFloat},
    {"SLOPE_HIGH",funcNone,typeFloat},
    {"BKIN_DLYMS",funcBreakInDelay,typeFloat},
    {"RAWSTR",funcNone,typeFloat},
    {"SWR",funcSWRMeter,typeSWR},
    {"ALC",funcALCMeter,typeDouble},
    {"STRENGTH",funcSMeter,typeDouble},
    {"RFPOWER_METER",funcPowerMeter,typeDouble},
    {"COMPMETER",funcCompMeter,typeDouble},
    {"VD_METER",funcVdMeter,typeDouble},
    {"ID_METER",funcIdMeter,typeDouble},
    {"NOTCHF_RAW",funcNone,typeFloat},
    {"MONITOR_GAIN",funcMonitorGain,typeFloat},
    {"NQ",funcNone,typeFloat},
    {"RFPOWER_METER_WATT",funcNone,typeFloat},
    {"SPECTRUM_MDOE",funcNone,typeFloat},
    {"SPECTRUM_SPAN",funcNone,typeFloat},
    {"SPECTRUM_EDGE_LOW",funcNone,typeFloat},
    {"SPECTRUM_EDGE_HIGH",funcNone,typeFloat},
    {"SPECTRUM_SPEED",funcNone,typeFloat},
    {"SPECTRUM_REF",funcNone,typeFloat},
    {"SPECTRUM_AVG",funcNone,typeFloat},
    {"SPECTRUM_ATT",funcNone,typeFloat},
    {"TEMP_METER",funcNone,typeFloat},
    {"BAND_SELECT",funcNone,typeFloat},
    {"USB_AF",funcNone,typeFloat},
    {"",funcNone,'\x0'}
};

static const subCommandStruct functions_str[] =
{
    {"FAGC",funcNone,typeBinary},
    {"NB",funcNoiseBlanker,typeBinary},
    {"COMP",funcCompressor,typeBinary},
    {"VOX",funcVox,typeBinary},
    {"TONE",funcRepeaterTone,typeBinary},
    {"TQSL",funcRepeaterTSQL,typeBinary},
    {"SBKIN",funcBreakIn,typeUChar},
    {"FBKIN",funcBreakIn,typeUChar},
    {"ANF",funcAutoNotch,typeBinary},
    {"NR",funcNoiseReduction,typeBinary},
    {"AIP",funcNone,typeBinary},
    {"APF",funcAPFType,typeBinary},
    {"MON",funcMonitor,typeBinary},
    {"MN",funcManualNotch,typeBinary},
    {"RF",funcNone,typeBinary},
    {"ARO",funcNone,typeBinary},
    {"LOCK",funcLockFunction,typeBinary},
    {"MUTE",funcAFMute,typeBinary},
    {"VSC",funcNone,typeBinary},
    {"REV",funcNone,typeBinary},
    {"SQL",funcSquelch,typeBinary}, // Actually an integer as ICOM doesn't provide on/off for squelch
    {"ABM",funcNone,typeBinary},
    {"VSC",funcNone,typeBinary},
    {"REV",funcNone,typeBinary},
    {"BC",funcNone,typeBinary},
    {"MBC",funcNone,typeBinary},
    {"RIT",funcRitStatus,typeBinary},
    {"AFC",funcNone,typeBinary},
    {"SATMODE",funcSatelliteMode,typeBinary},
    {"SCOPE",funcScopeOnOff,typeBinary},
    {"RESUME",funcNone,typeBinary},
    {"TBURST",funcNone,typeBinary},
    {"TUNER",funcTunerStatus,typeBinary},
    {"XIT",funcNone,typeBinary},
    {"",funcNone,typeBinary}
};

static const subCommandStruct params_str[] =
{
    {"ANN",funcNone,typeUChar},
    {"APO",funcNone,typeUChar},
    {"BACKLIGHT",funcBackLightLevel,typeUChar},
    {"BEEP",funcNone,typeUChar},
    {"TIME",funcTime,typeUChar},
    {"BAT",funcNone,typeUChar},
    {"KEYLIGHT",funcNone,typeUChar},
    {"",funcNone,typeNone}
};

#define ARG_IN1  0x01
#define ARG_OUT1 0x02
#define ARG_IN2  0x04
#define ARG_OUT2 0x08
#define ARG_IN3  0x10
#define ARG_OUT3 0x20
#define ARG_IN4  0x40
#define ARG_OUT4 0x80
#define ARG_OUT5 0x100
#define ARG_NONE    0
#define ARG_IN  (ARG_IN1|ARG_IN2|ARG_IN3|ARG_IN4)
#define ARG_OUT  (ARG_OUT1|ARG_OUT2|ARG_OUT3|ARG_OUT4)
#define ARG_IN_LINE 0x4000
#define ARG_NOVFO 0x8000
#define MAXNAMESIZE 32


static const commandStruct commands_list[] =
{
    { 'F',  "set_freq",         funcFreqSet,       typeFreq,    ARG_IN, "Frequency" },
    { 'f',  "get_freq",         funcFreqGet,       typeFreq,    ARG_OUT, "Frequency" },
    { 'M',  "set_mode",         funcModeSet,            typeMode,     ARG_IN, "Mode", "Passband" },
    { 'm',  "get_mode",         funcModeGet,            typeMode,     ARG_OUT, "Mode", "Passband" },
    { 'I',  "set_split_freq",   funcFreqSet,     typeFreq,     ARG_IN, "TX Frequency" },
    { 'i',  "get_split_freq",   funcFreqGet,     typeFreq,     ARG_OUT, "TX Frequency" },
    { 'X',  "set_split_mode",   funcSplitStatus,        typeMode,     ARG_IN, "TX Mode", "TX Passband" },
    { 'x',  "get_split_mode",   funcSplitStatus,        typeMode,     ARG_OUT, "TX Mode", "TX Passband" },
    { 'K',  "set_split_freq_mode",  funcModeSet,           typeFreq,     ARG_IN,    "TX Frequency", "TX Mode", "TX Passband" },
    { 'k',  "get_split_freq_mode",  funcModeGet,           typeFreq,     ARG_OUT,   "TX Frequency", "TX Mode", "TX Passband" },
    { 'S',  "set_split_vfo",    funcSplitStatus,        typeSplitVFO, ARG_IN, "Split", "TX VFO" },
    { 's',  "get_split_vfo",    funcSplitStatus,        typeSplitVFO, ARG_OUT, "Split", "TX VFO" },
    { 'N',  "set_ts",           funcTuningStep,         typeUChar,    ARG_IN, "Tuning Step" },
    { 'n',  "get_ts",           funcTuningStep,         typeUChar,    ARG_OUT, "Tuning Step" },
    { 'L',  "set_level",        funcRigctlLevel,        typeLevel,    ARG_IN, "Level", "Level Value" },
    { 'l',  "get_level",        funcRigctlLevel,        typeLevel,    ARG_IN1 | ARG_OUT2, "Level", "Level Value" },
    { 'U',  "set_func",         funcRigctlFunction,     typeLevel,    ARG_IN, "Func", "Func Status" },
    { 'u',  "get_func",         funcRigctlFunction,     typeLevel,    ARG_IN1 | ARG_OUT2, "Func", "Func Status" },
    { 'P',  "set_parm",         funcRigctlParam,        typeLevel,    ARG_IN1 | ARG_NOVFO, "Parm", "Parm Value" },
    { 'p',  "get_parm",         funcRigctlParam,        typeLevel,    ARG_IN1 | ARG_OUT2, "Parm", "Parm Value" },
    { 'G',  "vfo_op",           funcSelectVFO,          typeUChar,    ARG_IN, "Mem/VFO Op" },
    { 'g',  "scan",             funcScanning,           typeUChar,    ARG_IN, "Scan Fct", "Scan Channel" },
    { 'A',  "set_trn",          funcCIVTransceive,      typeUChar,    ARG_IN  | ARG_NOVFO, "Transceive" },
    { 'a',  "get_trn",          funcCIVTransceive,      typeUChar,    ARG_OUT | ARG_NOVFO, "Transceive" },
    { 'R',  "set_rptr_shift",   funcSendFreqOffset,     typeUChar,    ARG_IN, "Rptr Shift" },
    { 'r',  "get_rptr_shift",   funcReadFreqOffset,     typeUChar,    ARG_OUT, "Rptr Shift" },
    { 'O',  "set_rptr_offs",    funcSendFreqOffset,     typeUChar,    ARG_IN, "Rptr Offset" },
    { 'o',  "get_rptr_offs",    funcReadFreqOffset,     typeUChar,    ARG_OUT, "Rptr Offset" },
    { 'C',  "set_ctcss_tone",   funcToneFreq,           typeUChar,    ARG_IN, "CTCSS Tone" },
    { 'c',  "get_ctcss_tone",   funcToneFreq,           typeUChar,    ARG_OUT, "CTCSS Tone" },
    { 'D',  "set_dcs_code",     funcDTCSCode,           typeUChar,    ARG_IN, "DCS Code" },
    { 'd',  "get_dcs_code",     funcDTCSCode,           typeUChar,    ARG_OUT, "DCS Code" },
    { 0x90, "set_ctcss_sql",    funcTSQLFreq,           typeUChar,    ARG_IN, "CTCSS Sql" },
    { 0x91, "get_ctcss_sql",    funcTSQLFreq,           typeUChar,    ARG_OUT, "CTCSS Sql" },
    { 0x92, "set_dcs_sql",      funcCSQLCode,           typeUChar,    ARG_IN, "DCS Sql" },
    { 0x93, "get_dcs_sql",      funcCSQLCode,           typeUChar,    ARG_OUT, "DCS Sql" },
    { 'V',  "set_vfo",          funcSelectVFO,          typeVFO,    ARG_IN  | ARG_NOVFO, "VFO" },
    { 'v',  "get_vfo",          funcSelectVFO,          typeVFO,    ARG_NOVFO | ARG_OUT, "VFO" },
    { 'T',  "set_ptt",          funcTransceiverStatus,  typeBinary,    ARG_IN, "VFO", "PTT" },
    { 't',  "get_ptt",          funcTransceiverStatus,  typeBinary,    ARG_OUT, "VFO", "PTT" },
    { 'E',  "set_mem",          funcMemoryContents,     typeMode,    ARG_IN, "Memory#" },
    { 'e',  "get_mem",          funcMemoryContents,     typeMode,    ARG_OUT, "Memory#" },
    { 'H',  "set_channel",      funcMemoryMode,         typeUChar,    ARG_IN  | ARG_NOVFO, "Channel"},
    { 'h',  "get_channel",      funcMemoryMode,         typeUChar,    ARG_IN  | ARG_NOVFO, "Channel", "Read Only" },
    { 'B',  "set_bank",         funcMemoryGroup,        typeUChar,    ARG_IN, "Bank" },
    { '_',  "get_info",         funcNone,               typeUChar,    ARG_OUT | ARG_NOVFO, "Info" },
    { 'J',  "set_rit",          funcRitFreq,            typeShort,    ARG_IN, "RIT" },
    { 'j',  "get_rit",          funcRitFreq,            typeShort,    ARG_OUT, "RIT" },
    { 'Z',  "set_xit",          funcXitFreq,            typeShort,    ARG_IN, "XIT" },
    { 'z',  "get_xit",          funcXitFreq,            typeShort,    ARG_OUT, "XIT" },
    { 'Y',  "set_ant",          funcAntenna,            typeUChar,    ARG_IN, "Antenna", "Option" },
    { 'y',  "get_ant",          funcAntenna,            typeUChar,    ARG_IN1 | ARG_OUT2 | ARG_NOVFO, "AntCurr", "Option", "AntTx", "AntRx" },
    { 0x87, "set_powerstat",    funcPowerControl,       typeBinary,    ARG_IN  | ARG_NOVFO, "Power Status" },
    { 0x88, "get_powerstat",    funcPowerControl,       typeBinary,    ARG_OUT | ARG_NOVFO, "Power Status" },
    { 0x89, "send_dtmf",        funcNone,               typeUChar,    ARG_IN, "Digits" },
    { 0x8a, "recv_dtmf",        funcNone,               typeUChar,    ARG_OUT, "Digits" },
    { '*',  "reset",            funcNone,               typeUChar,    ARG_IN, "Reset" },
    { 'w',  "send_cmd",         funcNone,               typeUChar,    ARG_IN1 | ARG_IN_LINE | ARG_OUT2 | ARG_NOVFO, "Cmd", "Reply" },
    { 'W',  "send_cmd_rx",      funcNone,               typeUChar,    ARG_IN | ARG_OUT2 | ARG_NOVFO, "Cmd", "Reply"},
    { 'b',  "send_morse",       funcSendCW,             typeString,   ARG_IN | ARG_NOVFO  | ARG_IN_LINE, "Morse" },
    { 0xbb, "stop_morse",       funcSendCW,             typeString,   },
    { 0xbc, "wait_morse",       funcSendCW,             typeUChar,    },
    { 0x94, "send_voice_mem",   funcNone,               typeUChar,    ARG_IN, "Voice Mem#" },
    { 0x8b, "get_dcd",          funcNone,               typeUChar,    ARG_OUT, "DCD" },
    { 0x8d, "set_twiddle",      funcNone,               typeUChar,    ARG_IN  | ARG_NOVFO, "Timeout (secs)" },
    { 0x8e, "get_twiddle",      funcNone,               typeUChar,    ARG_OUT | ARG_NOVFO, "Timeout (secs)" },
    { 0x97, "uplink",           funcNone,               typeUChar,    ARG_IN | ARG_NOVFO, "1=Sub, 2=Main" },
    { 0x95, "set_cache",        funcNone,               typeUChar,    ARG_IN | ARG_NOVFO, "Timeout (msecs)" },
    { 0x96, "get_cache",        funcNone,               typeUChar,    ARG_OUT | ARG_NOVFO, "Timeout (msecs)" },
    { '2',  "power2mW",         funcNone,               typeUChar,    ARG_IN1 | ARG_IN2 | ARG_IN3 | ARG_OUT1 | ARG_NOVFO, "Power [0.0..1.0]", "Frequency", "Mode", "Power mW" },
    { '4',  "mW2power",         funcNone,               typeUChar,    ARG_IN1 | ARG_IN2 | ARG_IN3 | ARG_OUT1 | ARG_NOVFO, "Pwr mW", "Freq", "Mode", "Power [0.0..1.0]" },
    { '1',  "dump_caps",        funcNone,               typeUChar,    ARG_NOVFO },
    { '3',  "dump_conf",        funcNone,               typeUChar,    ARG_NOVFO },
    { 0x8f, "dump_state",       funcNone,               typeUChar,    ARG_OUT | ARG_NOVFO },
    { 0xf0, "chk_vfo",          funcNone,               typeUChar,    ARG_NOVFO, "ChkVFO" },   /* rigctld only--check for VFO mode */
    { 0xf2, "set_vfo_opt",      funcNone,               typeUChar,    ARG_NOVFO | ARG_IN, "Status" }, /* turn vfo option on/off */
    { 0xf3, "get_vfo_info",     funcSelectVFO,          typeVFOInfo,    ARG_IN1 | ARG_NOVFO | ARG_OUT5, "VFO", "Freq", "Mode", "Width", "Split", "SatMode" }, /* get several vfo parameters at once */
    { 0xf5, "get_rig_info",     funcNone,               typeUChar,    ARG_NOVFO | ARG_OUT, "RigInfo" }, /* get several vfo parameters at once */
    { 0xf4, "get_vfo_list",     funcNone,               typeUChar,    ARG_OUT | ARG_NOVFO, "VFOs" },
    { 0xf6, "get_modes",        funcNone,               typeUChar,    ARG_OUT | ARG_NOVFO, "Modes" },
    { 0xf9, "get_clock",        funcTime,               typeUChar,    ARG_NOVFO },
    { 0xf8, "set_clock",        funcTime,               typeUChar,    ARG_IN | ARG_NOVFO, "YYYYMMDDHHMMSS.sss+ZZ" },
    { 0xf1, "halt",             funcNone,               typeUChar,    ARG_NOVFO },   /* rigctld only--halt the daemon */
    { 0x8c, "pause",            funcNone,               typeUChar,    ARG_IN, "Seconds" },
    { 0x98, "password",         funcNone,               typeUChar,    ARG_IN | ARG_NOVFO, "Password" },
    { 0xf7, "get_mode_bandwidths", funcNone,            typeUChar,    ARG_IN | ARG_NOVFO, "Mode" },
    { 0xa0, "set_separator",     funcSeparator,         typeUChar,    ARG_IN | ARG_NOVFO, "Separator" },
    { 0xa1, "get_separator",     funcSeparator,         typeUChar,    ARG_NOVFO, "Separator" },
    { 0xa2, "set_lock_mode",     funcLockFunction,      typeUChar,    ARG_IN | ARG_NOVFO, "Locked" },
    { 0xa3, "get_lock_mode",     funcLockFunction,      typeUChar,    ARG_NOVFO, "Locked" },
    { 0xa4, "send_raw",          funcNone,              typeUChar,    ARG_NOVFO | ARG_IN1 | ARG_IN2 | ARG_OUT3, "Terminator", "Command", "Send raw answer" },
    { 0xa5, "client_version",    funcNone,              typeUChar,    ARG_NOVFO | ARG_IN1, "Version", "Client version" },
    { 0x00, "", funcNone, typeNone},
};




rigCtlD::rigCtlD(QObject* parent) :
    QTcpServer(parent)
{
}

rigCtlD::~rigCtlD()
{
    qInfo(logRigCtlD()) << "closing rigctld";
}


int rigCtlD::startServer(qint16 port)
{
    if (!this->listen(bindAddress, port)) {
        qInfo(logRigCtlD()) << "could not start on port " << port;
        return -1;
    }
    else
    {
        qInfo(logRigCtlD()) << "started on port " << port;
    }

    return 0;
}

void rigCtlD::incomingConnection(qintptr socket) {
    rigCtlClient* client = new rigCtlClient(socket, this);
    connect(this, SIGNAL(onStopped()), client, SLOT(closeSocket()));
}


void rigCtlD::stopServer()
{
    qInfo(logRigCtlD()) << "stopping server";
    emit onStopped();
}

void rigCtlClient::receiveRigCaps(rigCapabilities* caps)
{
    if (caps != Q_NULLPTR) {
        qInfo(logRigCtlD()) << "Got rigcaps for:" << caps->modelName;
    } else
    {
        qInfo(logRigCtlD()) << "Rig has gone away, close connection now!";
        closeSocket();
    }
    this->rigCaps = caps;
}

rigCtlClient::rigCtlClient(int socketId, rigCtlD* parent) : QObject(parent)
{

    this->setObjectName("RigCtlD");
    queue = cachingQueue::getInstance();
    connect(queue, SIGNAL(rigCapsUpdated(rigCapabilities*)), this, SLOT(receiveRigCaps(rigCapabilities*)));
    rigCaps = queue->getRigCaps();
    commandBuffer.clear();
    sessionId = socketId;
    socket = new QTcpSocket(this);
    this->parent = parent;
    if (!socket->setSocketDescriptor(sessionId))
    {
        qInfo(logRigCtlD()) << " error binding socket: " << sessionId;
        return;
    }
    connect(socket, SIGNAL(readyRead()), this, SLOT(socketReadyRead()), Qt::DirectConnection);
    connect(socket, SIGNAL(disconnected()), this, SLOT(socketDisconnected()), Qt::DirectConnection);
    connect(parent, SIGNAL(sendData(QString)), this, SLOT(sendData(QString)), Qt::DirectConnection);
    qInfo(logRigCtlD()) << " session connected: " << sessionId;

    // Find what VFOs we have:
    if (rigCaps != Q_NULLPTR)
    {
        if (rigCaps->numVFO > 0 && rigCaps->commands.contains(funcVFOASelect))
            vfoList |= 1<<0;
        if (rigCaps->numVFO > 1 && rigCaps->commands.contains(funcVFOBSelect))
            vfoList |= 1<<1;
        if (rigCaps->numReceiver > 0 && rigCaps->commands.contains(funcVFOMainSelect))
            vfoList |= 1<<26;
        if (rigCaps->numReceiver > 1 && rigCaps->commands.contains(funcVFOSubSelect))
            vfoList |= 1<<25;
        if (rigCaps->commands.contains(funcMemoryMode))
            vfoList |= 1<<28;
    }
}

void rigCtlClient::socketReadyRead()
{

    if (this->rigCaps == Q_NULLPTR) {
        qWarning(logRigCtlD()) << "Rig has gone away, closing connection";
        closeSocket();
        return;
    }


    commandBuffer.append(socket->readAll());

    int lastNewline = commandBuffer.lastIndexOf('\n');
    if (lastNewline < 0)
        return; // no full line yet

    QByteArray toProcess = commandBuffer.left(lastNewline + 1);
    commandBuffer.remove(0, lastNewline + 1);

    QStringList commandList = QString::fromLatin1(toProcess).split('\n');

    QString sep = "\n";

    int ret = -RIG_EINVAL;
    bool found = false;
    bool setCommand = false;
    bool longCommand = false;
    bool extended = false;
    bool sendStatus = true;

    QStringList response;

    for (QString &commands : commandList)
    {
        restart:

        if (commands.endsWith('\r'))
        {
            commands.chop(1); // Remove last character
        }

        if (commands.isEmpty())
        {
            continue;
        }

        // We have a full line so process command.

        qDebug(logRigCtlD) << sessionId  << "RX:" << commands;

        if (commands[0] == ';' || commands[0] == '|' || commands[0] == ',')
        {
            sep = commands[0].toLatin1();
            commands.remove(0,1);
            extended=true;
        }
        else if (commands[0] == '+')
        {
            //qDebug(logRigCtlD) << "Extended response requested for this command";
            extended = true;
            sep = "\n";
            commands.remove(0,1);
        }
        else if (commands[0] == '#')
        {
            continue;
        }
        else if (commands[0].toLower() == 'q')
        {
            // rigctld acknowledges q; Hamlib's netrigctl_close waits for it.
            sendData("RPRT 0\n");
            closeSocket();
            return;
        }


        if (commands[0] == '\\')
        {
            commands.remove(0,1);
            //qDebug(logRigCtlD) << "This is a long form command";
            longCommand = true;
        }

        //qDebug(logRigCtlD) << "Got command to parse:" << commands;

        QStringList command = commands.split(" ");
        command.removeAll({}); // Remove any empty strings (double-whitespace issue)
        found=false;
        sendStatus = true;
        for (int i=0; commands_list[i].sstr != 0x00; i++)
        {
            if ((longCommand && !strncmp(command[0].toLocal8Bit(), commands_list[i].str,MAXNAMESIZE)) ||
                   (!longCommand && !commands.isNull() && commands[0].toLatin1() == commands_list[i].sstr))
            {
                if ((commands_list[i].flags & ARG_IN_LINE ) == ARG_IN_LINE && !longCommand)
                {
                    command[0].remove(0,1);
                }
                else
                {
                    command.removeFirst(); // Remove the actual command so it only contains params
                }
                found = true;
                if (extended && commands_list[i].sstr != 0xf0){
                    // First we need to repeat the original command back:
                    QString repeat=QString("%1:").arg(commands_list[i].str);
                    for( const auto &c: std::as_const(command))
                    {
                        repeat+=QString(" %0").arg(c);
                    }
                    response.append(repeat);
                }

                if (((commands_list[i].flags & ARG_IN) == ARG_IN))
                {
                    // For debugging only comment next line M0VSE
                    //qInfo(logRigCtlD()) << "Received set command" << commands;
                    setCommand=true;
                }

                if (commands_list[i].func == funcRigctlFunction)
                {
                    ret = getSubCommand(response, extended, commands_list[i], functions_str, command);
                    commands.clear();
                    break;
                } else if (commands_list[i].func == funcRigctlLevel)
                {
                    ret = getSubCommand(response, extended, commands_list[i], levels_str, command);
                    commands.clear();
                    break;
                } else if (commands_list[i].func == funcRigctlParam)
                {
                    ret = getSubCommand(response, extended, commands_list[i], params_str, command);
                    commands.clear();
                    break;
                } else if (commands_list[i].sstr == 0x8f)
                {
                    ret = dumpState(response, extended);
                    break;
                } else if (commands_list[i].sstr == '1')
                {
                    ret = dumpCaps(response, extended);
                    setCommand=true;
                    break;
                }
                else if (commands_list[i].sstr == '2')
                {
                    // power2mW
                    ret = power2mW(response, extended, commands_list[i], command);
                    setCommand=true;
                    break;
                }
                else if (commands_list[i].sstr == '3')
                {
                    response.append(QString("Model: WFWEB(%0)").arg(rigCaps->modelName));
                    ret = RIG_OK;
                    break;

                }
                else if (commands_list[i].sstr == '4')
                {
                    // mW2power
                    ret = mW2power(response, extended, commands_list[i], command);
                    setCommand=true;
                    break;
                }
                else if (commands_list[i].sstr == 0xf0)
                {
                    chkVfoEecuted = true;
                    response.append(QString("ChkVFO: %0").arg(uchar(0)));
                    ret = RIG_OK;
                    // chk_vfo doesn't output RPRT
                    sendStatus=false;
                    break;
                }
                else if (commands_list[i].sstr == 0xf8)
                {
                    ret = setClock(command);
                    break;
                }
                else if (commands_list[i].sstr == 0xf9)
                {
                    ret = getClock(response);
                    break;
                }
                // Special commands are funcNone so will not get called here
                if (commands_list[i].func != funcNone) {
                    ret = getCommand(response, extended, commands_list[i],command, commands);
                }
                break;
            }
        }

        if (setCommand)
        {
            break;  // Cannot be a compound command so just output result.
        }

        if (!longCommand && !commands.isEmpty() ){
            commands.remove(0,1);
            goto restart; // Need to restart loop without going to next command incase of compound command
        }

        sep = "\n";

    }

    // We have finished parsing all commands and have a response to send (hopefully)
    //commandBuffer.clear();
    for (int i = 0;i<response.size();i++)
    {
        if (!response[i].isEmpty()) {
            sendData(QString("%0%1").arg(response[i],sep));
        }
    }

    if (found && sendStatus && (ret < 0 || setCommand || extended))
        sendData(QString("RPRT %1\n").arg(QString::number(ret)));
}

void rigCtlClient::socketDisconnected()
{
    qInfo(logRigCtlD()) << sessionId << "disconnected";
    socket->deleteLater();
    this->deleteLater();
}

void rigCtlClient::closeSocket()
{
    socket->close();
}

void rigCtlClient::sendData(QString data)
{
    qDebug(logRigCtlD()) << sessionId << "TX:" << data;
    if (socket != Q_NULLPTR && socket->isValid() && socket->isOpen())
    {
        socket->write(data.toLatin1());
    }
    else
    {
        qInfo(logRigCtlD()) << "socket not open!";
    }
}

QString rigCtlClient::getFilter(quint8 mode, quint8 filter) {
    
    if (mode == 3 || mode == 7 || mode == 12 || mode == 17) {
        switch (filter) {
        case 1:
            return QString("1200");
        case 2:
            return QString("500");
        case 3:
            return QString("250");
        }
    }
    else if (mode == 4 || mode == 8)
    {
        switch (filter) {
        case 1:
            return QString("2400");
        case 2:
            return QString("500");
        case 3:
            return QString("250");
        }
    }
    else if (mode == 2)
    {
        switch (filter) {
        case 1:
            return QString("9000");
        case 2:
            return QString("6000");
        case 3:
            return QString("3000");
        }
    }
    else if (mode == 5)
    {
        switch (filter) {
        case 1:
            return QString("15000");
        case 2:
            return QString("10000");
        case 3:
            return QString("7000");
        }
    }
    else { // SSB or unknown mode
        switch (filter) {
        case 1:
            return QString("3000");
        case 2:
            return QString("2400");
        case 3:
            return QString("1800");
        }
    }
    return QString("");
}

QString rigCtlClient::getMode(modeInfo mode)
{
    for (int i = 0; mode_str[i].str[0] != '\0'; i++)
    {
        if (mode_str[i].mk == mode.mk && mode_str[i].data == mode.data)
        {
            return(QString(mode_str[i].str));
        }
    }
    return("UNKNOWN");
}

bool rigCtlClient::getMode(QString modeString, modeInfo& mode)
{
    //qInfo() << "Looking for mode (set)" << modeString;
    for (int i = 0; mode_str[i].str[0] != '\0'; i++)
    {
        if (QString(mode_str[i].str) == modeString)
        {
            for (auto &m: rigCaps->modes)
            {
                if (m.mk == mode_str[i].mk)
                {
                    mode = modeInfo(m);
                    mode.data = mode_str[i].data;
                    mode.filter = 1;
                    return true;
                }
            }
        }
    }
    return false;
}


quint8 rigCtlClient::getAntennas()
{
    quint8 ant=0;
    for (auto &i: rigCaps->antennas)
    {
        ant |= 1<<i.num;
    }
    return ant;
}

quint64 rigCtlClient::getRadioModes(QString md) 
{
    quint64 modes = 0;
    for (auto&& mode : rigCaps->modes)
    {
        for (int i = 0; mode_str[i].str[0] != '\0'; i++)
        {
            QString mstr = QString(mode_str[i].str);
            if (rigCaps->inputs.size())
            {
                if (mstr.contains(mode.name))
                {
                    // qDebug(logRigCtlD()) << "Found data mode:" << mode.name << mode_str[i].mode;
                    if (md.isEmpty() || mstr.contains(md)) {
                        modes |= mode_str[i].mode;
                    }
                }
            }
            else if (mode.name==mstr)
            {
                //qDebug(logRigCtlD()) << "Found mode:" << mode.name << mode_str[i].mode;
                if (md.isEmpty() || mstr==md) 
                {
                    modes |= mode_str[i].mode;
                } 
            }
        }
    }
    return modes;
}

QString rigCtlClient::getAntName(quint8 ant)
{
    QString ret;
    switch (ant)
    {
        case 0: ret = "ANT1"; break;
        case 1: ret = "ANT2"; break;
        case 2: ret = "ANT3"; break;
        case 3: ret = "ANT4"; break;
        case 4: ret = "ANT5"; break;
        case 30: ret = "ANT_UNKNOWN"; break;
        case 31: ret = "ANT_CURR"; break;
        default: ret = "ANT_UNK"; break;
    }
    return ret;
}

quint8 rigCtlClient::antFromName(QString name) {
    quint8 ret;

    if (name.toUpper() == "ANT1")
        ret = 0;
    else if (name.toUpper() == "ANT2")
        ret = 1;
    else if (name.toUpper() == "ANT3")
        ret = 2;
    else if (name.toUpper() == "ANT4")
        ret = 3;
    else if (name.toUpper() == "ANT5")
        ret = 4;
    else if (name.toUpper() == "ANT_UNKNOWN")
        ret = 30;
    else if (name.toUpper() == "ANT_CURR")
        ret = 31;
    else  
        ret = 99;
    return ret;
}

// The queue only learns the VFO when something selects one; until then it
// is vfoUnknown and getVfoCommand() falls back to the plain set slots (CI-V
// 05 / 06 on an Icom). Those drop the data byte of a mode (WSJT-X's PKTUSB
// never reached the rig as USB-D) and are never polled, so a read answered
// the last value *set*, 0 before any, not the dial (pat, #147). A client
// that names no VFO means the operating one.
rigStateType rigCtlClient::currentState()
{
    rigStateType s = queue->getState();
    if (s.vfo == vfoUnknown)
        s.vfo = vfoA;
    return s;
}

rigStateType rigCtlClient::vfoFromName(QString vfo) {

    rigStateType state = currentState();
    if (vfo.toUpper() == "VFOA")
    {
        if (rigCaps->commands.contains(funcVFOASelect))
            state.vfo = vfoA;
        else if (rigCaps->commands.contains(funcVFOMainSelect))
            state.receiver = 0;
    }
    else if (vfo.toUpper() == "VFOB")
    {
        if (rigCaps->commands.contains(funcVFOBSelect))
            state.vfo = vfoB;
        else if (rigCaps->commands.contains(funcVFOSubSelect))
            state.receiver = 1;
    }
    else if (vfo.toUpper() == "MAIN")
    {
        if (rigCaps->commands.contains(funcVFOMainSelect))
            state.receiver = 0;
        else if (rigCaps->commands.contains(funcVFOASelect))
            state.vfo = vfoA;
    }
    else if (vfo.toUpper() == "SUB")
    {
        if (rigCaps->commands.contains(funcVFOSubSelect))
            state.receiver = 1;
        else if (rigCaps->commands.contains(funcVFOBSelect))
            state.vfo = vfoB;
    }
    else if (vfo.toUpper() == "MEM")
    {
        if (rigCaps->commands.contains(funcMemoryMode))
            state.vfo = vfoMem;
    }

    //qInfo() << "vfoFromName" << vfo << "returns" << v;
    return state;
}

QString rigCtlClient::getVfoName(vfo_t vfo)
{
    QString ret;
    switch (vfo) {
    case vfoMain:
        ret = "Main";
        break;
    case vfoSub:
        ret = "Sub";
        break;
    case vfoA:
        ret = "VFOA";
        break;
    case vfoB:
        ret = "VFOB";
        break;
    case vfoCurrent:
        ret = "currVFO";
        break;
    case vfoMem:
        ret = "MEM";
        break;
    default:
        ret = "None";
        break;
    }

    //qInfo() << "vfoName" << vfo << "returns" << ret;

    return ret;
}

unsigned long rigCtlClient::doCrc(quint8* p, size_t n)
{
    unsigned long crc = 0xfffffffful;
    size_t i;

    if (crcTable[0] == 0) { genCrc(crcTable); }

    for (i = 0; i < n; i++)
    {
        crc = crcTable[*p++ ^ (crc & 0xff)] ^ (crc >> 8);
    }

    return ((~crc) & 0xffffffff);
}

void rigCtlClient::genCrc(unsigned long crcTable[])
{
    unsigned long POLYNOMIAL = 0xEDB88320;
    quint8 b = 0;

    while (0 != ++b)
    {
        unsigned long remainder = b;
        unsigned long bit;
        for (bit = 8; bit > 0; --bit)
        {
            if (remainder & 1)
            {
                remainder = (remainder >> 1) ^ POLYNOMIAL;
            }
            else
            {
                remainder = (remainder >> 1);
            }
        }
        crcTable[(size_t)b] = remainder;
    }
}

/**
 * The rig is off as get_powerstat sees it: the server found it off (a run of FA,
 * or the power button) and has not found it on again. A state not known yet
 * counts as on.
 *
 * A set that went into the queue then was answered RPRT 0 and written to the
 * cache, so the client read back what it asked for; the server sends one item
 * every 2 s to a rig that is off, and whatever was left went out at full speed
 * once the rig was switched on again: stale frequencies, and a T 1 with no
 * T 0 after it keyed the rig. Sets are refused instead, with Hamlib's
 * RIG_EPOWER ("rig not powered on").
 */
bool rigCtlClient::rigIsOff()
{
    const cacheItem power = queue->getCache(funcPowerControl, 0);
    return power.value.isValid() && !power.value.toBool();
}

/**
 * set_clock as Hamlib's rigctl reads it: "local", "utc", or
 * YYYY-MM-DDTHH:MM[:SS[.sss]] followed by the UTC offset as +HH, +HHMM or +HH:MM
 * (below 24 it is hours, as in Hamlib). Like Hamlib's Icom backend it sets the
 * UTC offset, the time (hours and minutes: the rig keeps no seconds) and the date.
 */
int rigCtlClient::setClock(const QStringList& params)
{
    if (rigCaps == Q_NULLPTR || params.isEmpty())
        return -RIG_EINVAL;
    if (rigIsOff())
        return -RIG_EPOWER;
    if (!rigCaps->commands.contains(funcDate) || !rigCaps->commands.contains(funcTime))
        return -RIG_ENIMPL;

    QDate date;
    QTime time;
    int offsetMins = 0;
    const QString arg = params[0].trimmed();
    const bool utc = !arg.compare("utc", Qt::CaseInsensitive);
    if (utc || !arg.compare("local", Qt::CaseInsensitive)) {
        const QDateTime now = utc ? QDateTime::currentDateTimeUtc() : QDateTime::currentDateTime();
        date = now.date();
        time = now.time();
        offsetMins = now.offsetFromUtc() / 60;
    } else {
        static const QRegularExpression re(QStringLiteral(
            "^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.\\d+)?)?([+-])(\\d{1,4})(?::(\\d{2}))?$"));
        const QRegularExpressionMatch m = re.match(arg);
        if (!m.hasMatch())
            return -RIG_EINVAL;
        date = QDate(m.captured(1).toInt(), m.captured(2).toInt(), m.captured(3).toInt());
        time = QTime(m.captured(4).toInt(), m.captured(5).toInt(), m.captured(6).isEmpty() ? 0 : m.captured(6).toInt());
        int offset = m.captured(8).toInt();
        if (offset < 24 || !m.captured(9).isEmpty())
            offset = offset * 100 + m.captured(9).toInt();
        if (offset / 100 > 14 || offset % 100 > 59)
            return -RIG_EINVAL;
        offsetMins = (offset / 100 * 60 + offset % 100) * (m.captured(7) == "-" ? -1 : 1);
    }
    if (!date.isValid() || !time.isValid())
        return -RIG_EINVAL;

    if (rigCaps->commands.contains(funcUTCOffset)) {
        timekind off;
        off.hours = static_cast<quint8>(qAbs(offsetMins) / 60);
        off.minutes = static_cast<quint8>(qAbs(offsetMins) % 60);
        off.isMinus = offsetMins < 0;
        queue->addUnique(priorityImmediate, queueItem(funcUTCOffset, QVariant::fromValue<timekind>(off), false, 0));
    }
    timekind t;
    t.hours = static_cast<quint8>(time.hour());
    t.minutes = static_cast<quint8>(time.minute());
    t.isMinus = false;
    queue->addUnique(priorityImmediate, queueItem(funcTime, QVariant::fromValue<timekind>(t), false, 0));
    datekind d;
    d.year = static_cast<uint16_t>(date.year());
    d.month = static_cast<quint8>(date.month());
    d.day = static_cast<quint8>(date.day());
    queue->addUnique(priorityImmediate, queueItem(funcDate, QVariant::fromValue<datekind>(d), false, 0));
    qInfo(logRigCtlD()) << "set_clock" << date.toString(Qt::ISODate) << time.toString("HH:mm")
                        << "UTC offset" << offsetMins << "min";
    return RIG_OK;
}

/**
 * get_clock in Hamlib's format, YYYY-MM-DDTHH:MM:SS.sss+HH:MM. Seconds are 0,
 * as in Hamlib's Icom backend (the rig keeps none). The values come from the
 * cache like every other read; one not read yet is asked for now and the
 * answer is a timeout, so the client's retry gets it.
 */
int rigCtlClient::getClock(QStringList& response)
{
    if (rigCaps == Q_NULLPTR)
        return -RIG_EINVAL;
    if (!rigCaps->commands.contains(funcDate) || !rigCaps->commands.contains(funcTime))
        return -RIG_ENIMPL;

    const bool hasOffset = rigCaps->commands.contains(funcUTCOffset);
    const cacheItem d = queue->getCache(funcDate, 0);
    const cacheItem t = queue->getCache(funcTime, 0);
    const cacheItem o = hasOffset ? queue->getCache(funcUTCOffset, 0) : cacheItem();
    if (d.value.userType() != qMetaTypeId<datekind>() || t.value.userType() != qMetaTypeId<timekind>()
        || (hasOffset && o.value.userType() != qMetaTypeId<timekind>()))
        return -RIG_ETIMEOUT;

    const datekind dk = d.value.value<datekind>();
    const timekind tk = t.value.value<timekind>();
    QDateTime clock(QDate(dk.year, dk.month, dk.day), QTime(tk.hours, tk.minutes), Qt::UTC);
    if (!clock.isValid())
        return -RIG_EIO;
    // A cached reading moves on by the whole minutes since the rig sent it.
    if (t.reply.isValid())
        clock = clock.addSecs(qMax<qint64>(0, t.reply.secsTo(QDateTime::currentDateTime())) / 60 * 60);

    timekind off;
    off.hours = 0;
    off.minutes = 0;
    off.isMinus = false;
    if (hasOffset)
        off = o.value.value<timekind>();
    response.append(QString("%1%2%3:%4")
                        .arg(clock.toString("yyyy-MM-ddTHH:mm:00.000"), off.isMinus ? "-" : "+")
                        .arg(off.hours, 2, 10, QChar('0'))
                        .arg(off.minutes, 2, 10, QChar('0')));
    return RIG_OK;
}

int rigCtlClient::getCommand(QStringList& response, bool extended, const commandStruct cmd, QStringList params , QString fullcmd )
{
    // This is a main command
    int ret = -RIG_EINVAL;
    funcs func = cmd.func;
    rigStateType state = currentState();


    if (rigCaps == Q_NULLPTR)
        return ret;

    if (((cmd.flags & ARG_IN) == ARG_IN) && params.size())
    {
        // set_powerstat 1 is how a client switches the rig back on.
        if (func != funcPowerControl && func != funcSeparator && rigIsOff())
            return -RIG_EPOWER;

        // We are expecting a second argument to the command as it is a set
        QVariant val;
        ret = RIG_OK;
        switch (cmd.type)
        {
        case typeUChar:
            if (cmd.func == funcLockFunction)
                val.setValue(modeLock);
            else
                val.setValue(static_cast<uchar>(params[0].toInt()));
            break;
        case typeShort:
            val.setValue(static_cast<short>(params[0].toInt()));
            break;
        case typeUShort:
            val.setValue(static_cast<ushort>(params[0].toInt()));
            break;
        case typeFloat:
            val.setValue(static_cast<ushort>(float(params[0].toFloat() * 255.0)));  // rigctl sends 0.0-1.0, we expect 0-255
            break;
        case typeFloatDiv:
            val.setValue(static_cast<uchar>(float(params[0].toFloat() / 10.0)));
            break;
        case typeFloatDiv5:
            val.setValue(static_cast<ushort>(float(params[0].toFloat() * 5.1)));
            break;
        case typeBinary:
            if (func == funcPowerControl) {
                // Hamlib's powerstat_t: 1 is ON; OFF, STANDBY and OPERATE
                // all switch an Icom off (icom_set_powerstat).
                val.setValue(params[0].toInt() == 1);
            } else if (params.length()>1){
                queue->add(priorityImmediate, queueItem(funcSelectVFO, QVariant::fromValue<vfo_t>(vfoFromName(params[0]).vfo),false,state.receiver));
                val.setValue(static_cast<bool>(params[1].toInt()));
            } else {
                val.setValue(static_cast<bool>(params[0].toInt()));
            }
            break;
        case typeFreq:
        {            
            freqt f;
            if (cmd.sstr == 'I') {
                state.vfo=splitVfo;
                state.receiver = uchar((rigCaps->numVFO == 1 && rigCaps->numReceiver>1));
            }

            if (params.length() > 1) {
                state = vfoFromName(params[0]);

                f.Hz = static_cast<quint64>(params[1].toDouble());
            } else {
                f.Hz = static_cast<quint64>(params[0].toDouble());
            }

            func = queue->getVfoCommand(state.vfo,state.receiver,true).freqFunc;
            f.VFO = activeVFO;
            f.MHzDouble = static_cast<double>(f.Hz/1000000.0);
            val.setValue(f);
            break;
        }
        case typeSplitVFO:

            val.setValue(static_cast<bool>(params[0].toInt()));
            if (params.size() > 1) {// Just in case we have invalid info
                //qInfo() << "Split VFO" << params[0] << "VFO" << params[1];
                splitVfo = vfoFromName(params[1]).vfo;
            }
            break;

        case typeMode:
        {
            if (cmd.sstr == 'X') {
                state.vfo=splitVfo;
                state.receiver = uchar((rigCaps->numVFO==1 && rigCaps->numReceiver>1));
            }

            modeInfo mi;
            QString mode="";
            QString width="";

            if (params.size() == 3)
            {
                state=vfoFromName(params[0]);
                mode=params[1];
                width=params[2];
            }
            else if (params.size() == 2)
            {
                mode=params[0];
                width=params[1];
            }

            // We have VFO, Mode and PB
            func = queue->getVfoCommand(state.vfo,state.receiver,true).modeFunc;

            bool ok;
            int pb = width.toInt(&ok);
            if (ok && pb>0) {
                queue->add(priorityImmediate, queueItem(funcFilterWidth, QVariant::fromValue<ushort>(pb),false,state.receiver));
            }

            if (getMode(mode,mi))
            {
                val.setValue(mi);
            } else {
                qInfo(logRigCtlD()) << "Mode not found:" << params[0];
                return -RIG_EINVAL;
            }
            break;
        }
        case typeVFO:
            // Setting VFO:
            if (params[0] == "?") {
                // This is a query for a list of values
                QString vfo;
                if (rigCaps->numVFO > 0 && rigCaps->commands.contains(funcVFOASelect))
                    vfo.append("VFOA ");
                if (rigCaps->numVFO > 1 && rigCaps->commands.contains(funcVFOASelect))
                    vfo.append("VFOB ");
                if (rigCaps->numReceiver > 0 && rigCaps->commands.contains(funcVFOMainSelect))
                    vfo.append("Main ");
                if (rigCaps->numReceiver > 1 && rigCaps->commands.contains(funcVFOSubSelect))
                    vfo.append("Sub ");
                if (rigCaps->commands.contains(funcMemoryMode))
                    vfo.append("MEM ");
                vfo.chop(1);
                response.append(vfo);
            }
            else
            {
                state = vfoFromName(params[0]);
                val.setValue(state.vfo);
            }
            break;
        case typeString:
        {
            // Only used for CW?
            val.setValue(fullcmd.remove(0,1));
            break;
        }
        default:
            qInfo(logRigCtlD()) << "Unable to parse value of type" << cmd.type << "Command" << cmd.str;
            return -RIG_EINVAL;
        }

        if (func == funcTransceiverStatus) {
            // Route PTT through webserver so RADE EOO synthesis,
            // packet TX gating and ALC meter polling stay coherent.
            emit parent->pttRequested(val.toBool());
        } else if (func == funcSendCW && parent->routeCw) {
            // CW through the rig's keyer transmits without a key of its
            // own: the web server refuses it under a shared station's TX
            // inhibit and names it in the audit log, as it does a browser's.
            emit parent->cwRequested(val.toString());
        } else if (func == funcPowerControl && parent->routePower) {
            // A plain 18 01 / 18 00 set does not do what the page's power
            // button does: a rig switched off is CI-V-silent and needs the
            // wake-up preamble, and the server must clear its queue and stop
            // polling on the way down and start it again on the way up.
            emit parent->powerRequested(val.toBool());
        } else if (rigCaps->commands.contains(func)) {
            queue->add(priorityImmediate, queueItem(func, val,false,state.receiver));
        }

    } else {
        // Simple get command
        cacheItem item;

        // Build QStringList of Prefixes. This is a bit messy, but not sure how else do to it?
        QStringList prefixes=buildPrefixes(cmd,extended);

        // Commands without result labels (get_clock, wait_morse) would index an empty
        // prefix list below and crash. stop_morse (typeString) has no labels but needs none.
        if (!prefixes.length() && cmd.type != typeString)
        {
            qWarning(logRigCtlD()) << "No prefixes found for cmd" << cmd.str << "using func" << funcString[func] << "aborting";
            return -RIG_ENIMPL;
        }

        if (cmd.sstr=='i' ||  cmd.sstr=='x') {
            if (splitVfo == vfoSub && rigCaps->numReceiver > 1) {
                state.receiver=1;
            }
            state.vfo = splitVfo;
        }

        // A read names the polled slot (set=false): the set slot is never
        // polled, it would answer the last value set rather than the dial.
        // The operating VFO ('f' / 'm') takes the same fallback chain as the
        // web status (#138); the split ones ('i') stay on their own slot.
        bool operating = (cmd.sstr != 'i' && cmd.sstr != 'x');
        vfoCommandType vc = queue->getVfoCommand(state.vfo,state.receiver,false);
        if (func == funcFreqGet) {
            func = vc.freqFunc;
            if (operating) item = queue->operatingFreqCache(vc);
        } else if (func == funcModeGet) {
            func = vc.modeFunc;
            if (operating) item = queue->operatingModeCache(vc);
        }

        //qInfo() << "getting Cache Value for func" << funcString[func] << "on rx" << state.receiver;
        if (!item.value.isValid() && rigCaps->commands.contains(func))
            item = queue->getCache(func,state.receiver);

        if (cmd.type != typeVFOInfo && prefixes.length() && params.length())
        {
            response.append(QString("%0%1").arg(prefixes[0], params[0]));
        }

        ret = RIG_OK;
        switch (cmd.type){
        case typeBinary:
        {
            bool b = item.value.toBool();
            response.append(QString("%0%1").arg(prefixes[prefixes.length()-1], QString::number(b)));
            break;
        }
        case typeUChar:
        case typeUShort:
        case typeShort:
        {
            int i = item.value.toInt();

            if (cmd.func == funcLockFunction)
                i = modeLock;

            response.append(QString("%0%1").arg(prefixes[prefixes.length()-1], QString::number(i)));
            break;
        }
        case typeFloat:
        {
            float f = item.value.toFloat() / 255.0;
            response.append(QString("%0%1").arg(prefixes[prefixes.length()-1],QString::number(f,typeFloat,6)));
            break;
        }
        case typeFloatDiv:
        {
            float f = item.value.toFloat() * 10;
            response.append(QString("%0%1").arg(prefixes[prefixes.length()-1],QString::number(f,typeFloat,6)));
            break;
        }
        case typeFloatDiv5:
        {
            float f = item.value.toFloat() / 5.1;
            response.append(QString("%0%1").arg(prefixes[prefixes.length()-1],QString::number(f,typeFloat,6)));
            break;
        }
        case typeFreq:
        { // Frequency
            // Hamlib prints the frequency as an integer ("%lld"); pat's
            // rigctld client parses it with Atoi and chokes on a tail (#147).
            freqt f = item.value.value<freqt>();
            response.append(QString("%0%1").arg(prefixes[prefixes.length()-1],QString::number(f.Hz)));
            break;
        }
        case typeVFO:
        { // VFO
            //uchar v = item.value.value<uchar>();
            response.append(QString("%0%1").arg(prefixes[prefixes.length()-1],getVfoName(state.vfo)));
            break;
        }
        case typeSplitVFO:
        { // VFO
            bool v = item.value.value<uchar>();
            if (prefixes.length()>0)
                response.append(QString("%0%1").arg(prefixes[0],QString::number(v)));
            if (prefixes.length()>1)
                response.append(QString("%0%1").arg(prefixes[1],getVfoName(splitVfo)));
            break;
        }

        case typeVFOInfo:
        {
            if (rigCaps->numReceiver > 1 && params.size() && params[0] == "Sub") {
                state.receiver=1;
            }
            vfoCommandType vc = queue->getVfoCommand(state.vfo,state.receiver,false);

            if (prefixes.length()>1)
                response.append(QString("%0%1").arg(prefixes[1],QString::number(queue->operatingFreqCache(vc).value.value<freqt>().Hz)));
            if (prefixes.length()>2)
                response.append(QString("%0%1").arg(prefixes[2],getMode(queue->operatingModeCache(vc).value.value<modeInfo>())));
            if (prefixes.length()>3)
                    response.append(QString("%0%1").arg(prefixes[3],QString::number(queue->getCache(rigCaps->commands.contains(funcFilterWidth)?funcFilterWidth:funcNone,state.receiver).value.value<ushort>())));
            if (prefixes.length()>4) /* Split is only ever on the first rx */
                response.append(QString("%0%1").arg(prefixes[4],QString::number(queue->getCache(rigCaps->commands.contains(funcSplitStatus)?funcSplitStatus:funcNone,0).value.value<duplexMode_t>())));
            if (prefixes.length()>5)
                response.append(QString("%0%1").arg(prefixes[5],QString::number(queue->getCache(rigCaps->commands.contains(funcSatelliteMode)?funcSatelliteMode:funcNone,state.receiver).value.value<bool>())));
            break;
        }

        case typeMode:
        { // Mode
            modeInfo m = item.value.value<modeInfo>();
            cacheItem f = queue->getCache(funcFilterWidth,state.receiver);
            if (prefixes.length() > 0)
                response.append(QString("%0%1").arg(prefixes[0],getMode(m)));
            if (prefixes.length() > 1)
                response.append(QString("%0%1").arg(prefixes[1],QString::number(f.value.value<ushort>())));
            break;
        }
        case typeString:
        {
            // Stop sending CW if a blank command is received.
            // If 2nd letter of fullcmd is space , send space.
            if ( fullcmd.mid(1,1) == ' ' )
            {
                queue->add(priorityImmediate, queueItem(func, QString(" "),false,0));
            }
            else
            {
                queue->add(priorityImmediate, queueItem(func, QString(),false,0));
            }
            break;
        }
        default:
            qInfo(logRigCtlD()) << "Unsupported type (FIXME):" << item.value.typeName();
            ret = -RIG_EINVAL;
            return ret;
        }
    }

    return ret;
}


int rigCtlClient::getSubCommand(QStringList& response, bool extended, const commandStruct cmd, const subCommandStruct sub[], QStringList params)
{
    Q_UNUSED(extended)

    int ret = -RIG_EINVAL;

    if (rigCaps == Q_NULLPTR)
        return ret;

    rigStateType state = currentState();

    QString resp;
    // Get the required subCommand and process it
    if (params.isEmpty())
    {
        return ret;
    }

    if (params[0][0].toLatin1() == '?')
    {
        for (int i=0; sub[i].str[0] != '\0' ;i++)
        {
            if (sub[i].func != funcNone && rigCaps->commands.contains(sub[i].func)) {
                resp.append(sub[i].str);
                resp.append(" ");
            }
        }
    }
    else
    {
        for (int i = 0 ; sub[i].str[0] != '\0'; i++)
        {
            if (!strncmp(params[0].toLocal8Bit(),sub[i].str,MAXNAMESIZE))
            {
                ret = RIG_OK;

                if (((cmd.flags & ARG_IN) == ARG_IN) && params.size() > 1)
                {
                    if (rigIsOff())
                        return -RIG_EPOWER;
                    // We are expecting a second argument to the command
                    QVariant val;
                    switch (sub[i].type)
                    {
                    case typeUShort:
                        val.setValue(static_cast<ushort>(params[1].toInt()));  // rigctl sends 0.0-1.0, we expect 0-255
                        break;
                   case typeShort:
                        val.setValue(static_cast<short>(params[1].toInt()));  // rigctl sends 0.0-1.0, we expect 0-255
                        break;
                    case typeUChar:
                    {
                        uchar v = static_cast<uchar>(params[1].toInt());
                        if (params[0] == "FBKIN")
                            v = (v << 1) & 0x02; // BREAKIN is not bool!
                        if (params[0] == "AGC") {
                            int rigVal = agcFromHamlib(rigCaps, params[1].toInt());
                            if (rigVal < 0)
                                return -RIG_EINVAL;
                            v = static_cast<uchar>(rigVal);
                        }
                        val.setValue(v);
                        break;
                    }
                    case typeFloat:
                        val.setValue(static_cast<ushort>(float(params[1].toFloat() * 255.0)));  // rigctl sends 0.0-1.0, we expect 0-255
                        //qInfo(logRigCtlD()) << "Setting float value" << params[0] << "to" << val << "original" << params[1];
                        break;
                    case typeFloatDiv:
                        val.setValue(static_cast<uchar>(float(params[1].toFloat() / 10.0)));
                        break;
                    case typeFloatDiv5:
                        val.setValue(static_cast<ushort>(float(params[1].toFloat() * 5.1)));
                        break;
                    case typeBinary:
                        val.setValue(static_cast<bool>(params[1].toInt()));
                        break;
                    default:
                        qInfo(logRigCtlD()) << "Unable to parse value of type" << sub[i].type;
                        return -RIG_EINVAL;
                    }
                    if (rigCaps->commands.contains(sub[i].func))
                        queue->add(priorityImmediate, queueItem(sub[i].func, val,false,state.receiver));
                } else if (params.size() == 1){
                    // Not expecting a second argument as it is a get so dump the cache
                    cacheItem item;
                    if (rigCaps->commands.contains(sub[i].func))
                        item = queue->getCache(sub[i].func,state.receiver);
                    int val = 0;

                    switch (sub[i].type)
                    {
                    case typeBinary:
                        resp.append(QString("%1").arg(item.value.toBool()));
                        break;
                    case typeUChar:
                    {
                        val = item.value.toInt();
                        if (params[0] == "FBKIN")
                            val = (val >> 1) & 0x01;
                        if (params[0] == "AGC")
                            val = item.value.isValid() ? agcToHamlib(rigCaps, val) : 0;
                        resp.append(QString::number(val));
                        break;
                    }
                    case typeSWR:
                    case typeDouble:
                        resp.append(QString::number(item.value.toDouble(),'f',6));
                        break;
                    case typeUShort:
                    case typeShort:
                        resp.append(QString::number(item.value.toInt()));
                        break;
                    case typeFloat:
                        resp.append(QString::number(item.value.toFloat() / 255.0,'f',6));
                        break;
                    case typeFloatDiv:
                        resp.append(QString::number(item.value.toFloat() * 10.0,'f',6));
                        break;
                    case typeFloatDiv5:
                        resp.append(QString::number(item.value.toFloat()/5.1,'f',6));
                        break;
                    default:
                        qInfo(logRigCtlD()) << funcString[sub[i].func] << "Unhandled (" << item.value.typeName() << ")" << item.value.toUInt() << "OUT" << val;
                        ret = -RIG_EINVAL;
                    }
                    qDebug(logRigCtlD()) << "Sending " << funcString[sub[i].func] <<  "data:" << resp;
                    response.append(resp);
                }
                else
                {
                    qInfo(logRigCtlD()) << "Invalid number of params" <<  params.size();
                    ret = -RIG_EINVAL;
                }
                break;
            }
        }
    }
    return ret;
}


int rigCtlClient::dumpState(QStringList &response, bool extended)
{
    Q_UNUSED(extended)

    quint64 modes = getRadioModes();

    // rigctld protocol version
    response.append("1");
    // Radio model
    response.append(QString::number(rigCaps->rigctlModel));
    // Print something (used to be ITU region)
    response.append("0");
    // Supported RX bands (startf,endf,modes,low_power,high_power,vfo,ant)
    quint32 lowFreq = 0;
    quint32 highFreq = 0;
    for (const bandType &band : std::as_const(rigCaps->bands))
    {
        if (lowFreq == 0 || band.lowFreq < lowFreq)
            lowFreq = band.lowFreq;
        if (band.highFreq > highFreq)
            highFreq = band.highFreq;
    }
    response.append(QString("%1.000000 %2.000000 0x%3 %4 %5 0x%6 0x%7").arg(lowFreq).arg(highFreq)
                        .arg(modes, 0, 16).arg(-1).arg(-1).arg(vfoList, 0, 16).arg(getAntennas(), 0, 16));
    response.append("0 0 0 0 0 0 0");

    if (rigCaps->hasTransmit) {
        // Supported TX bands (startf,endf,modes,low_power,high_power,vfo,ant)
        for (const bandType &band : std::as_const(rigCaps->bands))
        {
            response.append(QString("%1.000000 %2.000000 0x%3 %4 %5 0x%6 0x%7").arg(band.lowFreq).arg(band.highFreq)
                                .arg(modes, 0, 16).arg(2000).arg(100000).arg(0x16000000, 0, 16).arg(getAntennas(), 0, 16));
        }
    }
    response.append("0 0 0 0 0 0 0");
    for (auto& step: rigCaps->steps)
    {
        if (step.num > 0)
            response.append(QString("0x%1 %2").arg(modes, 0, 16).arg(step.hz));
    }
    response.append("0 0");

    modes = getRadioModes("SB");
    if (modes) {
        response.append(QString("0x%1 3000").arg(modes, 0, 16));
        response.append(QString("0x%1 2400").arg(modes, 0, 16));
        response.append(QString("0x%1 1800").arg(modes, 0, 16));
    }
    modes = getRadioModes("AM");
    if (modes) {
        response.append(QString("0x%1 9000").arg(modes, 0, 16));
        response.append(QString("0x%1 6000").arg(modes, 0, 16));
        response.append(QString("0x%1 3000").arg(modes, 0, 16));
    }
    modes = getRadioModes("CW");
    if (modes) {
        response.append(QString("0x%1 1200").arg(modes, 0, 16));
        response.append(QString("0x%1 500").arg(modes, 0, 16));
        response.append(QString("0x%1 200").arg(modes, 0, 16));
    }
    modes = getRadioModes("FM");
    if (modes) {
        response.append(QString("0x%1 15000").arg(modes, 0, 16));
        response.append(QString("0x%1 10000").arg(modes, 0, 16));
        response.append(QString("0x%1 7000").arg(modes, 0, 16));
    }
    modes = getRadioModes("RTTY");
    if (modes) {
        response.append(QString("0x%1 2400").arg(modes, 0, 16));
        response.append(QString("0x%1 500").arg(modes, 0, 16));
        response.append(QString("0x%1 250").arg(modes, 0, 16));
    }
    modes = getRadioModes("PSK");
    if (modes) {
        response.append(QString("0x%1 1200").arg(modes, 0, 16));
        response.append(QString("0x%1 500").arg(modes, 0, 16));
        response.append(QString("0x%1 250").arg(modes, 0, 16));
    }
    response.append("0 0");
    response.append("9900");
    response.append("9900");
    response.append("10000");
    response.append("0");
    QString preamps="";
    if(rigCaps->commands.contains(funcPreamp)) {
        for (auto &pre: rigCaps->preamps)
        {
            if (pre.num == 0)
                continue;
            preamps.append(QString(" %1").arg(pre.num*10));
        }
        if (preamps.endsWith(" "))
            preamps.chop(1);
    }
    else {
        preamps = "0";
    }
    response.append(preamps);

    QString attens = "";
    if(rigCaps->commands.contains(funcAttenuator)) {
        for (const auto &att : rigCaps->attenuators)
        {
            if (att.num == 0)
                continue;
            attens.append(QString(" %1").arg(att.num));
        }
        if (attens.endsWith(" "))
            attens.chop(1);
    }
    else {
        attens = "0";
    }
    response.append(attens);

    qulonglong hasFuncs=0;
    qulonglong hasLevels=0;
    qulonglong hasParams=0;
    for (int i = 0 ; functions_str[i].str[0] != '\0'; i++)
    {
        if (functions_str[i].func != funcNone && rigCaps->commands.contains(functions_str[i].func))
        {
            hasFuncs |= 1ULL << i;
        }
    }
    response.append(QString("0x%0").arg(hasFuncs,16,16,QChar('0')));
    response.append(QString("0x%0").arg(hasFuncs,16,16,QChar('0')));

    for (int i = 0 ; levels_str[i].str[0] != '\0'; i++)
    {
        if (levels_str[i].func != funcNone && rigCaps->commands.contains(levels_str[i].func))
        {
            hasLevels |= 1ULL << i;
        }
    }
    response.append(QString("0x%0").arg(hasLevels,16,16,QChar('0')));
    response.append(QString("0x%0").arg(hasLevels,16,16,QChar('0')));

    for (int i = 0 ; params_str[i].str[0] != '\0'; i++)
    {
        if (params_str[i].func != funcNone && rigCaps->commands.contains(params_str[i].func))
        {
            hasParams |= 1ULL << i;
        }
    }
    response.append(QString("0x%0").arg(hasParams,16,16,QChar('0')));
    response.append(QString("0x%0").arg(hasParams,16,16,QChar('0')));

    if (chkVfoEecuted) {
        response.append(QString("vfo_ops=0x%1").arg(255, 0, 16));
        response.append(QString("ptt_type=0x%1").arg(rigCaps->hasTransmit, 0, 16));
        response.append(QString("has_set_vfo=0x%1").arg(1, 0, 16));
        response.append(QString("has_get_vfo=0x%1").arg(1, 0, 16));
        response.append(QString("has_set_freq=0x%1").arg(1, 0, 16));
        response.append(QString("has_get_freq=0x%1").arg(1, 0, 16));
        response.append(QString("has_set_conf=0x%1").arg(1, 0, 16));
        response.append(QString("has_get_conf=0x%1").arg(1, 0, 16));
        response.append(QString("has_power2mW=0x%1").arg(1, 0, 16));
        response.append(QString("has_mW2power=0x%1").arg(1, 0, 16));
        response.append(QString("timeout=0x%1").arg(1000, 0, 16));
        response.append("done");
    }

    return RIG_OK;
}

int rigCtlClient::dumpCaps(QStringList &response, bool extended)
{
    Q_UNUSED(extended)
    response.append(QString("Caps dump for model: %1").arg(rigCaps->modelID));
    response.append(QString("Model Name:\t%1").arg(rigCaps->modelName));
    response.append(QString("Mfg Name:\tIcom"));
    response.append(QString("Backend version:\t0.1"));
    response.append(QString("Backend copyright:\t2021"));
    if (rigCaps->hasTransmit) {
        response.append(QString("Rig type:\tTransceiver"));
    }
    else
    {
        response.append(QString("Rig type:\tReceiver"));
    }
    if(rigCaps->commands.contains(funcTransceiverStatus)) {
        response.append(QString("PTT type:\tRig capable"));
    }
    response.append(QString("DCD type:\tRig capable"));
    response.append(QString("Port type:\tNetwork link"));
    return RIG_OK;
}

QStringList rigCtlClient::buildPrefixes(commandStruct cmd,bool extended)
{
    QStringList prefixes;
    if (extended) {
        if (cmd.arg1 != NULL)
            prefixes.append(QString("%0: ").arg(cmd.arg1));
        if (cmd.arg2 != NULL)
            prefixes.append(QString("%0: ").arg(cmd.arg2));
        if (cmd.arg3 != NULL)
            prefixes.append(QString("%0: ").arg(cmd.arg3));
        if (cmd.arg4 != NULL)
            prefixes.append(QString("%0: ").arg(cmd.arg4));
        if (cmd.arg5 != NULL)
            prefixes.append(QString("%0: ").arg(cmd.arg5));
        if (cmd.arg6 != NULL)
            prefixes.append(QString("%0: ").arg(cmd.arg6));
    } else {
        if (cmd.arg1 != NULL)
            prefixes.append("");
        if (cmd.arg2 != NULL)
            prefixes.append("");
        if (cmd.arg3 != NULL)
            prefixes.append("");
        if (cmd.arg4 != NULL)
            prefixes.append("");
        if (cmd.arg5 != NULL)
            prefixes.append("");
        if (cmd.arg6 != NULL)
            prefixes.append("");
    }
    return prefixes;
}

int rigCtlClient::power2mW(QStringList& response, bool extended, const commandStruct cmd, QStringList params )
{
    int ret=RIG_OK;
    QStringList prefixes = buildPrefixes(cmd,extended);
    rigStateType state = currentState();
    if (params.size() >= 2)
    {
        bool ok=false;
        float power = params[0].toFloat(&ok);
        quint64 freq = params[1].toULongLong(&ok);
        if (ok)
        {
            if (freq == 0)
            {
                // Frequency was zero, so get cached freq
                freq = queue->getCache(queue->getVfoCommand(state.vfo,state.receiver,false).freqFunc,state.receiver).value.value<freqt>().Hz;
            }
            for (auto &b: rigCaps->bands)
            {
                // Highest frequency band is always first!
                if (freq >= b.lowFreq && freq <= b.highFreq)
                {
                    // This frequency is contained within this band!
                    int p = int((b.power * power) * 1000);
                    if (prefixes.length()>3)
                        response.append(QString("%0%1").arg(prefixes[3],QString::number(p)));
                    break;
                }
            }
        }
        else
        {
            ret = RIG_EINVAL;
        }
    } else {
        ret = RIG_EINVAL;
    }
    return ret;
}

int rigCtlClient::mW2power(QStringList& response, bool extended, const commandStruct cmd, QStringList params )
{
    int ret=RIG_OK;
    QStringList prefixes = buildPrefixes(cmd,extended);
    rigStateType state = currentState();
    if (params.size() > 2)
    {
        bool ok=false;
        int power = params[0].toInt(&ok);
        quint64 freq = params[1].toULongLong(&ok);
        if (ok)
        {
            if (freq == 0)
            {
                // Frequency was zero, so get cached freq
                freq = queue->getCache(queue->getVfoCommand(state.vfo,state.receiver,false).freqFunc,state.receiver).value.value<freqt>().Hz;
            }
            for (auto &b: rigCaps->bands)
            {
                // Highest frequency band is always first!
                if (freq >= b.lowFreq && freq <= b.highFreq)
                {
                    // This frequency is contained within this band!
                    float p = float(power / (b.power * 1000.0));
                    if (prefixes.length()>3)
                        response.append(QString("%0%1").arg(prefixes[3],QString::number(p,'f',5)));
                    break;
                }
            }
        }
        else
        {
            ret = RIG_EINVAL;
        }

    } else {
        ret = RIG_EINVAL;
    }

    return ret;
}
