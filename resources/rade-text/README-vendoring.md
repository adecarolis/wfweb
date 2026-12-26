# rade-text: the RADE V2 callsign channel

RADE V2 carries the station's callsign on a 25 bit/s auxiliary channel, one
BPSK symbol per 40 ms modem frame, for the whole over (RADE V1 put it in the
end-of-over frame).  The modem library (`resources/rade_c`) only moves the
symbols; the text layer on top is FreeDV's, and wfweb must use the same one to
exchange callsigns with FreeDV 3.x.  Its format is specified in
`docs/reporting-protocol.md` §1 of the upstream repository.

## Source

- Repository: https://github.com/freedv/freedv-backend
- Tag `v2.0.0`, commit `43761e38920012c790c4941e39e1b0b2a2cefd59`
  (the backend FreeDV 3.0.0 ships)
- Licence: BSD 2-Clause (`LICENSE` here)

## Files

Unmodified copies, at the same relative paths as upstream's `src/` so the
`#include "../util/..."` lines resolve:

| Here | Upstream |
|---|---|
| `pipeline/rade_text.h`, `pipeline/rade_text.cpp` | `src/pipeline/` |
| `pipeline/ldpc_code.h`, `pipeline/HRA_56_56.h` | `src/pipeline/` |
| `util/audio_spin_mutex.h` | `src/util/` |

wfweb's own stand-ins, for the two headers that would pull in the rest of the
backend:

| Here | Replaces | What it does |
|---|---|---|
| `util/logging/ulog.h` | microlog | `log_*()` compile to nothing: no output from library code |
| `util/freedv_sanitizers.h` | rtsan markers | `FREEDV_NONBLOCKING` is empty |

## Updating

Copy the five upstream files again from the new tag, keep the two stand-ins,
and update the tag and commit above.  Do not edit the upstream files: a change
in the text format is a change of what goes on the air.  Run
`tests/test_dv_interop.py` afterwards.
