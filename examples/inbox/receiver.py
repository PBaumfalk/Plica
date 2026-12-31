"""PLICA-Beispiel. Ein Workspace je Verzeichnis, ein Worker. Kein Echtversand."""
import argparse
import hmac
import json
import os
import re
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, HTTPServer


def connect():
    db = sqlite3.connect("inbox.db", timeout=2, isolation_level="IMMEDIATE")
    db.execute("PRAGMA synchronous=FULL")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY, ref TEXT UNIQUE NOT NULL, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS deliveries (
            delivery TEXT PRIMARY KEY, ref TEXT NOT NULL);
    """)
    return db


def invalid_constant(_):
    raise ValueError


def accept(db, secret, headers, raw):
    match = re.fullmatch(r"t=([0-9]{1,12}),v1=([a-f0-9]{64})",
                         headers.get("X-Plica-Signature", ""))
    if not match or abs(time.time() - int(match[1])) > 300:
        return 401
    expected = hmac.digest(secret, match[1].encode() + b"." + raw, "sha256")
    if not hmac.compare_digest(expected, bytes.fromhex(match[2])):
        return 401
    try:
        msg = json.loads(raw.decode("utf8"), parse_constant=invalid_constant)
    except (ValueError, RecursionError):
        return 400
    if not isinstance(msg, dict) or type(msg.get("test", False)) is not bool:
        return 400
    if msg.get("test"):
        return 204
    if "X-Plica-Test" in headers:
        return 400  # unsignierter Header allein darf keinen Erfolg vortäuschen
    if msg.get("event") != "approval.approved":
        return 422
    sub = msg.get("submission")
    if not isinstance(sub, dict) or not isinstance(sub.get("answers"), dict):
        return 400
    delivery = headers.get("X-Plica-Delivery", "")
    ids = [obj.get("id") if isinstance(obj, dict) else None
           for obj in (msg.get("form"), sub)]
    if not all(isinstance(i, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", i)
               for i in ids) or not re.fullmatch(r"[!-~]{1,256}", delivery):
        return 400
    # Nur die signierte Referenz wird für den lokalen Beispielauftrag benötigt.
    ref = ":".join([msg["event"], *ids])
    with db:
        db.execute("INSERT OR IGNORE INTO deliveries VALUES (?,?)", (delivery, ref))
        if db.execute("SELECT ref FROM deliveries WHERE delivery=?", (delivery,)).fetchone()[0] != ref:
            return 409
        db.execute("INSERT OR IGNORE INTO jobs(ref,state) VALUES (?,'pending')", (ref,))
    return 202


class Handler(BaseHTTPRequestHandler):
    timeout = 4

    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", "-1"))
            if self.path != "/plica":
                code = 404
            elif not 0 < n <= 2000000:
                code = 413
            else:
                raw = self.rfile.read(n)
                code = accept(self.server.db, self.server.secret, self.headers, raw) if len(raw) == n else 400
        except ValueError:
            code = 400
        except (OSError, sqlite3.Error):
            code = 503
        self.send_response(code)
        self.end_headers()


class Server(HTTPServer):
    def handle_error(self, *_):
        print("Anfrage abgebrochen", flush=True)


def mock_target(ref):
    # Separater Commit wie bei einem entfernten Ziel mit Idempotenzschlüssel.
    target = sqlite3.connect("mock.db")
    try:
        with target:
            target.execute("CREATE TABLE IF NOT EXISTS records(ref TEXT PRIMARY KEY)")
            target.execute("INSERT OR IGNORE INTO records VALUES (?)", (ref,))
    finally:
        target.close()
    return 201


def work(db, send=mock_target):
    with db:
        row = db.execute("""UPDATE jobs SET state='running' WHERE id=(
            SELECT id FROM jobs WHERE state='pending' ORDER BY id LIMIT 1)
            RETURNING id,ref""").fetchone()
    if not row:
        return
    try:
        status = send(row[1])
        # Nur für diesen Mock bedeutet 503 garantiert keine Übernahme.
        state = {201: "done", 503: "failed"}.get(status, "uncertain")
    except Exception:
        state = "uncertain"
    with db:
        db.execute("UPDATE jobs SET state=? WHERE id=? AND state='running'", (state, row[0]))
    return state


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["serve", "work", "status", "recover", "retry", "confirmed", "absent"])
    parser.add_argument("id", nargs="?", type=int)
    args = parser.parse_args()
    db = connect()
    if args.command == "serve":
        secret = os.environ.get("PLICA_WEBHOOK_SECRET", "").encode()
        if not secret:
            parser.error("PLICA_WEBHOOK_SECRET fehlt")
        with Server(("127.0.0.1", 8090), Handler) as server:
            server.db, server.secret = db, secret
            server.serve_forever()
    elif args.command == "work":
        print(work(db) or "idle")
    elif args.command == "status":
        for row in db.execute("SELECT id,state FROM jobs ORDER BY id"):
            print(*row)
    elif args.command == "recover":
        with db:
            db.execute("UPDATE jobs SET state='uncertain' WHERE state='running'")
    else:
        old, new = {"retry": ("failed", "pending"), "confirmed": ("uncertain", "done"),
                    "absent": ("uncertain", "pending")}[args.command]
        with db:
            if db.execute("UPDATE jobs SET state=? WHERE id=? AND state=?", (new, args.id, old)).rowcount != 1:
                parser.error("Auftragsnummer oder Zustand ungültig")


if __name__ == "__main__":
    main()
