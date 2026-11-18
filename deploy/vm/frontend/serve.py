"""LAN deployment status for RevC. The only upstream request is HTTPS /healthz."""

import argparse
import http.client
import json
import socketserver
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class StatusServer(ThreadingHTTPServer):
    def server_bind(self):
        # An explicit LAN bind does not require a reverse DNS lookup.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


class StatusHandler(BaseHTTPRequestHandler):
    assets = {}
    backend_host = ""
    backend_port = 8433
    tls_context = None
    protocol_version = "HTTP/1.0"
    timeout = 5

    def reply(self, code, content_type, body):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/backend-health":
            code = 503
            status = b'{"status":"unavailable"}'
            connection = http.client.HTTPSConnection(
                self.backend_host, self.backend_port, timeout=2, context=self.tls_context
            )
            try:
                connection.request("GET", "/healthz", headers={"Accept": "application/json"})
                response = connection.getresponse()
                if response.status == 200 and json.loads(response.read(2048))["data"]["status"] == "ok":
                    code = 200
                    status = b'{"status":"ok"}'
            except (OSError, http.client.HTTPException, ValueError, TypeError, KeyError):
                pass
            finally:
                connection.close()
            self.reply(code, "application/json", status)
            return
        asset = self.assets.get(self.path)
        if asset is None:
            self.reply(404, "text/plain; charset=utf-8", b"Not found\n")
            return
        self.reply(200, *asset)

    def log_message(self, *_args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--listen", required=True)
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--backend-host", required=True)
    parser.add_argument("--backend-port", type=int, default=8433)
    parser.add_argument("--ca", required=True)
    args = parser.parse_args()
    here = Path(__file__).resolve().parent
    StatusHandler.assets = {
        "/": ("text/html; charset=utf-8", (here / "index.html").read_bytes()),
        "/style.css": ("text/css; charset=utf-8", (here / "style.css").read_bytes()),
        "/status.js": ("text/javascript; charset=utf-8", (here / "status.js").read_bytes()),
    }
    StatusHandler.backend_host = args.backend_host
    StatusHandler.backend_port = args.backend_port
    StatusHandler.tls_context = ssl.create_default_context(cafile=args.ca)
    with StatusServer((args.listen, args.port), StatusHandler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
