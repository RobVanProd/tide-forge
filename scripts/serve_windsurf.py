#!/usr/bin/env python3
"""Serve the windsurf simulator on this computer only.

    python scripts/serve_windsurf.py [--port 8137]

ES modules do not load from file://, and the MIME table of some systems maps .js
to text/plain, which browsers refuse for modules. Standard library only.
"""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

GAME = Path(__file__).resolve().parent.parent / "game"


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        "": "application/octet-stream",
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json",
        ".bin": "application/octet-stream",
        ".wasm": "application/wasm",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".webp": "image/webp",
        ".svg": "image/svg+xml",
    }

    def end_headers(self):
        # The files change while the game is being worked on.
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def list_directory(self, path):
        self.send_error(404, "No such file")

    def log_message(self, format, *args):
        # Only errors; a page load is about thirty requests.
        if len(args) > 1 and str(args[1])[:1] in "45":
            super().log_message(format, *args)


def make_server(port=8137, root=GAME):
    return ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=str(root)))


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--port", type=int, default=8137, help="0 picks a free port")
    args = parser.parse_args()
    if not (GAME / "index.html").is_file():
        parser.error(f"{GAME / 'index.html'} is missing")
    with make_server(args.port) as server:
        print(f"Windsurf simulator: http://127.0.0.1:{server.server_address[1]}/  (Ctrl+C stops it)", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
