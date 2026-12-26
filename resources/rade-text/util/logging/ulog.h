// wfweb stand-in for freedv-backend's src/util/logging/ulog.h.
//
// rade_text.cpp (vendored unmodified, see ../../README-vendoring.md) logs
// through microlog's log_*() macros.  wfweb has its own logging and must not
// write to stdout or stderr from library code (the terminal status page owns
// the screen), so they compile to nothing here.  The arguments are still
// type-checked by the compiler, never evaluated.

#ifndef WFWEB_RADE_TEXT_ULOG_H
#define WFWEB_RADE_TEXT_ULOG_H

#include <stdio.h>

#define WFWEB_ULOG_NOP(...) do { if (0) { (void)sizeof(printf(__VA_ARGS__)); } } while (0)

#define log_trace(...) WFWEB_ULOG_NOP(__VA_ARGS__)
#define log_debug(...) WFWEB_ULOG_NOP(__VA_ARGS__)
#define log_info(...)  WFWEB_ULOG_NOP(__VA_ARGS__)
#define log_warn(...)  WFWEB_ULOG_NOP(__VA_ARGS__)
#define log_error(...) WFWEB_ULOG_NOP(__VA_ARGS__)

#endif // WFWEB_RADE_TEXT_ULOG_H
