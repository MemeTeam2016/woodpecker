#!/usr/bin/env python3
"""Let the Woodpecker Trainer web page use a Stockfish that's already on this computer.

Usage:
    python stockfish-bridge.py                      # finds "stockfish" on your PATH
    python stockfish-bridge.py "C:\\path\\to\\stockfish.exe"
    python stockfish-bridge.py /usr/local/bin/stockfish --port 8723

Then press "Connect" in the trainer. The helper only listens on 127.0.0.1,
so nothing outside this computer can reach it. Stop it with Ctrl+C.
Needs only Python 3 (no packages).
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FEN_RE = re.compile(r"^[1-8pnbrqkPNBRQK/]{15,71} [wb] (-|[KQkqA-Ha-h]{1,4}) (-|[a-h][36])( \d{1,4} \d{1,4})?$")
UCI_RE = re.compile(r"^[a-h][1-8][a-h][1-8][qrbn]?$")


class Engine:
    def __init__(self, path):
        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        self.proc = subprocess.Popen(
            [path], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, bufsize=1, creationflags=flags)
        self.lock = threading.Lock()
        self.name = "Stockfish"
        self.send("uci")
        while True:
            line = self.readline()
            if line.startswith("id name "):
                self.name = line[8:]
            if line == "uciok":
                break
        self.send("isready")
        while self.readline() != "readyok":
            pass

    def send(self, cmd):
        self.proc.stdin.write(cmd + "\n")
        self.proc.stdin.flush()

    def readline(self):
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("engine exited")
        return line.strip()

    def analyse(self, fen, movetime, multipv, searchmoves):
        with self.lock:
            self.send(f"setoption name MultiPV value {multipv}")
            self.send(f"position fen {fen}")
            cmd = f"go movetime {movetime}"
            if searchmoves:
                cmd += " searchmoves " + " ".join(searchmoves)
            self.send(cmd)
            lines = {}
            while True:
                line = self.readline()
                if line.startswith("bestmove"):
                    best = line.split()[1] if len(line.split()) > 1 else None
                    break
                if line.startswith("info ") and " pv " in line and " score " in line:
                    info = parse_info(line.split())
                    if info:
                        lines[info.pop("multipv", 1)] = info
            return {
                "bestmove": None if best in (None, "(none)") else best,
                "lines": [lines[k] for k in sorted(lines)],
            }


def parse_info(tokens):
    d, i = {}, 1
    while i < len(tokens):
        t = tokens[i]
        if t == "depth":
            d["depth"] = int(tokens[i + 1]); i += 2
        elif t == "multipv":
            d["multipv"] = int(tokens[i + 1]); i += 2
        elif t == "score":
            d["score"] = {tokens[i + 1]: int(tokens[i + 2])}; i += 3
            if i < len(tokens) and tokens[i] in ("lowerbound", "upperbound"):
                return None  # partial result
        elif t == "pv":
            d["pv"] = tokens[i + 1:]
            break
        else:
            i += 1
    return d if "score" in d and "pv" in d else None


def make_handler(engine):
    class Handler(BaseHTTPRequestHandler):
        def cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            # Lets an https page (GitHub Pages) talk to this local helper in Chrome.
            self.send_header("Access-Control-Allow-Private-Network", "true")

        def reply(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self.send_response(204)
            self.cors()
            self.end_headers()

        def do_GET(self):
            if self.path == "/ping":
                self.reply(200, {"ok": True, "engine": engine.name})
            else:
                self.reply(404, {"error": "not found"})

        def do_POST(self):
            if self.path != "/analyse":
                return self.reply(404, {"error": "not found"})
            try:
                length = int(self.headers.get("Content-Length", 0))
                if length > 10000:
                    raise ValueError("request too large")
                req = json.loads(self.rfile.read(length))
                fen = str(req.get("fen", "")).strip()
                if not FEN_RE.match(fen):
                    raise ValueError("bad FEN")
                movetime = max(50, min(30000, int(req.get("movetime", 1000))))
                multipv = max(1, min(5, int(req.get("multipv", 1))))
                searchmoves = [str(m) for m in req.get("searchmoves") or []]
                if not all(UCI_RE.match(m) for m in searchmoves):
                    raise ValueError("bad move")
            except (ValueError, TypeError, json.JSONDecodeError) as e:
                return self.reply(400, {"error": str(e)})
            try:
                self.reply(200, engine.analyse(fen, movetime, multipv, searchmoves))
            except RuntimeError as e:
                self.reply(500, {"error": str(e)})

        def log_message(self, *args):
            pass

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("engine", nargs="?", help="path to the Stockfish executable")
    ap.add_argument("--port", type=int, default=8723)
    args = ap.parse_args()

    path = args.engine or shutil.which("stockfish") or shutil.which("stockfish.exe")
    if not path:
        sys.exit("Couldn't find Stockfish. Pass its path, e.g.\n"
                 '  python stockfish-bridge.py "C:\\Tools\\stockfish\\stockfish.exe"')
    try:
        engine = Engine(path)
    except (OSError, RuntimeError) as e:
        sys.exit(f"Couldn't start {path}: {e}")

    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(engine))
    print(f"{engine.name} ready at http://127.0.0.1:{args.port}  (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        engine.send("quit")


if __name__ == "__main__":
    main()
