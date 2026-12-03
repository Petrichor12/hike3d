"""Local dev server for Hike3D: serves this folder with caching disabled so edits show up on refresh.

Usage:  python serve.py [port]      (default port 8765, then open http://localhost:8765)
"""
import functools
import http.server
import os
import sys
import webbrowser


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".gpx": "application/gpx+xml", ".webmanifest": "application/manifest+json"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("Document-Policy", "js-profiling")  # lets the JS Self-Profiling API run locally (perf work)
        super().end_headers()

    def log_message(self, fmt, *args):  # quieter console
        if "404" in (fmt % args):
            super().log_message(fmt, *args)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    root = os.path.dirname(os.path.abspath(__file__))
    handler = functools.partial(NoCacheHandler, directory=root)
    with http.server.ThreadingHTTPServer(("127.0.0.1", port), handler) as httpd:
        url = f"http://localhost:{port}"
        print(f"Hike3D running at {url}  (Ctrl+C to stop)")
        if "--open" in sys.argv:
            webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
