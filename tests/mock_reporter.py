"""A stand-in for a reporter service that speaks the FreeDV Reporter's protocol
(Socket.IO 4 over a WebSocket): qso.freedv.org, or hamdv.rfcake.com, the map
of Mondrian and NORA stations.  Nobody is to try a program against the live
maps, so the tests give the server this one instead (WFWEB_HAMDV_URL,
WFWEB_FREEDV_REPORTER_URL).  Used by tests/test_hamdv_reporter.py and by
tests/rade_lan_bench.py --reporter."""

import json
import threading
import time


class MockMap:
    """A stand-in for a reporter service: Engine.IO open, the sign-on answered
    (or refused), every text the client sends kept with the connection it
    came on."""

    def __init__(self, port):
        from websockets.sync.server import serve
        self.port = port
        self.refuse = None              # a message: the next sign-ons are refused with it
        self.lock = threading.Lock()
        self.conns = []                 # one dict per connection, oldest first
        self._server = serve(self._handle, "127.0.0.1", self.port)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    @property
    def url(self):
        return f"ws://127.0.0.1:{self.port}/socket.io/?EIO=4&transport=websocket"

    def stop(self):
        self._server.shutdown()

    def _handle(self, ws):
        conn = {"ws": ws, "path": ws.request.path, "signon": None, "events": [],
                "times": [], "pongs": 0, "open": True}
        with self.lock:
            self.conns.append(conn)
        try:
            ws.send('0{"sid":"mock","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":8000}')
            for text in ws:
                if text.startswith("40"):
                    conn["signon"] = json.loads(text[2:])
                    if self.refuse:
                        ws.send("44" + json.dumps({"message": self.refuse}))
                        ws.close()
                        break
                    ws.send('40{"sid":"mock-ns"}')
                    ws.send('42["connection_successful"]')
                elif text.startswith("42"):
                    name, data = json.loads(text[2:])
                    with self.lock:
                        conn["events"].append((name, data))
                        conn["times"].append(time.monotonic())
                elif text == "3":
                    conn["pongs"] += 1
        except Exception:
            pass
        finally:
            conn["open"] = False

    # --- what the tests ask ---

    def count(self):
        with self.lock:
            return len(self.conns)

    def last(self):
        with self.lock:
            return self.conns[-1] if self.conns else None

    def wait_conn(self, n, timeout=10.0):
        """The n-th connection (1-based), once it has signed on."""
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            with self.lock:
                if len(self.conns) >= n and self.conns[n - 1]["signon"] is not None:
                    return self.conns[n - 1]
            time.sleep(0.05)
        raise AssertionError(f"no sign-on on connection {n} within {timeout} s "
                             f"({self.count()} connection(s) so far)")

    def wait_event(self, conn, pred, what, timeout=10.0, start=0):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            with self.lock:
                for i, (name, data) in enumerate(conn["events"][start:], start):
                    if pred(name, data):
                        return i, data
            time.sleep(0.05)
        with self.lock:
            got = list(conn["events"])
        raise AssertionError(f"{what}: not sent within {timeout} s; got {got}")

    def wait_closed(self, conn, what, timeout=10.0):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            if not conn["open"]:
                return
            time.sleep(0.05)
        raise AssertionError(f"{what}: the connection is still open after {timeout} s")
