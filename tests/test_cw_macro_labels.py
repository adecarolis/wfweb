"""CW macro keys with labels on the server.

The CW bar's ten keys are edited as ``label,message`` lines; the server keeps
the text in ``[CW] Macro<n>`` and the label apart in ``[CW] Label<n>``.
``/api/v1/cw/macros`` and ``setCWMacros`` carry ``labels``, ``rigInfo`` has
``cwMacroLabels`` and ``cwMacrosChanged`` has ``labels``.  A client that sends
no labels keeps the ones there are; a label stays only on a key with text.
"""

import json

import pytest
import requests

from conftest import ws_connect as _ws_connect


def _url(rest_url):
    return rest_url.removesuffix("/radio") + "/cw/macros"


def _recv_type(ws, wanted, tries=60):
    for _ in range(tries):
        msg = ws.recv(timeout=5)
        if isinstance(msg, bytes):
            continue
        obj = json.loads(msg)
        if obj.get("type") == wanted:
            return obj
    pytest.fail(f"no {wanted} message received")


def test_rest_labels(rest_url):
    url = _url(rest_url)
    body = {"macros": {"1": "cq de [call]", "2": "5nn, tu", "5": "qrz?"},
            "labels": {"1": "CQ", "5": "QRZ", "7": "orphan"}}
    r = requests.put(url, json=body, timeout=5)
    assert r.status_code == 200
    got = requests.get(url, timeout=5).json()
    assert got["macros"] == {"1": "CQ DE [CALL]", "2": "5NN, TU", "5": "QRZ?"}
    assert got["labels"] == {"1": "CQ", "5": "QRZ"}, "a label without text is dropped"

    # the old body form (the macros object alone) keeps the labels
    r = requests.put(url, json={"1": "CQ TEST [CALL]", "5": "QRZ?"}, timeout=5)
    assert r.status_code == 200
    got = requests.get(url, timeout=5).json()
    assert got["labels"] == {"1": "CQ", "5": "QRZ"}

    # a label longer than 24 characters is cut
    requests.put(url, json={"macros": {"1": "A"}, "labels": {"1": "X" * 40}}, timeout=5)
    assert requests.get(url, timeout=5).json()["labels"] == {"1": "X" * 24}

    requests.put(url, json={"macros": {}, "labels": {}}, timeout=5)
    got = requests.get(url, timeout=5).json()
    assert got == {"macros": {}, "labels": {}}


def test_ws_labels_broadcast(wfweb_instance, rest_url):
    _, web_port = wfweb_instance
    ws = _ws_connect(web_port)
    try:
        info = _recv_type(ws, "rigInfo")
        assert "cwMacroLabels" in info
        ws.send(json.dumps({"cmd": "setCWMacros",
                            "macros": {"1": "CQ DE [CALL]", "5": "QRZ?"},
                            "labels": {"1": "CQ"}}))
        msg = _recv_type(ws, "cwMacrosChanged")
        assert msg["macros"] == {"1": "CQ DE [CALL]", "5": "QRZ?"}
        assert msg["labels"] == {"1": "CQ"}

        # an older page sends no labels: they stay
        ws.send(json.dumps({"cmd": "setCWMacros", "macros": {"1": "CQ CQ DE [CALL]", "5": "QRZ?"}}))
        msg = _recv_type(ws, "cwMacrosChanged")
        assert msg["labels"] == {"1": "CQ"}
    finally:
        ws.close()
        requests.put(_url(rest_url), json={"macros": {}, "labels": {}}, timeout=5)
