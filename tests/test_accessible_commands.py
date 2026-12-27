"""The screen reader page only sends commands the server knows.

/accessible.html is a second client of the server's WebSocket protocol
(ACCESSIBILITY.md).  A command renamed or removed in webServer::handleCommand
would leave one of its controls doing nothing, and a blind operator has no
picture to tell them so.  Every command the page can send must be handled by
the server and classified in access.cpp's capability table, as the standard
page's are (tests/test_access_table.py).  Source check, no server needed.
"""

import re
from pathlib import Path

from test_access_table import _classified, _handled

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "resources" / "web"


def _sent_by_the_page():
    js = (WEB / "accessible.js").read_text()
    html = (WEB / "accessible.html").read_text()
    names = set(re.findall(r"cmd:\s*'([A-Za-z0-9_]+)'", js))            # send({ cmd: 'setMode', ... })
    names |= set(re.findall(r"seatButton\([^,]+,\s*'([A-Za-z0-9_]+)'", js))  # the Seat section's buttons
    names |= set(re.findall(r'data-cmd="([A-Za-z0-9_]+)"', html))       # the level sliders
    return names


def _seat_commands():
    src = (ROOT / "src" / "webserver.cpp").read_text(errors="replace")
    start = src.index("void webServer::seatCommand(")
    return set(re.findall(r'type == "([A-Za-z0-9_]+)"', src[start:src.index("\n}\n", start)]))


def test_the_page_sends_only_commands_the_server_handles():
    sent = _sent_by_the_page()
    # Guards against the three patterns above no longer matching the page.
    for name in ("setFrequency", "setMode", "setPTT", "enableAudio", "enableMic", "seatTake", "setRfPower"):
        assert name in sent, f"{name} not found in accessible.js / accessible.html: the parser is out of date"
    handled = _handled() | _seat_commands()
    unknown = sorted(sent - handled)
    assert not unknown, f"sent by the accessible page but not handled by the server: {unknown}"
    unclassified = sorted(sent - _classified())
    assert not unclassified, f"sent by the accessible page but not in access.cpp's tables (Admin-only by default): {unclassified}"


def test_the_refusals_the_page_explains_are_real_commands():
    """refusal('setPTT') in accessible.js asks the server's own table whether
    a command would be refused; a misspelt name there is never refused."""
    js = (WEB / "accessible.js").read_text()
    asked = set(re.findall(r"refusal\('([A-Za-z0-9_]+)'\)", js))
    assert asked, "no refusal('...') call found in accessible.js"
    assert not sorted(asked - _classified()), f"not in access.cpp's tables: {sorted(asked - _classified())}"
