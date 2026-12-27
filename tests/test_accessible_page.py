"""The screen reader page (/accessible.html, ACCESSIBILITY.md) in a browser.

tests/accessible_browser.mjs drives the page the way its operator does, by
keyboard and by what the two live regions say, and reads what a screen reader
is given: Chromium's accessibility tree and axe-core's rules.  Three parts:

- an open server on an IC-7300 mock of its own: frequency, tuning, mode,
  filter, VFO and split, levels, meters, RX audio, microphone, transmit;
- a Shared Station: sign-in, the seat between two operators, a listener,
  change password, sign out;
- the same station letting visitors listen.

What it cannot tell is whether the page is good to operate by ear: that
takes a screen reader and somebody who uses one every day.

Needs node, playwright-core and a Chromium; skipped without them, like the
other browser tests.  axe-core is fetched once from the npm registry into
~/.cache/wfweb-tests/axe and pinned by hash; offline, the rest still runs.
"""

from __future__ import annotations

import hashlib
import io
import os
import shutil
import subprocess
import tarfile
import time
import urllib.request
from pathlib import Path

import pytest

from conftest import (_find_free_port, _launch_wfweb, _run_on_loop, _stop_wfweb,
                      launch_shared_wfweb, set_cookie)
from mock_radio import MockIcomRadio

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "tests" / "accessible_browser.mjs"

# axe-core (Deque, MPL-2.0): used by the test only, never shipped.
AXE_VERSION = "4.14.1"
AXE_URL = f"https://registry.npmjs.org/axe-core/-/axe-core-{AXE_VERSION}.tgz"
AXE_SHA256 = "29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c"   # package/axe.min.js

PASSWORDS = {"clubadmin": "club-admin-pw-2026", "op1": "operator-pw-one", "op2": "operator-pw-two",
             "lis": "listener-pw-1"}
ROLES = {"op1": "operate", "op2": "operate", "lis": "listen"}


def _axe():
    """axe.min.js from the cache, fetched once; None offline."""
    path = Path.home() / ".cache" / "wfweb-tests" / "axe" / f"axe-{AXE_VERSION}.min.js"
    if not path.exists():
        try:
            with urllib.request.urlopen(AXE_URL, timeout=30) as r:
                data = r.read()
        except OSError:
            return None
        with tarfile.open(fileobj=io.BytesIO(data)) as tar:
            script = tar.extractfile("package/axe.min.js").read()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(script)
    if hashlib.sha256(path.read_bytes()).hexdigest() != AXE_SHA256:
        path.unlink()
        pytest.fail("axe-core does not have the pinned hash; removed from the cache")
    return path


def _node(*args, timeout=600, env=None):
    return subprocess.run(["node", str(SCRIPT), *args], check=False, capture_output=True, text=True,
                          timeout=timeout, env={**os.environ, **(env or {})})


def _run(part, env):
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    probe = _node("--probe", timeout=60)
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium: " + probe.stdout.strip())
    axe = _axe()
    if axe is not None:
        env = {**env, "WFWEB_AXE": str(axe)}
    result = _node("--part", part, env=env)
    assert result.returncode == 0, result.stdout + result.stderr
    if axe is None:
        print("axe-core not in the cache and no network: its rules were not run")


@pytest.fixture(scope="module")
def open_server(event_loop, tmp_path_factory):
    """A mock and a server for this module alone: the page swaps the VFOs,
    copies A to B, switches split and keys, which the session's shared
    IC-7300 mock should not be left with."""
    mock = MockIcomRadio(radio_addr=0x94)
    _run_on_loop(event_loop, mock.start())
    proc, web_port = _launch_wfweb(mock, event_loop, _find_free_port(), "0x94",
                                   str(tmp_path_factory.mktemp("a11y-open")))
    yield web_port
    _stop_wfweb(proc)
    _run_on_loop(event_loop, mock.stop())


@pytest.fixture(scope="module")
def shared_server(event_loop, tmp_path_factory):
    mock = MockIcomRadio(radio_addr=0x98)
    _run_on_loop(event_loop, mock.start())
    s = launch_shared_wfweb(mock, event_loop, tmp_path_factory.mktemp("a11y-shared"))
    r = s.post("/api/v1/auth/setup", {"code": s.setup_code(), "username": "clubadmin",
                                       "password": PASSWORDS["clubadmin"], "callsign": "K1FM"})
    assert r.status_code == 200, r.text
    s.admin_cookie, _ = set_cookie(r)
    for name, role in ROLES.items():
        r = s.post("/api/v1/shared/users", {"username": name, "password": PASSWORDS[name], "role": role},
                   cookie=s.admin_cookie)
        assert r.status_code == 201, r.text
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        j = s.get("/api/v1/radio/info", cookie=s.admin_cookie).json()
        if (j.get("info", j)).get("connected"):
            break
        time.sleep(0.3)
    else:
        pytest.fail("rig never connected")
    yield s
    _stop_wfweb(s.proc)
    _run_on_loop(event_loop, mock.stop())


def _accounts(*names):
    return {f"WFWEB_A11Y_{n.upper()}": f"{n}:{PASSWORDS[n]}" for n in names}


def test_accessible_page_open_server(open_server):
    _run("open", {"WFWEB_A11Y_URL": f"https://127.0.0.1:{open_server}/",
                  "WFWEB_A11Y_REST": f"http://127.0.0.1:{open_server + 1}"})


def test_accessible_page_shared_station(shared_server):
    _run("shared", {"WFWEB_A11Y_URL": shared_server.https + "/", **_accounts("op1", "op2", "lis")})


def test_accessible_page_visitor(shared_server):
    s = shared_server
    r = s.req("PUT", "/api/v1/shared/policy", json={"anonymous": "listen"}, cookie=s.admin_cookie)
    assert r.status_code == 200, r.text
    try:
        _run("visitor", {"WFWEB_A11Y_URL": s.https + "/", **_accounts("op2")})
    finally:
        s.req("PUT", "/api/v1/shared/policy", json={"anonymous": "none"}, cookie=s.admin_cookie)
