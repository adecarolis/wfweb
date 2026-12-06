"""rigctld while the rig is off: commands that change the rig are refused, and
nothing a client sent while it was off reaches the rig once it is back on.

With the rig off the server leaves only the slow power probe in the queue,
one item every 2 s. A set queued then (F, T 1...) used to be answered RPRT 0
and written to the cache, so a client reading it back saw what it asked for;
the backlog went out one item a tick to a rig that could not hear it, and
whatever was left went out at full speed once the rig came back on: the rig
stepped through stale frequencies, and could have keyed up on a T 1.

The rig is switched on by hand here (the mock starts answering again), as
an operator does on the front panel; the server finds it with its probe.
"""
import os
import subprocess
import time

import pytest
from conftest import (WFWEB_BIN, SerialMockRadio, _find_free_port, _stop_wfweb, _wait_for_cache,
                      _wait_for_connected)
from test_rigctld_power import IC7300, _rigctl, _wait

RIG_EPOWER = 20   # Hamlib: "Rig not powered on"


class PowerDownRadio(SerialMockRadio):
    """An IC-7300 on USB that powers down as the real one does: for a moment it
    answers FA to whatever it gets, then it is silent until it is switched on
    again. On a Raspberry Pi with wfweb 0.9.6 the server logged five FAs within
    150 ms of the power button, "Multiple consecutive FA errors - radio likely
    powered off", and then no reply at all, not even to an F a minute later.
    That run of FA is how icomCommander finds the rig off; it then looks for it
    to come back on a run of valid replies."""

    FA_AT_POWER_DOWN = 8
    fa_left = 0

    def switch_off(self):
        self.fa_left = self.FA_AT_POWER_DOWN
        self.powered = False

    def dispatch_civ(self, cmd, payload, from_addr):
        if not self.powered and self.fa_left > 0 and not (cmd == 0x18 and payload[:1] == b"\x01"):
            self.fa_left -= 1
            return self.civ_nak(from_addr, self._radio_addr)
        return super().dispatch_civ(cmd, payload, from_addr)


@pytest.fixture(scope="module")
def usb_rig():
    if not WFWEB_BIN.exists():
        pytest.skip(f"wfweb binary not found at {WFWEB_BIN}")
    mock = PowerDownRadio(radio_addr=IC7300)
    mock.start()
    web_port = _find_free_port()
    port = _find_free_port()
    home = "/tmp/wfweb-test-rig-off"
    os.makedirs(home, exist_ok=True)
    env = os.environ.copy()
    env["HOME"] = home
    proc = subprocess.Popen(
        [str(WFWEB_BIN), "-p", str(web_port), "--serial-port", mock.port_path, "--civ", hex(IC7300),
         "--rigctld-port", str(port), "-l", os.path.join(home, "wfweb.log")],
        stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT, env=env)
    rest = f"http://127.0.0.1:{web_port + 1}/api/v1/radio"
    if not (_wait_for_connected(f"{rest}/info") and _wait_for_cache(f"{rest}/status")):
        _stop_wfweb(proc)
        mock.stop()
        pytest.fail("wfweb (USB) did not connect to the mock")
    yield mock, port
    _stop_wfweb(proc)
    mock.stop()


def _bodies(mock, mark):
    return [bytes(f).lstrip(b"\xfe") for f in mock.civ_log[mark:]]


def _freq_sets(bodies):
    """Frequencies of the 05 / 25 0x frames with a value (sets) among bodies."""
    out = []
    for b in bodies:
        # to, from, 05, 5 BCD bytes, FD  /  to, from, 25, 0x, 5 BCD bytes, FD
        if len(b) == 9 and b[2] == 0x05:
            data = b[3:8]
        elif len(b) == 10 and b[2] == 0x25:
            data = b[4:9]
        else:
            continue
        hz = 0
        for i, byte in enumerate(data):
            hz += ((byte >> 4) * 10 + (byte & 0x0F)) * 10 ** (2 * i)
        out.append(hz)
    return out


def _ptt_on(bodies):
    return [b for b in bodies if b[2:6] == b"\x1c\x00\x01\xfd"]


def test_commands_sent_while_the_rig_is_off(usb_rig):
    mock, port = usb_rig
    mock.set_frequency(7_074_000)
    assert _wait(lambda: _rigctl(port, "f") == ["7074000"], 10), _rigctl(port, "f")

    # The operator switches the rig off at the front panel: the polling gets a
    # few FA, and after five in a row the server takes the rig for off.
    mock.switch_off()
    assert _wait(lambda: _rigctl(port, "\\get_powerstat") == ["0"], 15), "the server did not find the rig off"
    time.sleep(3.0)

    # Turning the dial in a logger, and a key-down, with the rig off.
    replies = {}
    for hz in range(3_700_000, 3_712_000, 1_000):
        replies[f"F {hz}"] = _rigctl(port, f"F {hz}")
    replies["T 1"] = _rigctl(port, "T 1")
    read_back = _rigctl(port, "f")

    # The operator switches the rig on at the front panel.
    mark = len(mock.civ_log)
    mock.powered = True
    # A logger keeps reading the frequency (the server asks the rig on each
    # read of a stale value): that is what finds the rig on again.
    t0 = time.monotonic()
    assert _wait(lambda: _rigctl(port, "f") and _rigctl(port, "\\get_powerstat") == ["1"], 60, step=0.5), \
        "the server did not find the rig on"
    found_after = time.monotonic() - t0
    print(f"the rig was found on {found_after:.1f} s after it was switched on")
    time.sleep(3.0)
    after_on = _bodies(mock, mark)

    stale = [hz for hz in _freq_sets(after_on) if 3_700_000 <= hz < 3_712_000]
    keyed = _ptt_on(after_on)
    refused = all(r == [f"RPRT -{RIG_EPOWER}"] for r in replies.values())
    assert not stale and not keyed and refused and read_back == ["7074000"], (
        f"replies while off: {replies}; f read back {read_back}; "
        f"after power-on the rig got {len(stale)} frequency sets from then ({stale[:5]}...) "
        f"and {len(keyed)} PTT-on frames; the rig was found on {found_after:.0f} s after it was switched on")
