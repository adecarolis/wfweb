"""Browser-style WebSocket client for the server tests.

Shared by the contest keyer tests (and, on dev, by test_ptt.py, which keeps
its own copy until the branches meet): WSS on the web port when TLS is on
(the default), plain WS on the REST port otherwise.
"""


def ws_connect(web_port):
    import ssl
    from websockets.sync.client import connect

    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        return connect(f"wss://127.0.0.1:{web_port}", ssl=ctx, open_timeout=5)
    except Exception:
        return connect(f"ws://127.0.0.1:{web_port + 1}", open_timeout=5)


_ws_connect = ws_connect
