#!/usr/bin/env python3
"""A serial port behind a WebSocket, for driving the Standalone page on a
real radio from an automated browser (tests/dv_onair_standalone.mjs).

Web Serial needs a person at the port picker, which no headless browser has.
The test page gets a navigator.serial whose one port talks to this bridge
instead: binary messages are the port's bytes both ways, a text message
{"open": baud} opens the device and {"close": true} closes it.  Everything
else in the page (the CI-V codec, the audio devices, the modems) is the real
thing.

    uv run --with websockets --with pyserial tests/serial_ws_bridge.py /dev/ttyUSB0 [port]
"""
import json, sys, threading
import serial
from websockets.sync.server import serve

DEV = sys.argv[1] if len(sys.argv) > 1 else '/dev/ttyUSB0'
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8765


def handle(ws):
    ser = None
    stop = threading.Event()

    def pump():
        while not stop.is_set():
            try:
                data = ser.read(ser.in_waiting or 1)
            except Exception:
                return
            if data:
                try:
                    ws.send(data)
                except Exception:
                    return

    try:
        for m in ws:
            if isinstance(m, str):
                j = json.loads(m)
                if 'open' in j:
                    if ser:
                        stop.set(); ser.close()
                    stop = threading.Event()
                    # RTS/DTR low: on Icom's USB port they may be the key.
                    ser = serial.Serial()
                    ser.port = DEV; ser.baudrate = int(j['open']); ser.timeout = 0.02
                    ser.rts = False; ser.dtr = False
                    ser.open()
                    threading.Thread(target=pump, daemon=True).start()
                    ws.send(json.dumps({'opened': ser.baudrate}))
                elif j.get('close') and ser:
                    stop.set(); ser.close(); ser = None
                    ws.send(json.dumps({'closed': True}))
            elif ser:
                ser.write(m)
    finally:
        stop.set()
        if ser:
            ser.close()


print(f"bridge: {DEV} on ws://127.0.0.1:{PORT}", flush=True)
with serve(handle, '127.0.0.1', PORT, max_size=None) as s:
    s.serve_forever()
