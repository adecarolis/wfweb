"""Mock Kenwood radio (CAT over a PTY) for the serial code path of the Kenwood
commander, answering as a TS-590SG.

``FA`` and ``FB`` are VFO A and VFO B, whichever is in use; ``FR`` picks the
VFO in use and the ``IF`` status reports it, as on the real rig. Commands the
mock does not know are logged and not answered.

Usage::

    mock = KenwoodMockRadio()
    mock.start()
    # wfweb --serial-port <mock.port_path> --manufacturer 1
    mock.stop()
"""

from __future__ import annotations

import re

from mock_yaesu_radio import YaesuMockRadio

TS590SG_ID = "023"


class KenwoodMockRadio(YaesuMockRadio):
    def __init__(self, model_id: str = TS590SG_ID) -> None:
        super().__init__(model_id)
        self.vfo = {"A": 14_250_000, "B": 7_200_000}
        self.modes = {"A": "2", "B": "1"}      # MD: 1 = LSB, 2 = USB
        self.selected = "A"

    def answer(self, cmd: str) -> str | None:
        other = "B" if self.selected == "A" else "A"
        if cmd == "ID":
            return f"ID{self.model_id}"
        if cmd == "PS":
            return "PS1"
        if cmd == "AI":
            return "AI0"
        if m := re.fullmatch(r"F([AB])", cmd):
            return f"F{m.group(1)}{self.vfo[m.group(1)]:011d}"
        if m := re.fullmatch(r"F([AB])(\d{11})", cmd):
            self.vfo[m.group(1)] = int(m.group(2))
            return None
        if cmd == "FR":
            return f"FR{'AB'.index(self.selected)}"
        if m := re.fullmatch(r"FR([01])", cmd):
            self.selected = "AB"[int(m.group(1))]
            return None
        if cmd == "VV":                        # A=B: the one in use to the other
            self.vfo[other] = self.vfo[self.selected]
            self.modes[other] = self.modes[self.selected]
            return None
        if cmd == "MD":
            return f"MD{self.modes[self.selected]}"
        if m := re.fullmatch(r"MD(\d)", cmd):
            self.modes[self.selected] = m.group(1)
            return None
        if cmd == "IF":
            return (f"IF{self.vfo[self.selected]:011d}" + " " * 5 + "+0000" + "00" + "000"
                    + "0" + self.modes[self.selected] + str("AB".index(self.selected))
                    + "0" + "0" + "0" + "00" + "0")
        return None
