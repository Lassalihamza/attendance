"""Run: python -m unittest -v test_backend  (no httpx: the ASGI app is driven directly)."""

import asyncio
import json
import os
import tempfile
import unittest
from unittest import mock

_TMP = tempfile.TemporaryDirectory()
os.environ["DB_PATH"] = os.path.join(_TMP.name, "test.db")
os.environ["TEACHER_KEY"] = "test-key"

import main  # noqa: E402
import security  # noqa: E402

P, G = main.ROTATION_PERIOD_SEC, main.GRACE_WINDOW_SEC
T0 = float(P * 1000)  # exactly on a window boundary


def request(method, path, body=None, key=None, query=""):
    """Send one request to the app and return (status, headers, raw body)."""
    payload = json.dumps(body).encode() if body is not None else b""
    headers = [(b"content-type", b"application/json")]
    if key:
        headers.append((b"x-teacher-key", key.encode()))
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
             "path": path, "raw_path": path.encode(), "query_string": query.encode(),
             "headers": headers, "scheme": "http", "root_path": "",
             "server": ("test", 80), "client": ("127.0.0.1", 1)}
    out = {"status": 0, "headers": {}, "body": b""}

    async def receive():
        return {"type": "http.request", "body": payload, "more_body": False}

    async def send(message):
        if message["type"] == "http.response.start":
            out["status"] = message["status"]
            out["headers"] = {k.decode(): v.decode() for k, v in message["headers"]}
        else:
            out["body"] += message.get("body", b"")

    asyncio.run(main.app(scope, receive, send))
    return out["status"], out["headers"], out["body"]


def call(method, path, body=None, key=None, query=""):
    """Send one request to the app and return (status, json)."""
    status, _, raw = request(method, path, body, key, query)
    return status, json.loads(raw)


def teacher(method, path, body=None, query=""):
    return call(method, path, body, "test-key", query)


class AttendanceTest(unittest.TestCase):
    def setUp(self):
        if os.path.exists(os.environ["DB_PATH"]):
            os.remove(os.environ["DB_PATH"])
        main.init_db()
        self.now = T0 + 1
        patcher = mock.patch.object(main, "clock", lambda: self.now)
        patcher.start()
        self.addCleanup(patcher.stop)
        teacher("POST", "/api/roster", {"lines": "S1, أحمد\nS2، سارة\nS3;عمر"})

    def start(self):
        return teacher("POST", "/api/session/start", {})[1]

    def verify(self, session, student, code, request_id=None):
        return call("POST", "/api/attendance/verify", {
            "session_id": session["session_id"], "external_id": student, "code": code,
            "device_token": "dev-" + student, "request_id": request_id})[1]

    def state(self, session):
        return teacher("GET", "/api/session/teacher", query="session_id=" + session["session_id"])[1]

    def test_teacher_key_is_required(self):
        for method, path, body in (("POST", "/api/session/start", {}),
                                   ("GET", "/api/session/teacher", None),
                                   ("POST", "/api/session/stop", None),
                                   ("POST", "/api/roster", {"lines": "A, b"})):
            self.assertEqual(call(method, path, body)[0], 401, path)
            self.assertEqual(call(method, path, body, "wrong")[0], 401, path)

    def test_exactly_six_api_routes(self):
        paths = [p for p in main.app.openapi()["paths"] if p.startswith("/api/")]
        self.assertEqual(len(paths), 6)

    def test_roster_import_replaces_and_rejects_bad_input(self):
        self.assertEqual(teacher("GET", "/api/session/teacher")[1]["counts"]["roster"], 3)
        status, data = teacher("POST", "/api/roster", {"students": [{"external_id": "A", "name": "x"}]})
        self.assertEqual((status, data["total"]), (200, 1))
        for bad in ("", "no-delimiter", "A, x\nA, y"):
            self.assertEqual(teacher("POST", "/api/roster", {"lines": bad})[0], 422, bad)
        self.assertEqual(teacher("GET", "/api/session/teacher")[1]["counts"]["roster"], 1)

    def test_rotation_grace_and_stop(self):
        session = self.start()
        first = session["code"]
        self.assertRegex(first, r"^[01]{16}$")
        self.assertEqual(session["seconds_left"], P - 1)
        self.assertTrue(self.verify(session, "S1", first)["accepted"])

        self.now = T0 + P + G  # last instant of the grace window
        second = self.state(session)["session"]["code"]
        self.assertNotEqual(first, second)
        self.assertTrue(self.verify(session, "S2", first)["accepted"])

        self.now = T0 + P + G + 0.1
        self.assertEqual(self.verify(session, "S3", first)["reason"], "bad_code")

        self.now = T0 + 100 * P + 1  # still open much later, with a new code
        late = self.state(session)["session"]
        self.assertTrue(late["active"])
        teacher("POST", "/api/session/stop")
        self.assertEqual(self.verify(session, "S3", late["code"])["reason"], "session_closed")
        self.assertIsNone(self.state(session)["session"]["code"])

    def test_bad_input_and_unknown_student(self):
        session = self.start()
        for code in ("1" * 15, "٠" * 16):
            self.assertEqual(self.verify(session, "S1", code)["reason"], "bad_code")
        self.assertEqual(self.verify(session, "GHOST", session["code"])["reason"], "not_registered")

    def test_invalid_verify_fields_are_rejected(self):
        session = self.start()
        good = {"session_id": session["session_id"], "external_id": "S1", "code": session["code"],
                "device_token": "dev-S1", "snr_db": 100, "sync_snr_db": -100, "decode_ms": 60000,
                "hard_errors": 48, "sample_rate": 192000}
        inf, nan = float("inf"), float("nan")
        bad = [(f, v) for f in ("snr_db", "sync_snr_db") for v in (nan, inf, -inf, 100.1, -100.1)]
        bad += [("decode_ms", v) for v in (-1, 60001, 10 ** 30, inf, nan)]
        bad += [("hard_errors", v) for v in (-1, 49)]
        bad += [("sample_rate", v) for v in (7999, 192001)]
        bad += [(f, v) for f in ("session_id", "external_id", "code", "device_token")
                for v in ("", " \t ")]
        for field, value in bad:
            with self.subTest(field=field, value=value):
                self.assertEqual(call("POST", "/api/attendance/verify", {**good, field: value})[0], 422)
        self.assertEqual(self.state(session)["counts"]["present"], 0)
        self.assertTrue(call("POST", "/api/attendance/verify", good)[1]["accepted"])  # the limits

    def test_teacher_view_survives_old_non_finite_rows(self):
        session = self.start()
        self.verify(session, "S1", session["code"])
        with main.database() as conn:
            conn.execute("UPDATE attendance SET snr_db=?, sync_snr_db=?", (float("inf"), float("-inf")))
        row = self.state(session)["present"][0]
        self.assertEqual((row["external_id"], row["snr_db"], row["sync_snr_db"]), ("S1", None, None))

    def test_root_redirects_to_student_page(self):
        status, headers, _ = request("GET", "/")
        self.assertEqual((status, headers["location"]), (307, "/student.html"))

    def test_request_id_retry_is_idempotent(self):
        session = self.start()
        first = self.verify(session, "S1", session["code"], "r1")
        again = self.verify(session, "S1", session["code"], "r1")
        self.assertFalse(first["idempotent_replay"])
        self.assertTrue(again["accepted"] and again["idempotent_replay"])
        self.assertEqual(self.verify(session, "S1", session["code"], "r2")["reason"], "already_present")
        self.assertEqual(self.verify(session, "S2", session["code"], "r1")["reason"], "conflict")
        teacher("POST", "/api/session/stop")  # lost response, then the class ended
        self.assertTrue(self.verify(session, "S1", session["code"], "r1")["accepted"])

    def test_present_and_absent(self):
        session = self.start()
        self.verify(session, "S2", session["code"])
        state = self.state(session)
        self.assertEqual(state["counts"], {"present": 1, "absent": 2, "roster": 3})
        self.assertEqual(state["present"][0]["name"], "سارة")
        self.assertEqual([s["external_id"] for s in state["absent"]], ["S1", "S3"])

    def test_student_endpoint_never_leaks_code_or_secret(self):
        session = self.start()
        status, data = call("GET", "/api/session/active")
        self.assertEqual(status, 200)
        self.assertEqual(set(data), {"session_id", "active", "engine_mode", "audio_mode", "audio_params"})
        self.assertNotIn(session["code"], json.dumps(data))

    def test_new_session_closes_the_old_one(self):
        old = self.start()
        self.start()
        self.assertEqual(self.verify(old, "S1", old["code"])["reason"], "session_closed")

    def test_security_hooks_run_and_can_block(self):
        session = self.start()
        with mock.patch.object(security, "before_verify", return_value=(False, "ممنوع")), \
                mock.patch.object(security, "after_result") as after:
            result = self.verify(session, "S1", session["code"])
        self.assertEqual((result["accepted"], result["message"]), (False, "ممنوع"))
        self.assertEqual(after.call_args.args[5], "blocked")
        with mock.patch.object(security, "after_result") as after:
            self.verify(session, "S1", session["code"])
        self.assertTrue(after.call_args.args[4])

    def test_device_lock_blocks_second_student_and_variants(self):
        session = self.start()
        self.assertTrue(self.verify(session, "S1", session["code"], "r1")["accepted"])
        for variant in ("dev-S1", " dev-S1 ", "DEV-S1"):
            resp = call("POST", "/api/attendance/verify", {
                "session_id": session["session_id"], "external_id": "S2",
                "code": session["code"], "device_token": variant})[1]
            self.assertFalse(resp["accepted"])
            self.assertEqual(resp["reason"], "blocked")
        # S1 retry still works; S2 succeeds from a separate device
        self.assertTrue(self.verify(session, "S1", session["code"], "r1")["accepted"])
        self.assertTrue(self.verify(session, "S2", session["code"])["accepted"])

    def test_rate_limit_blocks_device_without_locking_classmate(self):
        session = self.start()
        wrong = "0" * 16 if session["code"] != "0" * 16 else "1" * 16
        for _ in range(security.DEVICE_MAX_FAILURES):
            resp = call("POST", "/api/attendance/verify", {
                "session_id": session["session_id"], "external_id": "S1",
                "code": wrong, "device_token": "attacker-dev"})[1]
            self.assertEqual(resp["reason"], "bad_code")
        blocked = call("POST", "/api/attendance/verify", {
            "session_id": session["session_id"], "external_id": "S1",
            "code": session["code"], "device_token": "attacker-dev"})[1]
        self.assertEqual(blocked["reason"], "blocked")
        self.assertTrue(self.verify(session, "S1", session["code"])["accepted"])


if __name__ == "__main__":
    unittest.main()