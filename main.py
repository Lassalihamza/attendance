"""Acoustic attendance: SQLite + rolling HMAC code + verification + 6 routes.

The server never stores a code. It derives it from (session secret, time window),
so a session stays open until the instructor stops it while the code keeps changing.
"""

from __future__ import annotations

import hashlib
import hmac
import math
import os
import re
import secrets
import sqlite3
import time
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

import security

# dsp.js: one hybrid_css cycle is 1.85 s and a capture is 5.4 s.
# Longer period = fewer captures cross a change, but a relayed code lives longer.
ROTATION_PERIOD_SEC = 30
# Covers: teacher switch delay + audio still in the capture + decode + one network retry.
GRACE_WINDOW_SEC = 8

BASE_DIR = Path(__file__).resolve().parent
MAX_STUDENTS = 500

AUDIO_PROFILES = {
    "hybrid_css": {
        "ultrasonic": {"protocol": "hybrid_css", "f_low": 18000, "f_high": 19200},
        "audible": {"protocol": "hybrid_css", "f_low": 2000, "f_high": 3200},
    },
    "bfsk": {
        "ultrasonic": {"protocol": "bfsk", "f0": 18000, "f1": 18800, "bit_duration_sec": 0.05},
        "audible": {"protocol": "bfsk", "f0": 2000, "f1": 2800, "bit_duration_sec": 0.05},
    },
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS students (external_id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, secret TEXT NOT NULL, engine_mode TEXT, audio_mode TEXT,
    started_at REAL, stopped_at REAL);
CREATE TABLE IF NOT EXISTS attendance (
    session_id TEXT, external_id TEXT, request_id TEXT, device_token TEXT,
    verified_at REAL, elapsed_sec REAL, protocol TEXT, snr_db REAL, sync_snr_db REAL,
    decode_ms INTEGER, hard_errors INTEGER, combined_used INTEGER, sample_rate INTEGER,
    PRIMARY KEY (session_id, external_id));
CREATE UNIQUE INDEX IF NOT EXISTS ux_attendance_request
    ON attendance (session_id, request_id) WHERE request_id IS NOT NULL;
"""

TELEMETRY = ("protocol", "snr_db", "sync_snr_db", "decode_ms", "hard_errors",
             "combined_used", "sample_rate")


def clock() -> float:
    """Single time source (tests replace it)."""
    return time.time()


# ---------------------------------------------------------------- database
@contextmanager
def database():
    """One transaction per request; BEGIN IMMEDIATE serializes concurrent writes."""
    conn = sqlite3.connect(os.environ.get("DB_PATH", "./attendance.db"),
                           timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def parse_roster(text: str) -> list[tuple[str, str]]:
    """One 'external_id, name' per line (comma, Arabic comma, semicolon or tab)."""
    rows = []
    for number, line in enumerate(text.splitlines(), start=1):
        line = line.strip().lstrip("\ufeff")
        if not line:
            continue
        parts = [p.strip() for p in re.split(r"[,،;\t]", line, maxsplit=1)]
        if number == 1 and parts[0].lower() == "external_id":
            continue
        if len(parts) != 2:
            raise HTTPException(422, f"السطر {number}: الصيغة هي «رقم التسجيل، الاسم».")
        rows.append((parts[0], parts[1]))
    return rows


def save_roster(conn: sqlite3.Connection, rows: list[tuple[str, str]]) -> int:
    """Replace the whole roster (all or nothing)."""
    ids = [external_id for external_id, _ in rows]
    if not rows or len(rows) > MAX_STUDENTS:
        raise HTTPException(422, f"يجب أن تحتوي القائمة على 1 إلى {MAX_STUDENTS} طالباً.")
    if len(set(ids)) != len(ids):
        raise HTTPException(422, "يوجد رقم تسجيل مكرر في القائمة.")
    if any(not i or len(i) > 64 or not n or len(n) > 60 for i, n in rows):
        raise HTTPException(422, "يوجد رقم أو اسم فارغ أو طويل جداً.")
    conn.execute("DELETE FROM students")
    conn.executemany("INSERT INTO students VALUES (?, ?)", rows)
    return len(rows)


def init_db() -> None:
    with database() as conn:
        for statement in SCHEMA.split(";"):
            if statement.strip():
                conn.execute(statement)
        csv_file = BASE_DIR / "roster.csv"
        empty = conn.execute("SELECT COUNT(*) FROM students").fetchone()[0] == 0
        if empty and csv_file.is_file():
            save_roster(conn, parse_roster(csv_file.read_text(encoding="utf-8-sig")))


# ---------------------------------------------------------------- rolling code
def code_for_window(secret: str, window: int) -> str:
    """16-bit code = first 2 bytes of HMAC-SHA256(secret, window number)."""
    digest = hmac.new(secret.encode(), str(window).encode(), hashlib.sha256).digest()
    return format(int.from_bytes(digest[:2], "big"), "016b")


def verify_acoustic_code(conn: sqlite3.Connection, data: "VerifyRequest", now: float) -> dict:
    """THE decision: does the code the student heard prove presence?"""

    def reply(accepted: bool, reason: Optional[str], message: str, **extra) -> dict:
        return {"accepted": accepted, "reason": reason, "message": message, **extra}

    external_id = data.external_id.strip()

    # A retry of an already accepted request gets the same answer, even after stop.
    if data.request_id:
        prior = conn.execute(
            "SELECT elapsed_sec FROM attendance WHERE session_id=? AND request_id=? AND external_id=?",
            (data.session_id, data.request_id, external_id)).fetchone()
        if prior:
            return reply(True, None, "تم تسجيل حضورك.", idempotent_replay=True,
                         elapsed_sec=prior["elapsed_sec"])

    session = conn.execute("SELECT * FROM sessions WHERE id=? AND stopped_at IS NULL",
                           (data.session_id,)).fetchone()
    if session is None:
        return reply(False, "session_closed", "الجلسة غير موجودة أو متوقفة.")
    student = conn.execute("SELECT name FROM students WHERE external_id=?",
                           (external_id,)).fetchone()
    if student is None:
        return reply(False, "not_registered", "رقم التسجيل غير موجود في القائمة.")
    if conn.execute("SELECT 1 FROM attendance WHERE session_id=? AND external_id=?",
                    (session["id"], external_id)).fetchone():
        return reply(False, "already_present", "تم تسجيل حضورك مسبقاً.")

    # Partner hook 1: may block the attempt.
    allowed, why = security.before_verify(conn, session, external_id, data.device_token, now)
    if not allowed:
        security.after_result(conn, session, external_id, data.device_token, False, "blocked", now)
        return reply(False, "blocked", why or "تم رفض الطلب.")

    # ===== SECRET CODE COMPARISON =====
    window = int(now // ROTATION_PERIOD_SEC)
    valid_codes = [code_for_window(session["secret"], window)]
    if now % ROTATION_PERIOD_SEC <= GRACE_WINDOW_SEC:
        valid_codes.append(code_for_window(session["secret"], window - 1))
    accepted = bool(re.fullmatch(r"[01]{16}", data.code)) and any(
        secrets.compare_digest(data.code, valid) for valid in valid_codes)
    # ==================================

    reason, message = None, f"حاضر، تم تسجيل {student['name']}."
    elapsed = round(max(0.0, now - session["started_at"]), 2)
    if not accepted:
        reason, message = "bad_code", "الرمز الصوتي غير مطابق. حاول مرة أخرى."
    else:
        try:
            conn.execute(
                f"INSERT INTO attendance VALUES ({','.join('?' * 13)})",
                (session["id"], external_id, data.request_id or None, data.device_token,
                 now, elapsed, *(getattr(data, field) for field in TELEMETRY)))
        except sqlite3.IntegrityError:  # request_id reused by another student
            accepted, reason, message = False, "conflict", "تعارض في الطلب. أعد المحاولة."

    # Partner hook 2: sees the outcome.
    security.after_result(conn, session, external_id, data.device_token, accepted, reason, now)
    return reply(accepted, reason, message, idempotent_replay=False, elapsed_sec=elapsed)


# ---------------------------------------------------------------- API
@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    if not os.environ.get("TEACHER_KEY"):
        print("WARNING: TEACHER_KEY is not set; the default 'teacher123' is public.")
    yield


app = FastAPI(title="Acoustic Attendance", lifespan=lifespan)


@app.exception_handler(RequestValidationError)
async def invalid_request(_: Request, __: RequestValidationError):
    return JSONResponse(status_code=422, content={"detail": "بيانات الطلب غير صالحة."})


def require_teacher(x_teacher_key: str = Header("")) -> None:
    expected = os.environ.get("TEACHER_KEY", "teacher123")
    if not secrets.compare_digest(x_teacher_key.encode(), expected.encode()):
        raise HTTPException(401, "مفتاح الأستاذ غير صحيح.")


class StartRequest(BaseModel):
    engine_mode: Literal["hybrid_css", "bfsk"] = "hybrid_css"
    audio_mode: Literal["ultrasonic", "audible"] = "ultrasonic"


class Student(BaseModel):
    external_id: str
    name: str


class RosterRequest(BaseModel):
    lines: Optional[str] = Field(None, max_length=100_000)
    students: Optional[list[Student]] = None


class VerifyRequest(BaseModel):
    session_id: str = Field(max_length=32)
    external_id: str = Field(max_length=64)
    code: str = Field(max_length=32)
    device_token: str = Field(min_length=1, max_length=128)
    request_id: Optional[str] = Field(None, max_length=64)
    protocol: Optional[str] = Field(None, max_length=20)
    snr_db: Optional[float] = Field(None, ge=-100, le=100, allow_inf_nan=False)
    sync_snr_db: Optional[float] = Field(None, ge=-100, le=100, allow_inf_nan=False)
    decode_ms: Optional[int] = Field(None, ge=0, le=60_000)
    hard_errors: Optional[int] = Field(None, ge=0, le=48)
    combined_used: Optional[bool] = None
    sample_rate: Optional[int] = Field(None, ge=8_000, le=192_000)

    @field_validator("session_id", "external_id", "code", "device_token")
    @classmethod
    def not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("blank")
        return value


def session_view(session: sqlite3.Row) -> dict:
    """Public fields only: never the secret, never a code."""
    return {
        "session_id": session["id"],
        "active": session["stopped_at"] is None,
        "engine_mode": session["engine_mode"],
        "audio_mode": session["audio_mode"],
        "audio_params": AUDIO_PROFILES[session["engine_mode"]][session["audio_mode"]],
    }


def teacher_view(session: sqlite3.Row, now: float) -> dict:
    view = session_view(session)
    view["code"] = view["seconds_left"] = None
    if view["active"]:
        view["code"] = code_for_window(session["secret"], int(now // ROTATION_PERIOD_SEC))
        view["seconds_left"] = round(ROTATION_PERIOD_SEC - now % ROTATION_PERIOD_SEC, 2)
    return view


def finite_row(row: sqlite3.Row) -> dict:
    """Rows saved before validation may hold inf/nan, which JSON cannot carry."""
    return {key: None if isinstance(value, float) and not math.isfinite(value) else value
            for key, value in dict(row).items()}


def active_session(conn: sqlite3.Connection) -> Optional[sqlite3.Row]:
    return conn.execute("SELECT * FROM sessions WHERE stopped_at IS NULL "
                        "ORDER BY started_at DESC LIMIT 1").fetchone()


@app.post("/api/session/start", dependencies=[Depends(require_teacher)])
def start_session(data: Optional[StartRequest] = None):
    data, now = data or StartRequest(), clock()
    with database() as conn:
        conn.execute("UPDATE sessions SET stopped_at=? WHERE stopped_at IS NULL", (now,))
        session_id = secrets.token_hex(4)
        conn.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, NULL)",
                     (session_id, secrets.token_hex(32), data.engine_mode, data.audio_mode, now))
        session = conn.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
        return teacher_view(session, now)


@app.get("/api/session/teacher", dependencies=[Depends(require_teacher)])
def teacher_state(session_id: Optional[str] = None):
    now = clock()
    with database() as conn:
        if session_id:
            session = conn.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
            if session is None:
                raise HTTPException(404, "الجلسة غير موجودة.")
        else:
            session = active_session(conn)
        sid = session["id"] if session else None
        present = [finite_row(r) for r in conn.execute(
            f"""SELECT a.external_id, COALESCE(s.name, a.external_id) AS name, a.verified_at,
                       a.elapsed_sec, {', '.join('a.' + f for f in TELEMETRY)}
                FROM attendance a LEFT JOIN students s USING (external_id)
                WHERE a.session_id=? ORDER BY a.verified_at""", (sid,))]
        absent = [dict(r) for r in conn.execute(
            """SELECT external_id, name FROM students WHERE external_id NOT IN
               (SELECT external_id FROM attendance WHERE session_id=?)
               ORDER BY external_id""", (sid,))]
        total = conn.execute("SELECT COUNT(*) FROM students").fetchone()[0]
    return {"session": teacher_view(session, now) if session else None,
            "present": present, "absent": absent,
            "counts": {"present": len(present), "absent": len(absent), "roster": total}}


@app.post("/api/session/stop", dependencies=[Depends(require_teacher)])
def stop_session():
    with database() as conn:
        session = active_session(conn)
        if session is None:
            raise HTTPException(404, "لا توجد جلسة نشطة.")
        conn.execute("UPDATE sessions SET stopped_at=? WHERE id=?", (clock(), session["id"]))
    return {"session_id": session["id"], "active": False}


@app.post("/api/roster", dependencies=[Depends(require_teacher)])
def upload_roster(data: RosterRequest):
    rows = [(s.external_id.strip(), s.name.strip()) for s in data.students or []]
    rows += parse_roster(data.lines or "")
    with database() as conn:
        return {"total": save_roster(conn, rows)}


@app.get("/api/session/active")
def student_session():
    with database() as conn:
        session = active_session(conn)
    if session is None:
        raise HTTPException(404, "لا توجد جلسة حضور نشطة حالياً.")
    return session_view(session)


@app.post("/api/attendance/verify")
def verify_attendance(data: VerifyRequest):
    with database() as conn:
        return verify_acoustic_code(conn, data, clock())


@app.get("/", include_in_schema=False)
def home():
    return RedirectResponse("/student.html")


if (BASE_DIR / "static").is_dir():
    app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static_files")
    app.mount("/", StaticFiles(directory=BASE_DIR / "static"), name="static")

if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
