#!/usr/bin/env python3
"""Web mixer for ALSA cards, proof of concept. Python stdlib only.

    python3 server.py                 # http://127.0.0.1:8018
    python3 server.py --host 0.0.0.0  # reachable from phone/laptop on the LAN
    python3 server.py --sim 18i20-gen3  # simulate a different card (or: none)
"""
import argparse
import json
import mimetypes
import os
import queue
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from alsa import AlsaCard, list_cards
from sim import SIMS

STATIC = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "static"))

cards = {}          # key -> AlsaCard | MockCard
card_info = []      # for /api/cards
sim_card = None
subscribers = set()
sub_lock = threading.Lock()


def broadcast(card_key, updates):
    _send(json.dumps({"card": card_key, "updates": updates}))


def _send(msg):
    with sub_lock:
        for q in list(subscribers):
            try:
                q.put_nowait(msg)
            except queue.Full:
                pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/cards":
            return self._json(card_info)
        if path.startswith("/api/cards/"):
            card = cards.get(path.split("/")[3])
            if not card:
                return self._json({"error": "no such card"}, 404)
            return self._json({"key": card.key, "name": card.name,
                               "controls": list(card.controls.values())})
        if path == "/api/events":
            return self._events()
        return self._static(path)

    def do_POST(self):
        path = urlparse(self.path).path
        parts = path.split("/")
        if len(parts) == 5 and parts[1:3] == ["api", "cards"] and parts[4] == "set":
            card = cards.get(parts[3])
            if not card:
                return self._json({"error": "no such card"}, 404)
            n = int(self.headers.get("Content-Length", 0))
            try:
                body = json.loads(self.rfile.read(n) or b"{}")
                applied = card.set_many(body.get("sets", []))
            except (ValueError, KeyError, TypeError) as e:
                return self._json({"error": str(e)}, 400)
            return self._json({"applied": applied})
        self._json({"error": "not found"}, 404)

    def _events(self):
        q = queue.Queue(maxsize=1000)
        with sub_lock:
            subscribers.add(q)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.write(b": hello\n\n")
            self.wfile.flush()
            while True:
                try:
                    msg = q.get(timeout=15)
                    self.wfile.write(f"data: {msg}\n\n".encode())
                except queue.Empty:
                    self.wfile.write(b": ping\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with sub_lock:
                subscribers.discard(q)

    def _static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        full = os.path.realpath(os.path.join(STATIC, path.lstrip("/")))
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            return self._json({"error": "not found"}, 404)
        data = open(full, "rb").read()
        self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(full)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)


def sync_cards():
    """Match `cards` to /proc/asound/cards (hot-plug). Returns True if changed."""
    global card_info
    present = {c["id"]: c for c in list_cards()}
    changed = False
    for key, card in list(cards.items()):
        if card is sim_card:
            continue
        p = present.get(key)
        if p is None or p["index"] != card.index or p["name"] != card.name:  # gone, or swapped
            card.stop()
            del cards[key]
            changed = True
    info = []
    for cid, c in present.items():
        if cid not in cards:
            try:
                cards[cid] = AlsaCard(c["index"], cid, c["name"], broadcast)
            except Exception as e:  # noqa: BLE001 - a broken card shouldn't stop the others
                print(f"skipping card {c['index']}: {e}", flush=True)
                continue
            changed = True
            print(f"card {c['index']} {cid}: {c['name']} ({len(cards[cid].controls)} controls)", flush=True)
        info.append({"key": cid, "index": c["index"], "name": c["name"], "longname": c["longname"],
                     "simulated": False, "controls": len(cards[cid].controls)})
    info.sort(key=lambda x: x["index"])
    if sim_card:
        info.append({"key": sim_card.key, "name": sim_card.name, "longname": sim_card.name,
                     "simulated": True, "controls": len(sim_card.controls)})
    card_info = info
    return changed


def watch_cards():
    while True:
        time.sleep(1.5)
        try:
            if sync_cards():
                _send(json.dumps({"type": "cards"}))
        except Exception as e:  # noqa: BLE001
            print("card rescan failed:", e, flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8018)
    ap.add_argument("--sim", default="18i20-gen1", choices=[*SIMS, "none"],
                    help="simulated card to add next to the real ones (default 18i20-gen1)")
    args = ap.parse_args()

    global sim_card
    if args.sim != "none":
        sim_card = SIMS[args.sim](broadcast)
        cards[sim_card.key] = sim_card
    sync_cards()
    threading.Thread(target=watch_cards, daemon=True).start()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    print(f"mixer on http://{args.host}:{args.port}  cards: "
          + ", ".join(f"{c['key']}={c['name']}" for c in card_info), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
