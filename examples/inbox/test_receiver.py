import hmac
import http.client
import io
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import Mock

import receiver as r


class Inbox(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(tmp.name)
        self.db = r.connect()
        self.addCleanup(self.db.close)
        self.secret = secrets.token_hex().encode()
        self.msg = dict(event="approval.approved", form=dict(id="demo"),
                        submission=dict(id="s1", answers=dict(name="PRIVATE_MARKER")))

    def post(self, delivery="run:1", raw=None, age=0, bad=False, test=False):
        if raw is None:
            raw = json.dumps(self.msg).encode()
        t = str(int(time.time()) - age)
        mac = hmac.digest(b"x" if bad else self.secret, t.encode() + b"." + raw, "sha256")
        headers = {"X-Plica-Signature": f"t={t},v1={mac.hex()}", "X-Plica-Delivery": delivery}
        if test:
            headers["X-Plica-Test"] = "1"
        with r.Server(("127.0.0.1", 0), r.Handler) as server:
            server.db, server.secret = self.db, self.secret
            client = http.client.HTTPConnection(*server.server_address, timeout=3)
            client.request("POST", "/plica", raw, headers)
            server.handle_request()
            result = client.getresponse().status
            client.close()
            return result

    def cli(self, *args):
        return subprocess.check_output([sys.executable, r.__file__, *args], text=True).strip()

    def records(self):
        with sqlite3.connect("mock.db") as db:
            return db.execute("SELECT COUNT(*) FROM records").fetchone()[0]

    def test_http_and_redaction(self):
        log = io.StringIO()
        with redirect_stdout(log), redirect_stderr(log):
            self.assertEqual(self.post(bad=True), 401)
            self.assertEqual(self.post(age=310), 401)
            self.assertEqual(self.post(raw=b"{"), 400)
            self.assertEqual(self.post(raw=b"{}"), 422)
            self.assertEqual(self.post(raw=b'{"test":NaN}'), 400)
            self.assertEqual(self.post(test=True), 400)
            self.msg["test"] = True
            self.assertEqual(self.post(test=True), 204)
            self.assertEqual(self.post(), 204)
            self.assertEqual(self.cli("work"), "idle")
            self.assertFalse(Path("mock.db").exists())
            self.msg.pop("test")
            self.assertEqual(self.post(), 202)
            self.assertEqual(r.work(self.db, Mock(side_effect=TimeoutError(self.secret))), "uncertain")
            print(self.cli("status"))
        for value in (self.secret.decode(), "PRIVATE_MARKER"):
            self.assertNotIn(value, log.getvalue())
            self.assertNotIn(value.encode(), Path("inbox.db").read_bytes())

    def test_transaction_rollback_before_ack(self):
        self.db.execute("""CREATE TRIGGER reject BEFORE INSERT ON jobs
                           BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END""")
        self.assertEqual(self.post(), 503)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0], 0)
        self.db.execute("DROP TRIGGER reject")
        self.assertEqual(self.post(), 202)
        self.assertEqual(self.cli("status"), "1 pending")

    def test_restart_duplicate_replay_conflict(self):
        self.assertEqual(self.post(), 202)
        self.assertEqual(self.cli("status"), "1 pending")
        self.assertEqual(self.cli("work"), "done")
        self.assertEqual(self.post(), 202)
        self.assertEqual(self.post("other:1"), 202)
        self.msg["submission"]["id"] = "s2"
        self.assertEqual(self.post("other:1"), 409)
        self.assertEqual(self.cli("work"), "idle")
        self.assertEqual(self.records(), 1)

    def test_503_timeout_reconcile(self):
        self.assertEqual(self.post(), 202)
        self.assertEqual(r.work(self.db, Mock(return_value=503)), "failed")
        self.cli("retry", "1")
        self.assertEqual(r.work(self.db, Mock(side_effect=TimeoutError)), "uncertain")
        self.assertEqual(self.cli("work"), "idle")
        self.cli("absent", "1")
        self.assertEqual(self.cli("work"), "done")
        self.assertEqual(self.records(), 1)

    def test_exit_after_target_commit(self):
        self.assertEqual(self.post(), 202)
        script = """import os, receiver
def crash(ref):
    receiver.mock_target(ref)
    os._exit(17)
receiver.work(receiver.connect(), crash)
"""
        proc = subprocess.run([sys.executable, "-B", "-c", script],
                              env=dict(os.environ, PYTHONPATH=str(Path(r.__file__).parent)))
        self.assertEqual(proc.returncode, 17)
        self.assertEqual(self.records(), 1)
        self.assertEqual(self.cli("status"), "1 running")
        self.cli("recover")
        self.assertEqual(self.cli("status"), "1 uncertain")
        self.assertEqual(self.post("new:1"), 202)
        self.assertEqual(self.cli("work"), "idle")
        self.cli("confirmed", "1")
        self.assertEqual(self.cli("status"), "1 done")
        self.assertEqual(self.records(), 1)


if __name__ == "__main__":
    unittest.main()
