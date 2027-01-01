#-------------------------------------------------
#
# Project created by QtCreator 2018-05-26T16:57:32
#
#-------------------------------------------------

QT       += core serialport network multimedia websockets


TARGET = wfweb
TEMPLATE = app

CONFIG += console
macx:CONFIG -= app_bundle
CONFIG += c++17

# WFWEB_VERSION lives in include/wfweb_version.h so header-dep tracking
# forces a rebuild of every consumer on bump. Do NOT add a -D for it here.
# What a build shows is wfwebVersion(): that number, plus +dev.<commit> when
# the build is not the tagged release (buildid.pri, tools/build-id.sh).

DEFINES += BUILD_WFSERVER

# FTDI support requires the library from https://ftdichip.com/software-examples/ft4222h-software-examples/
DEFINES += FTDI_SUPPORT

CONFIG(debug, release|debug) {
  # For Debug builds only:
  linux:QMAKE_CXXFLAGS += -faligned-new
  win32 {
    isEmpty(VCPKG_DIR) {
      contains(QMAKE_TARGET.arch, x86_64) {
        LIBS += -L../opus/win32/VS2015/x64/DebugDLL/
        LIBS += -L../portaudio/msvc/X64/Debug/ -lportaudio_x64
        contains(DEFINES,FTDI_SUPPORT){
          LIBS += -L../LibFT4222-v1.4.7\imports\ftd2xx\dll\amd64 -lftd2xx
          LIBS += -L../LibFT4222-v1.4.7\imports\LibFT4222\dll\amd64 -lLibFT4222-64
          QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\LibFT4222-v1.4.7\imports\LibFT4222\dll\amd64\LibFT4222-64.dll wfweb-debug $$escape_expand(\\n\\t))
        }
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\portaudio\msvc\x64\Debug\portaudio_x64.dll wfweb-debug $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\opus\win32\VS2015\x64\DebugDLL\opus-0.dll wfweb-debug $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c xcopy /s/y rigs\*.* wfweb-debug\rigs\*.* $$escape_expand(\\n\\t))
      } else {
        LIBS += -L../opus/win32/VS2015/win32/DebugDLL/
        LIBS += -L../portaudio/msvc/Win32/Debug/ -lportaudio_x86
        contains(DEFINES,FTDI_SUPPORT){
          LIBS += -L../LibFT4222-v1.4.7\imports\ftd2xx\dll\i386 -lftd2xx
          LIBS += -L../LibFT4222-v1.4.7\imports\LibFT4222\dll\i386 -lLibFT4222
          QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\LibFT4222-v1.4.7\imports\LibFT4222\dll\i386\LibFT4222.dll wfweb-debug $$escape_expand(\\n\\t))
        }
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\portaudio\msvc\win32\Debug\portaudio_x86.dll wfweb-debug $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\opus\win32\VS2015\win32\DebugDLL\opus-0.dll wfweb-debug $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c xcopy /s/y rigs\*.* wfweb-debug\rigs\*.* $$escape_expand(\\n\\t))
      }
    }
    DESTDIR = wfweb-debug
  }
} else {
  # For Release builds only:
  linux:QMAKE_CXXFLAGS += -s
  linux:QMAKE_CXXFLAGS += -fvisibility=hidden
  linux:QMAKE_CXXFLAGS += -fvisibility-inlines-hidden
  linux:QMAKE_CXXFLAGS += -faligned-new
  linux:QMAKE_LFLAGS += -O2 -s

  win32 {
    isEmpty(VCPKG_DIR) {
      contains(QMAKE_TARGET.arch, x86_64) {
        LIBS += -L../opus/win32/VS2015/x64/ReleaseDLL/
        LIBS += -L../portaudio/msvc/X64/Release/ -lportaudio_x64
        contains(DEFINES,FTDI_SUPPORT){
          LIBS += -L../LibFT4222-v1.4.7\imports\ftd2xx\dll\amd64 -lftd2xx
          LIBS += -L../LibFT4222-v1.4.7\imports\LibFT4222\dll\amd64 -lLibFT4222-64
          QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\LibFT4222-v1.4.7\imports\LibFT4222\dll\amd64\LibFT4222-64.dll wfweb-release $$escape_expand(\\n\\t))
        }
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\portaudio\msvc\x64\Release\portaudio_x64.dll wfweb-release $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\opus\win32\VS2015\x64\ReleaseDLL\opus-0.dll wfweb-release $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c xcopy /s/y rigs\*.* wfweb-release\rigs\*.* $$escape_expand(\\n\\t))
      } else {
        LIBS += -L../opus/win32/VS2015/win32/ReleaseDLL/
        LIBS += -L../portaudio/msvc/Win32/Release/ -lportaudio_x86
        contains(DEFINES,FTDI_SUPPORT){
          LIBS += -L../LibFT4222-v1.4.7\imports\ftd2xx\dll\i386 -lftd2xx
          LIBS += -L../LibFT4222-v1.4.7\imports\LibFT4222\dll\i386 -lLibFT4222
          QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\LibFT4222-v1.4.7\imports\LibFT4222\dll\i386\LibFT4222.dll wfweb-release $$escape_expand(\\n\\t))
        }
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\portaudio\msvc\win32\Release\portaudio_x86.dll wfweb-release $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c copy /y ..\opus\win32\VS2015\win32\ReleaseDLL\opus-0.dll wfweb-release $$escape_expand(\\n\\t))
        QMAKE_POST_LINK +=$$quote(cmd /c xcopy /s/y rigs\*.* wfweb-release\rigs\*.* $$escape_expand(\\n\\t))
      }
    }
    DESTDIR = wfweb-release
  }
}


# RTAudio defines
win32:DEFINES += __WINDOWS_WASAPI__
#win32:DEFINES += __WINDOWS_DS__ # Requires DirectSound libraries
#linux:DEFINES += __LINUX_ALSA__
#linux:DEFINES += __LINUX_OSS__
linux:DEFINES += __LINUX_PULSE__
macx:DEFINES += __MACOSX_CORE__
!linux:SOURCES += ../rtaudio/RTAudio.cpp
!linux:HEADERS += ../rtaudio/RTAUdio.h
!linux:INCLUDEPATH += ../rtaudio
linux:LIBS += -lpulse -lpulse-simple -lrtaudio -lpthread

win32:INCLUDEPATH += ../portaudio/include

win32:LIBS += -lopus -lole32 -luser32
!win32:LIBS += -lportaudio

# The following define makes your compiler emit warnings if you use
# any feature of Qt which as been marked as deprecated (the exact warnings
# depend on your compiler). Please consult the documentation of the
# deprecated API in order to know how to port your code away from it.
DEFINES += QT_DEPRECATED_WARNINGS

# These defines are used for the resampler
equals(QT_ARCH, i386): DEFINES += USE_SSE
equals(QT_ARCH, i386): DEFINES += USE_SSE2
equals(QT_ARCH, arm): DEFINES += USE_NEON
DEFINES += OUTSIDE_SPEEX
DEFINES += RANDOM_PREFIX=wf

isEmpty(PREFIX) {
  PREFIX = /usr/local
}

# These defines are used for the Eigen library
DEFINES += EIGEN_MPL2_ONLY
DEFINES += EIGEN_DONT_VECTORIZE #Clear vector flags
equals(QT_ARCH, i386): win32:DEFINES += EIGEN_VECTORIZE_SSE3
equals(QT_ARCH, x86_64): DEFINES += EIGEN_VECTORIZE_SSE3

DEFINES += PREFIX=\\\"$$PREFIX\\\"

macx:INCLUDEPATH += /usr/local/include /opt/local/include /opt/homebrew/include
macx:LIBS += -L/usr/local/lib -L/opt/local/lib -L/opt/homebrew/lib

QMAKE_MACOSX_DEPLOYMENT_TARGET = 10.15
QMAKE_TARGET_BUNDLE_PREFIX = org.wfweb

macx{
    rigFiles.files = rigs
    rigFiles.path = Contents/MacOS
    QMAKE_BUNDLE_DATA += rigFiles
}

unix:rigs.files = rigs/*
unix:rigs.path = $$PREFIX/share/wfview/rigs
INSTALLS += rigs

!win32:DEFINES += HOST=\\\"`hostname`\\\" UNAME=\\\"`whoami`\\\"

# The commit and the +dev build id come from a generated header, not a -D.
include($$PWD/buildid.pri)

win32:DEFINES += HOST=\\\"wfweb.org\\\"
win32:DEFINES += UNAME=\\\"build\\\"


RESOURCES += resources/web.qrc

unix:target.path = $$PREFIX/bin
INSTALLS += target

unix:systemd.files = systemd/wfweb@.service
unix:systemd.path = $$PREFIX/lib/systemd/system
INSTALLS += systemd

unix:systemduser.files = systemd/wfweb.service
unix:systemduser.path = $$PREFIX/lib/systemd/user
INSTALLS += systemduser

linux:LIBS += -L./ -lopus
macx:LIBS += -framework CoreAudio -framework CoreFoundation -lpthread -lopus -lssl -lcrypto

# RADE V2 (freedv/rade_c), the digital voice mode of FreeDV 3.x.  Mandatory.
# The submodule lives in resources/rade_c; override with RADE_DIR (env var or
# qmake arg).  Build it first, which also builds the Opus it needs (LPCNet /
# FARGAN, a patched 1.6.1) and the reference tools the tests use:
#   Linux/macOS: cmake -S resources/rade_c -B resources/rade_c/build -DCMAKE_BUILD_TYPE=Release
#                cmake --build resources/rade_c/build
#   Windows:     build.bat builds the custom Opus with MSVC
isEmpty(RADE_DIR): RADE_DIR = $$(RADE_DIR)
isEmpty(RADE_DIR): exists($$PWD/resources/rade_c/src/rade_api.h): RADE_DIR = $$PWD/resources/rade_c
isEmpty(RADE_DIR): error("RADE submodule not found - run: git submodule update --init resources/rade_c")
!exists($$RADE_DIR/src/rade_speech.h): error("$$RADE_DIR is not rade_c 2.x (no rade_speech.h) - run: git submodule update --init resources/rade_c")
isEmpty(RADE_BUILD): RADE_BUILD = $$RADE_DIR/build
OPUS_SRC = $$RADE_BUILD/build_opus-prefix/src/build_opus
OPUS_AUTOTOOLS = $$OPUS_SRC/.libs/libopus.a
OPUS_MSVC_LIB = $$RADE_BUILD/opus_msvc_build/Release/opus.lib
macx|win32 {
    # macOS/Windows: the library's sources are compiled into the binary, the
    # same list as upstream's rade_objects (src/CMakeLists.txt).  rade_api.c
    # serves V1 and V2 from one context, so the V1 files are needed to link
    # even though wfweb only opens V2.
    !exists($$OPUS_AUTOTOOLS):!exists($$OPUS_MSVC_LIB) {
        error("RADE's Opus is not built - run: cmake -S $$RADE_DIR -B $$RADE_BUILD -DCMAKE_BUILD_TYPE=Release && cmake --build $$RADE_BUILD")
    }
    DEFINES += IS_BUILDING_RADE_API=1
    # Windows: compiled in, not a DLL.  build.bat / CI patch rade_api.h so
    # RADE_STATIC empties RADE_EXPORT (upstream's is dllexport __stdcall).
    win32: DEFINES += RADE_STATIC=1
    # Opus internals (nnet, LPCNet, FARGAN, OSCE) for those sources, ahead
    # of the library's own directory as in upstream's build: both have a
    # kiss_fft.h and Opus's headers need Opus's.
    INCLUDEPATH += $$OPUS_SRC/dnn $$OPUS_SRC/celt $$OPUS_SRC/include $$OPUS_SRC $$OPUS_SRC/silk
    INCLUDEPATH += $$RADE_DIR/src
    SOURCES += \
        $$RADE_DIR/src/rade_api.c \
        $$RADE_DIR/src/rade_speech.c \
        $$RADE_DIR/src/rade_enc.c \
        $$RADE_DIR/src/rade_dec.c \
        $$RADE_DIR/src/rade_enc_data.c \
        $$RADE_DIR/src/rade_dec_data.c \
        $$RADE_DIR/src/rade_dsp.c \
        $$RADE_DIR/src/rade_ofdm.c \
        $$RADE_DIR/src/rade_bpf.c \
        $$RADE_DIR/src/rade_acq.c \
        $$RADE_DIR/src/rade_tx.c \
        $$RADE_DIR/src/rade_rx.c \
        $$RADE_DIR/src/rade_enc_v2.c \
        $$RADE_DIR/src/rade_dec_v2.c \
        $$RADE_DIR/src/rade_sync.c \
        $$RADE_DIR/src/rade_enc_v2_data.c \
        $$RADE_DIR/src/rade_dec_v2_data.c \
        $$RADE_DIR/src/rade_sync_data.c \
        $$RADE_DIR/src/rade_v2_ofdm.c \
        $$RADE_DIR/src/rade_tx_v2.c \
        $$RADE_DIR/src/rade_rx_v2.c
    win32-msvc* {
        # Two files need more than qmake's C rule gives MSVC, whose own C mode
        # has no _Static_assert (rade_rx_v2.c) and which looks for "kiss_fft.h"
        # next to every file up the include chain: Opus's freq.h, included
        # from rade_speech.c, got RADE's.  Opus's, given first, wins by the
        # include guard the two share.
        RADE_C11_SOURCES = $$RADE_DIR/src/rade_speech.c $$RADE_DIR/src/rade_rx_v2.c
        SOURCES -= $$RADE_C11_SOURCES
        rade_c11.name = rade_c11
        rade_c11.input = RADE_C11_SOURCES
        rade_c11.dependency_type = TYPE_C
        rade_c11.variable_out = OBJECTS
        rade_c11.output = ${QMAKE_VAR_OBJECTS_DIR}${QMAKE_FILE_BASE}$${first(QMAKE_EXT_OBJ)}
        rade_c11.commands = $$QMAKE_CC -c $(CFLAGS) $(INCPATH) /std:c11 \
            /FI$$shell_quote($$OPUS_SRC/config.h) /FI$$shell_quote($$OPUS_SRC/celt/kiss_fft.h) \
            /Fo${QMAKE_FILE_OUT} ${QMAKE_FILE_IN}
        QMAKE_EXTRA_COMPILERS += rade_c11
    }
    win32 {
        LIBS -= -lopus
        exists($$OPUS_MSVC_LIB): LIBS += $$OPUS_MSVC_LIB
        else: LIBS += $$OPUS_AUTOTOOLS
    } else {
        LIBS += $$OPUS_AUTOTOOLS
    }
} else {
    # Linux: the shared library, which carries its own Opus and exports only
    # rade_*; nothing of Opus's internals is used from here.
    !exists($$RADE_BUILD/src/librade.so) {
        error("RADE is not built - run: cmake -S $$RADE_DIR -B $$RADE_BUILD -DCMAKE_BUILD_TYPE=Release && cmake --build $$RADE_BUILD")
    }
    INCLUDEPATH += $$RADE_DIR/src
    LIBS += -L$$RADE_BUILD/src -lrade
    QMAKE_RPATHDIR += $$RADE_BUILD/src
}
# The callsign channel of RADE V2: FreeDV's own text layer, vendored
# (resources/rade-text/README-vendoring.md).
INCLUDEPATH += $$PWD/resources/rade-text
SOURCES += resources/rade-text/pipeline/rade_text.cpp
HEADERS += resources/rade-text/pipeline/rade_text.h

# Digital voice: the mode table, the modem that hosts a mode's codec, and the
# codecs.
SOURCES += src/dvmodes.cpp src/dvmodem.cpp src/dvengine.cpp src/dvcodecs.cpp src/radev2codec.cpp src/dvfile.cpp src/modemtxpacer.cpp
HEADERS += include/dvmodes.h include/dvmodem.h include/dvengine.h include/dvcodec.h include/miclevel.h include/levelmeter.h include/dvfile.h include/modemtxpacer.h
message("RADE V2 enabled ($$RADE_DIR)")

# RADE2-RX (N4IP; BSD-2-Clause, code and weights): the second receiver for
# RADE V2, chosen on the page.  Mandatory, like RADE:
#   git submodule update --init resources/rade2-rx
# Plain C with files and functions of the same names as rade_c's (it is a
# version of its receiver): compiled by a rule of its own, with only its own
# include directories, object files named r2x_*, and rename.h giving its
# functions a prefix.
RADE2RX_DIR = $$PWD/resources/rade2-rx
!exists($$RADE2RX_DIR/c/rx2.c): error("RADE2-RX submodule not found - run: git submodule update --init resources/rade2-rx")
INCLUDEPATH += $$PWD/resources/rade2-rx-shim
HEADERS += resources/rade2-rx-shim/rade2rx.h
RADE2RX_SOURCES = \
    $$RADE2RX_DIR/c/rx2.c \
    $$RADE2RX_DIR/c/voice.c \
    $$RADE2RX_DIR/c/text.c \
    $$RADE2RX_DIR/rx/src/rade_rx_v2.c \
    $$RADE2RX_DIR/rx/src/rade_v2_ofdm.c \
    $$RADE2RX_DIR/rx/src/rade_dsp.c \
    $$RADE2RX_DIR/rx/src/rade_bpf.c
RADE2RX_RENAME = $$PWD/resources/rade2-rx-shim/rename.h
rade2rx.name = rade2rx
rade2rx.input = RADE2RX_SOURCES
rade2rx.dependency_type = TYPE_C
rade2rx.depends = $$RADE2RX_RENAME
rade2rx.variable_out = OBJECTS
rade2rx.output = ${QMAKE_VAR_OBJECTS_DIR}r2x_${QMAKE_FILE_BASE}$${first(QMAKE_EXT_OBJ)}
# -O3 in every configuration: at -O2 GCC leaves the matrix product (mul.h)
# scalar and the receiver costs half as much again.  Never -ffast-math (the
# sources refuse it: they test for NaN).
rade2rx.commands = $$QMAKE_CC -c $(CFLAGS) -O3 -std=c11 -DRADE_NO_OPUS -include $$shell_quote($$RADE2RX_RENAME) \
    -I$$shell_quote($$RADE2RX_DIR/rx/src) -I$$shell_quote($$RADE2RX_DIR/c) ${QMAKE_FILE_IN} -o ${QMAKE_FILE_OUT}
# MSVC: C11 for its _Static_assert; the default /fp:precise.  Compiled by CI
# only.
win32-msvc*: rade2rx.commands = $$QMAKE_CC -c $(CFLAGS) /O2 /std:c11 /DRADE_NO_OPUS /FI$$shell_quote($$RADE2RX_RENAME) \
    /I$$shell_quote($$RADE2RX_DIR/rx/src) /I$$shell_quote($$RADE2RX_DIR/c) /Fo${QMAKE_FILE_OUT} ${QMAKE_FILE_IN}
QMAKE_EXTRA_COMPILERS += rade2rx
message("RADE2-RX enabled ($$RADE2RX_DIR)")

# Mondrian, Mondrian Lite, NORA V1 and NORA V2 (N4IP; MIT, code and weights).
# Two submodules, three C99 libraries of one file each with no dependency
# but libm.  Mandatory, like RADE:
#   git submodule update --init resources/mondrian-vocoder resources/nora-vocoder
MONDRIAN_DIR = $$PWD/resources/mondrian-vocoder
NORA_DIR = $$PWD/resources/nora-vocoder
!exists($$MONDRIAN_DIR/c/mondrian.c): error("Mondrian submodule not found - run: git submodule update --init resources/mondrian-vocoder")
!exists($$NORA_DIR/v2/c/nora2.c): error("NORA submodule not found - run: git submodule update --init resources/nora-vocoder")
INCLUDEPATH += $$MONDRIAN_DIR/c $$NORA_DIR/c $$NORA_DIR/v2/c
SOURCES += src/mondriancodec.cpp src/dvweights.cpp
# The weights travel inside the binary (36 MB with PACE's) and are written to the cache
# directory when a mode is first switched on (src/dvweights.cpp).
RESOURCES += resources/dv-weights.qrc
# The libraries are compiled with the flags their author builds and tests
# them with, in every configuration: they are several times slower without
# optimisation, and -ffast-math is theirs alone, not the rest of wfweb's.
# Each .c includes its own rx.inc / notch.inc from its own directory.
VOCODER_SOURCES = \
    $$MONDRIAN_DIR/c/mondrian.c \
    $$NORA_DIR/c/nora.c \
    $$NORA_DIR/v2/c/nora2.c
# MSVC: their vector dot product is GCC's and Clang's alone, and without one
# Mondrian's receiver takes twice the CPU.  Compile patched copies, made in
# the build directory whenever qmake runs (resources/vocoder-msvc/README.md).
win32-msvc*:contains(QT_ARCH, x86_64) {
    VOCODER_SOURCES =
    for(lib, $$list(mondrian nora)) {
        LIB_SRC = $$PWD/resources/$${lib}-vocoder
        LIB_DIRS = c
        LIB_FILES = c/$${lib}.c
        equals(lib, nora) {
            LIB_DIRS += v2/c
            LIB_FILES += v2/c/nora2.c
        }
        LIB_TEXT = $$cat($$LIB_SRC/c/$${lib}.c, blob)
        !contains(LIB_TEXT, ".*_M_X64.*") {
            LIB_COPY = $$OUT_PWD/vocoder-msvc/$$lib
            for(dir, LIB_DIRS) {
                !system(xcopy /I /Y /Q $$shell_quote($$shell_path($$LIB_SRC/$$dir)) $$shell_quote($$shell_path($$LIB_COPY/$$dir)) >NUL): \
                    error("could not copy $$LIB_SRC/$$dir")
            }
            # The ceiling keeps git from finding wfweb's own repository, in
            # which it would skip these files without a word.  The sources
            # have CRLF line ends in some checkouts, the patches never do.
            !system(set "GIT_CEILING_DIRECTORIES=$$OUT_PWD/vocoder-msvc"&& git -C $$shell_quote($$LIB_COPY) apply --ignore-whitespace $$shell_quote($$PWD/resources/vocoder-msvc/$${lib}-vocoder.patch)): \
                error("resources/vocoder-msvc/$${lib}-vocoder.patch does not apply")
            LIB_SRC = $$LIB_COPY
        }
        for(file, LIB_FILES) {
            LIB_TEXT = $$cat($$LIB_SRC/$$file, blob)
            !contains(LIB_TEXT, ".*_M_X64.*"): error("$$LIB_SRC/$$file has no dot product for MSVC")
            VOCODER_SOURCES += $$LIB_SRC/$$file
        }
    }
    message("Mondrian and NORA for MSVC: $$VOCODER_SOURCES")
}
vocoder.name = vocoder
vocoder.input = VOCODER_SOURCES
vocoder.dependency_type = TYPE_C
vocoder.variable_out = OBJECTS
vocoder.output = ${QMAKE_VAR_OBJECTS_DIR}${QMAKE_FILE_BASE}$${first(QMAKE_EXT_OBJ)}
vocoder.commands = $$QMAKE_CC -c $(CFLAGS) -O3 -ffast-math -std=c99 ${QMAKE_FILE_IN} -o ${QMAKE_FILE_OUT}
# MSVC: C11 mode for `restrict` (a -D would also rewrite the
# __declspec(restrict) of its own headers); /fp:fast is its -ffast-math.
win32-msvc*: vocoder.commands = $$QMAKE_CC -c $(CFLAGS) /O2 /fp:fast /std:c11 /Fo${QMAKE_FILE_OUT} ${QMAKE_FILE_IN}
QMAKE_EXTRA_COMPILERS += vocoder
message("Mondrian and NORA enabled ($$MONDRIAN_DIR, $$NORA_DIR)")

# PACE V1 (N4IP; MIT, code and weights), the same kind of library in two C99
# files and the .inc files they include.  Mandatory, like RADE:
#   git submodule update --init resources/pace-vocoder
# The codec is the one above (src/mondriancodec.cpp).  A rule of its own, for
# its author's flags: -O3 and no -ffast-math, which he does not build or test
# it with.  Objects are named pace_*: net.c is too common a name.
PACE_DIR = $$PWD/resources/pace-vocoder
!exists($$PACE_DIR/c/pace.c): error("PACE submodule not found - run: git submodule update --init resources/pace-vocoder")
INCLUDEPATH += $$PACE_DIR/c
PACE_SOURCES = $$PACE_DIR/c/pace.c $$PACE_DIR/c/net.c
pacevoc.name = pacevoc
pacevoc.input = PACE_SOURCES
pacevoc.dependency_type = TYPE_C
pacevoc.variable_out = OBJECTS
pacevoc.output = ${QMAKE_VAR_OBJECTS_DIR}pace_${QMAKE_FILE_BASE}$${first(QMAKE_EXT_OBJ)}
pacevoc.commands = $$QMAKE_CC -c $(CFLAGS) -O3 -std=c99 ${QMAKE_FILE_IN} -o ${QMAKE_FILE_OUT}
# MSVC takes the libraries' plain C path (their vector code is GCC's and
# Clang's): about twice the CPU.  Compiled by CI only.
win32-msvc*: pacevoc.commands = $$QMAKE_CC -c $(CFLAGS) /O2 /std:c11 /Fo${QMAKE_FILE_OUT} ${QMAKE_FILE_IN}
QMAKE_EXTRA_COMPILERS += pacevoc
message("PACE enabled ($$PACE_DIR)")

# Spot reporters (FreeDV Reporter, PSK Reporter)
SOURCES += src/freedvreporter.cpp src/pskreporter.cpp
HEADERS += include/freedvreporter.h include/pskreporter.h include/spotreporter.h

# Dire Wolf packet modem (AX.25 / APRS) — always built.
# Dire Wolf expects these version macros from the build system.
DEFINES += MAJOR_VERSION=1 MINOR_VERSION=7 EXTRA_VERSION=\\\"wfweb\\\"
INCLUDEPATH += $$PWD/resources/direwolf/src $$PWD/resources/direwolf
# macOS libc has strlcpy/strlcat; tell direwolf.h so it skips its macro shim,
# which otherwise rewrites the SDK <string.h> declarations and breaks builds.
macx:DEFINES += HAVE_STRLCPY HAVE_STRLCAT
# MSVC doesn't predefine __WIN32__ (MinGW does), so direwolf.h would fall
# through to the POSIX branch and pull in <pthread.h>.  Force __WIN32__ on so
# every Direwolf source consistently takes its Windows code path (CRITICAL_SECTION
# in dlq.c, GetSystemTimeAsFileTime in dtime_now.c, etc.) — no pthread emulation
# needed.  The msvc-shim dir provides empty <unistd.h> / <regex.h> headers for
# the gratuitous POSIX includes upstream Direwolf left in the modem sources;
# none of the symbols those headers would declare are actually called.
win32-msvc {
    DEFINES += __WIN32__=1
    # MSVC's <math.h> hides M_PI etc. unless _USE_MATH_DEFINES is set
    # before the include — Direwolf's DSP code (gen_tone.c, dsp.c,
    # demod_afsk.c) uses M_PI directly.
    DEFINES += _USE_MATH_DEFINES
    INCLUDEPATH = $$PWD/resources/direwolf/msvc-shim $$INCLUDEPATH
}
# Vendored Dire Wolf C predates current warning hygiene; quiet the noise
# so wfweb's own C++ warnings stay readable.  Only affects C compilation
# (wfweb itself is C++), so genuine warnings in our code are unaffected.
# Scoped to GCC/clang — MSVC's cl.exe rejects these flags as "invalid numeric argument".
linux|macx|win32-g++ {
    QMAKE_CFLAGS += -Wno-write-strings -Wno-unused-parameter -Wno-sign-compare \
                    -Wno-old-style-declaration -Wno-type-limits -Wno-implicit-fallthrough
}
SOURCES += \
    resources/direwolf/src/ax25_pad.c \
    resources/direwolf/src/ax25_pad2.c \
    resources/direwolf/src/demod.c \
    resources/direwolf/src/demod_afsk.c \
    resources/direwolf/src/demod_9600.c \
    resources/direwolf/src/multi_modem.c \
    resources/direwolf/src/hdlc_rec.c \
    resources/direwolf/src/hdlc_rec2.c \
    resources/direwolf/src/hdlc_send.c \
    resources/direwolf/src/gen_tone.c \
    resources/direwolf/src/fcs_calc.c \
    resources/direwolf/src/dsp.c \
    resources/direwolf/src/dtime_now.c \
    resources/direwolf/src/rrbb.c \
    resources/direwolf/src/ax25_link.c \
    resources/direwolf/src/xid.c \
    resources/direwolf/src/dlq.c \
    resources/direwolf/wfweb_direwolf_stubs.c \
    resources/direwolf/wfweb_dw_server_shim.c \
    resources/direwolf/wfweb_tq.c
SOURCES += src/direwolfprocessor.cpp src/ax25linkprocessor.cpp src/aprsprocessor.cpp
HEADERS += include/direwolfprocessor.h include/ax25linkprocessor.h include/aprsprocessor.h

contains(DEFINES,FTDI_SUPPORT){
  win32:INCLUDEPATH += ../LibFT4222-v1.4.7\imports\LibFT4222\inc
  win32:INCLUDEPATH += ../LibFT4222-v1.4.7\imports\ftd2xx
}

# vcpkg integration for Windows builds.
win32 {
    isEmpty(VCPKG_DIR): VCPKG_DIR = $$(VCPKG_DIR)
    !isEmpty(VCPKG_DIR) {
        INCLUDEPATH += $$VCPKG_DIR/include
        INCLUDEPATH += $$VCPKG_DIR/include/eigen3
        INCLUDEPATH += $$VCPKG_DIR/include/opus
        INCLUDEPATH += $$VCPKG_DIR/include/hidapi
        LIBS += -L$$VCPKG_DIR/lib
        LIBS += -lportaudio -lhidapi -llibssl -llibcrypto
    } else {
        INCLUDEPATH += ../opus/include
    }
}
!win32:!linux:INCLUDEPATH += ../opus/include
!linux:INCLUDEPATH += ../eigen
!linux:INCLUDEPATH += ../r8brain-free-src

INCLUDEPATH += include
INCLUDEPATH += src/audio
INCLUDEPATH += src/audio/resampler

SOURCES += \
    src/audio/adpcm/adpcm-dns.c \
    src/audio/adpcm/adpcm-lib.c \
    src/audio/audioconverter.cpp \
    src/audio/audiodevices.cpp \
    src/audio/audiohandlerbase.cpp \
    src/audio/audiohandlerpainput.cpp \
    src/audio/audiohandlerpaoutput.cpp \
    src/audio/audiohandlerqtinput.cpp \
    src/audio/audiohandlerqtoutput.cpp \
    src/audio/audiohandlerrtinput.cpp \
    src/audio/audiohandlerrtoutput.cpp \
    src/audio/audiohandlertciinput.cpp \
    src/audio/audiohandlertcioutput.cpp \
    src/audio/resampler/resample.c \
    src/radio/icomcommander.cpp \
    src/radio/icomserver.cpp \
    src/radio/icomudpaudio.cpp \
    src/radio/icomudpbase.cpp \
    src/radio/icomudpcivdata.cpp \
    src/radio/icomudphandler.cpp \
    src/radio/kenwoodcommander.cpp \
    src/radio/kenwoodserver.cpp \
    src/radio/yaesucommander.cpp \
    src/radio/yaesuserver.cpp \
    src/radio/yaesuudpaudio.cpp \
    src/radio/yaesuudpbase.cpp \
    src/radio/yaesuudpcat.cpp \
    src/radio/yaesuudpcontrol.cpp \
    src/radio/yaesuudpscope.cpp \
    src/cachingqueue.cpp \
    src/main.cpp\
    src/servermain.cpp \
    src/commhandler.cpp \
    src/rigcommander.cpp \
    src/rigidentities.cpp \
    src/logcategories.cpp \
    src/pttyhandler.cpp \
    src/tcpserver.cpp \
    src/keyboard.cpp \
    src/consolestatus.cpp \
    src/rigserver.cpp \
    src/rigctld.cpp \
    src/ft4222handler.cpp \
    src/rtpaudio.cpp \
    src/webserver.cpp \
    src/wsjtxmessage.cpp \
    src/logbook.cpp \
    src/memorystore.cpp \
    src/access.cpp

macx:SOURCES += src/tlsproxy.cpp


HEADERS  += \
    include/wfweb_version.h \
    include/servermain.h \
    src/audio/adpcm/adpcm-lib.h \
    src/audio/resampler/resample_neon.h \
    src/audio/resampler/speex_resampler.h \
    src/audio/resampler/arch.h \
    src/audio/resampler/resample_sse.h \
    include/audioconverter.h \
    include/audiodevices.h \
    include/audiohandler.h \
    include/audiohandlerbase.h \
    include/audiohandlerpainput.h \
    include/audiohandlerpaoutput.h \
    include/audiohandlerqtinput.h \
    include/audiohandlerqtoutput.h \
    include/audiohandlerrtinput.h \
    include/audiohandlerrtoutput.h \
    include/audiohandlertciinput.h \
    include/audiohandlertcioutput.h \
    include/cachingqueue.h \
    include/commhandler.h \
    include/ft4222handler.h \
    include/kenwoodcommander.h \
    include/rigcommander.h \
    include/icomcommander.h \
    include/icomserver.h \
    include/freqmemory.h \
    include/rigidentities.h \
    include/rtpaudio.h \
    include/logcategories.h \
    include/rigserver.h \
    include/rigctld.h \
    include/packettypes.h \
    include/tcpserver.h \
    include/audiotaper.h \
    include/keyboard.h \
    include/consolestatus.h \
    include/access.h \
    include/wfwebtypes.h \
    include/pttyhandler.h \
    include/icomudpaudio.h \
    include/icomudpbase.h \
    include/icomudpcivdata.h \
    include/icomudphandler.h \
    include/kenwoodserver.h \
    include/yaesucommander.h \
    include/yaesuserver.h \
    include/yaesuudpaudio.h \
    include/yaesuudpbase.h \
    include/yaesuudpcat.h \
    include/yaesuudpcontrol.h \
    include/yaesuudpscope.h \
    include/webserver.h \
    include/wsjtxmessage.h \
    include/logbook.h \
    include/memorystore.h

macx:HEADERS += include/tlsproxy.h
