"""Throwaway static file server with CORS, for the browser smoke tests.

    python3 -I tests/cors_http_server.py PORT DIR

Like `python3 -m http.server PORT -d DIR` (binds 127.0.0.1), plus
`Access-Control-Allow-Origin: *` and `Cache-Control: no-store`, so a page on
one local port can fetch voice models from a mirror on another the way it
fetches them from Hugging Face.
"""

import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):  # quiet
        pass


def main() -> int:
    port, directory = int(sys.argv[1]), sys.argv[2]
    with ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=directory)) as httpd:
        httpd.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
