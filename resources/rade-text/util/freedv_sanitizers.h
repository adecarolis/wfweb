// wfweb stand-in for freedv-backend's src/util/freedv_sanitizers.h.
//
// audio_spin_mutex.h (vendored unmodified) marks its lock-free members with
// FREEDV_NONBLOCKING, which upstream maps onto clang's real-time sanitizer
// attribute in sanitizer builds.  wfweb does not build with rtsan, so the
// marker is empty.

#ifndef WFWEB_RADE_TEXT_SANITIZERS_H
#define WFWEB_RADE_TEXT_SANITIZERS_H

#define FREEDV_NONBLOCKING
#define FREEDV_BEGIN_VERIFIED_SAFE
#define FREEDV_END_VERIFIED_SAFE

#endif // WFWEB_RADE_TEXT_SANITIZERS_H
