"""Contest clip library ("letters files") on the server.

Short 12 kHz mono 16-bit WAV clips of letters, digits and "stroke" that the
page splices into spoken callsigns, stored under <AppData>/contest-clips/
with an index.json and shared by every browser through
``/api/v1/contest/clips``.  Every change is broadcast as
``contestClipsChanged`` and ``rigInfo`` carries the index.
"""

import json
import math
import struct

import pytest
import requests

from conftest import ws_connect as _ws_connect


def _wav(ms=300, rate=12000, channels=1, bits=16, fmt=1, freq=700.0):
    """A plain 44-byte-header PCM WAV with a sine tone."""
    n = rate * ms // 1000
    frames = bytearray()
    for i in range(n):
        v = int(12000 * math.sin(2 * math.pi * freq * i / rate))
        frames += struct.pack("<h", v) * channels
    block = channels * bits // 8
    header = b"RIFF" + struct.pack("<I", 36 + len(frames)) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, fmt, channels, rate, rate * block, block, bits)
    header += b"data" + struct.pack("<I", len(frames))
    return bytes(header) + bytes(frames)


def _base(rest_url):
    return rest_url.removesuffix("/radio") + "/contest/clips"


def _index(rest_url):
    r = requests.get(_base(rest_url), timeout=5)
    assert r.status_code == 200
    return r.json()["clips"]


def _recv_type(ws, wanted, tries=40):
    for _ in range(tries):
        msg = ws.recv(timeout=5)
        if isinstance(msg, bytes):
            continue
        obj = json.loads(msg)
        if obj.get("type") == wanted:
            return obj
    pytest.fail(f"no {wanted} message received")


def _put(rest_url, name, body, **params):
    return requests.put(f"{_base(rest_url)}/{name}.wav", data=body, params=params,
                        headers={"Content-Type": "audio/wav"}, timeout=10)


def test_clip_put_get_delete(rest_url):
    base = _base(rest_url)
    wav = _wav(300)
    r = _put(rest_url, "K", wav, source="tts", voice="en_US-lessac-low")
    assert r.status_code == 200, r.text
    idx = r.json()["clips"]
    assert idx["K"]["source"] == "tts" and idx["K"]["voice"] == "en_US-lessac-low"
    assert idx["K"]["ms"] == 300
    assert idx["K"]["updated"].endswith("Z") and "T" in idx["K"]["updated"]
    assert _index(rest_url)["K"] == idx["K"]

    # Byte-exact readback.
    got = requests.get(f"{base}/K.wav", timeout=5)
    assert got.status_code == 200
    assert got.headers["Content-Type"].startswith("audio/wav")
    assert got.content == wav

    # source defaults to mic; a second pronunciation and digits are allowed.
    alt = _put(rest_url, "K_alt", _wav(120)).json()["clips"]["K_alt"]
    assert alt["source"] == "mic" and alt["voice"] == "" and alt["ms"] == 120
    idx = _put(rest_url, "7", _wav(200), voice="x").json()["clips"]
    assert idx["7"]["source"] == "mic" and idx["7"]["ms"] == 200 and idx["7"]["voice"] == "x"
    assert _put(rest_url, "stroke", _wav(150)).status_code == 200

    # rigInfo carries the index.
    info = requests.get(rest_url + "/info", timeout=5).json()
    info = info.get("info", info)
    assert set(info["contestClips"]) >= {"K", "K_alt", "7", "stroke"}

    # Delete: gone from the index and from the file endpoint.
    r = requests.delete(f"{base}/K.wav", timeout=5)
    assert r.status_code == 200 and "K" not in r.json()["clips"]
    assert "K" not in _index(rest_url)
    assert requests.get(f"{base}/K.wav", timeout=5).status_code == 404
    assert requests.delete(f"{base}/K.wav", timeout=5).status_code == 404
    for name in ("K_alt", "7", "stroke"):
        requests.delete(f"{base}/{name}.wav", timeout=5)


def test_clip_rejects_bad_wav_and_names(rest_url):
    base = _base(rest_url)
    # Wrong header / format / rate / channels / width.
    assert _put(rest_url, "A", b"not a wav at all" * 4).status_code == 400
    assert _put(rest_url, "A", _wav(100, rate=48000)).status_code == 400
    assert _put(rest_url, "A", _wav(100, channels=2)).status_code == 400
    assert _put(rest_url, "A", _wav(100, bits=8)).status_code == 400
    assert _put(rest_url, "A", _wav(100, fmt=3)).status_code == 400
    assert _put(rest_url, "A", b"").status_code == 400
    assert "A" not in _index(rest_url)

    # Bad names: lower case, two letters, path tricks, wrong extension.
    for bad in ("a", "AB", "A_ALT", "..", "%2e%2e%2fx", "index", "10", "A.mp3",
                "w_", "w_K", "w_k1fm", "w_K1FM.", "w_A_B", "w_" + "A" * 17, "W_K1FM", "w_K1/FM"):
        r = _put(rest_url, bad, _wav(100))
        assert r.status_code in (400, 404), bad
    assert requests.put(f"{base}/A", data=_wav(100), timeout=5).status_code in (400, 404)
    assert requests.get(f"{base}/Z.wav", timeout=5).status_code == 404

    # Size cap: just over 2 MB is refused, a large valid clip under it is not.
    assert _put(rest_url, "A", _wav(90000)).status_code == 400          # 2.16 MB
    r = _put(rest_url, "A", _wav(80000))                                # 1.92 MB
    assert r.status_code == 200 and r.json()["clips"]["A"]["ms"] == 80000
    requests.delete(f"{base}/A.wav", timeout=5)


def test_word_clips(rest_url):
    """A whole word in one recording: w_<WORD>, listed and served like a
    letter, and capped in number since the names are the client's."""
    base = _base(rest_url)
    try:
        for name in ("w_K1FM", "w_59", "w_CQ", "w_F-K1FM", "w_" + "A" * 16):
            r = _put(rest_url, name, _wav(300), source="mic")
            assert r.status_code == 200, (name, r.text)
            assert r.json()["clips"][name]["source"] == "mic"
        got = requests.get(f"{base}/w_K1FM.wav", timeout=5)
        assert got.status_code == 200 and got.content == _wav(300)
        # the cap counts word clips only, and replacing one is always allowed
        have = sum(1 for n in _index(rest_url) if n.startswith("w_"))
        for i in range(200 - have):
            assert _put(rest_url, f"w_X{i:03d}", _wav(20)).status_code == 200
        r = _put(rest_url, "w_ONEMORE", _wav(20))
        assert r.status_code == 400 and "Too many" in r.json()["error"]
        assert _put(rest_url, "w_K1FM", _wav(250)).status_code == 200
        assert _put(rest_url, "Q", _wav(100)).status_code == 200
        assert requests.delete(f"{base}/w_59.wav", timeout=5).status_code == 200
        assert _put(rest_url, "w_ONEMORE", _wav(20)).status_code == 200
    finally:
        for name in list(_index(rest_url)):
            if name.startswith("w_") or name == "Q":
                requests.delete(f"{base}/{name}.wav", timeout=5)
    assert not any(n.startswith("w_") for n in _index(rest_url))


def test_clip_change_is_broadcast(wfweb_instance, rest_url):
    pytest.importorskip("websockets")
    _, web_port = wfweb_instance
    ws = _ws_connect(web_port)
    try:
        info = _recv_type(ws, "rigInfo")
        assert "contestClips" in info and isinstance(info["contestClips"], dict)

        assert _put(rest_url, "Q", _wav(250), source="tts", voice="v1").status_code == 200
        changed = _recv_type(ws, "contestClipsChanged")
        assert changed["clips"]["Q"] == {"source": "tts", "voice": "v1", "ms": 250,
                                         "updated": changed["clips"]["Q"]["updated"]}

        requests.delete(f"{_base(rest_url)}/Q.wav", timeout=5)
        changed = _recv_type(ws, "contestClipsChanged")
        assert "Q" not in changed["clips"]
    finally:
        ws.close()


def test_clips_setting_in_keyer(rest_url):
    url = rest_url.removesuffix("/radio") + "/contest/keyer"
    k = requests.put(url, json={"clips": False}, timeout=5).json()["keyer"]
    assert k["clips"] is False
    k = requests.put(url, json={"clips": True}, timeout=5).json()["keyer"]
    assert k["clips"] is True
