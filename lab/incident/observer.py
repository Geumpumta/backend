"""App-network Redis probe and private Alertmanager webhook for the disposable lab."""
import json
import os
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

events = []
lock = threading.Lock()


def reply(stream):
    line = stream.readline(4096)
    tag, value = line[:1], line[1:].rstrip(b"\r\n")
    if tag == b"+":
        return value.decode()
    if tag == b"$":
        length = int(value)
        if length < 0:
            raise ValueError("null bulk reply")
        payload = stream.read(length)
        if stream.read(2) != b"\r\n":
            raise ValueError("incomplete bulk reply")
        return payload.decode()
    if tag == b"*":
        return [reply(stream) for _ in range(int(value))]
    raise ValueError("invalid probe reply")


def query(host, port, *args):
    with socket.create_connection((host, port), timeout=.45) as sock, sock.makefile("rb") as stream:
        for parts in (("AUTH", os.environ["LAB_PASS"]), args):
            encoded = [p.encode() for p in parts]
            sock.sendall(("*%d\r\n" % len(parts)).encode() + b"".join(
                ("$%d\r\n" % len(p)).encode() + p + b"\r\n" for p in encoded))
            result = reply(stream)
        return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_body(self, data, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.end_headers()
        self.wfile.write(data.encode())

    def do_GET(self):
        if self.path == "/events":
            with lock:
                self.send_body(json.dumps(events), "application/json")
            return
        if self.path != "/metrics":
            self.send_error(404)
            return
        began = time.monotonic()
        discovered = reachable = 0
        primary_metrics = []
        try:
            host, port = query("sentinel-1", 26379, "SENTINEL", "get-master-addr-by-name", "ranking")
            discovered = 1
            primary_metrics.append(f"rank_discovered_primary_index {int(host.split('.')[-1]) - 10}")
            reachable = int(query(host, int(port), "PING") == "PONG")
        except (OSError, ValueError):
            pass
        probe_seconds = time.monotonic() - began
        for i in ((1, 2, 3) if os.environ.get("SAMPLE_SENTINELS") == "1" else ()):
            try:
                details = query(f"sentinel-{i}", 26379, "SENTINEL", "MASTER", "ranking")
                master = dict(zip(details[::2], details[1::2]))
                age = int(master["last-ok-ping-reply"])
                primary_metrics.append(f'rank_sentinel_last_ok_ping_ms{{sentinel="{i}"}} {age}')
            except (OSError, ValueError, KeyError):
                continue
        self.send_body(f"rank_sentinel_discovery_up {discovered}\nrank_app_redis_ping_up {reachable}\n"
                       f"rank_app_redis_probe_seconds {probe_seconds:.6f}\n"
                       + "\n".join(primary_metrics) + "\n", "text/plain; version=0.0.4")

    def do_POST(self):
        if self.path != "/alerts":
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with lock:
            for a in payload["alerts"]:
                events.append({"received": time.time_ns() // 1_000_000, "status": a["status"],
                               "labels": a["labels"], "startsAt": a["startsAt"], "endsAt": a["endsAt"],
                               "summary": a["annotations"].get("summary")})
        self.send_body("ok", "text/plain")


ThreadingHTTPServer(("0.0.0.0", 9125), Handler).serve_forever()
