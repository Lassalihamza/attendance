# Owner: backend member

from pathlib import Path
import secrets
import time
from typing import Any, Literal, Optional

from fastapi import Body, FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

app = FastAPI(title="Acoustic Attendance Verification MVP")


@app.middleware("http")
async def disable_static_cache(request: Request, call_next):
    response = await call_next(request)
    if request.url.path.endswith((".html", ".js")):
        response.headers["Cache-Control"] = "no-store"
    return response


STATIC_DIR = Path(__file__).resolve().parent / "static"
SESSION_DURATION_SEC = 18
BROADCAST_DURATION_SEC = 15
MAX_FAILED_ATTEMPTS_PER_STUDENT = 3
MAX_STUDENT_NAME_LENGTH = 60

# Single Source of Truth لمعاملات الصوت لكل بروتوكول ووضع
AUDIO_PROFILES: dict[str, dict[str, dict[str, float | int | str]]] = {
    "hybrid_css": {
        "ultrasonic": {"protocol": "hybrid_css", "f_low": 18000, "f_high": 19200},
        "audible": {"protocol": "hybrid_css", "f_low": 2000, "f_high": 3200},
    },
    "bfsk": {
        "ultrasonic": {"protocol": "bfsk", "f0": 18000, "f1": 18800, "bit_duration_sec": 0.05},
        "audible": {"protocol": "bfsk", "f0": 2000, "f1": 2800, "bit_duration_sec": 0.05},
    },
}

# In-memory RAM storage only (سيتم استبدالها بقاعدة بيانات في المرحلة 2)
sessions: dict[str, dict[str, Any]] = {}
active_session_id: str | None = None


class StartSessionRequest(BaseModel):
    mode: Literal["audible", "ultrasonic"] = "ultrasonic"
    protocol: Literal["hybrid_css", "bfsk"] = "hybrid_css"


class VerifyAttendanceRequest(BaseModel):
    session_id: str
    student_name: str
    code: str
    protocol: Optional[str] = None
    snr_db: Optional[float] = None
    sync_snr_db: Optional[float] = None
    decode_ms: Optional[int] = None
    hard_errors: Optional[int] = None
    combined_used: Optional[bool] = None
    sample_rate: Optional[int] = None


def _generate_session_id() -> str:
    while True:
        candidate = secrets.token_hex(4)
        if candidate not in sessions:
            return candidate


def _generate_16bit_code() -> str:
    return "".join(secrets.choice("01") for _ in range(16))


@app.post("/api/session/start")
async def start_session(payload: Optional[StartSessionRequest] = Body(default=None)) -> dict[str, Any]:
    global active_session_id

    now = time.monotonic()
    session_id = _generate_session_id()
    code = _generate_16bit_code()
    mode = payload.mode if payload is not None else "ultrasonic"
    protocol = payload.protocol if payload is not None else "hybrid_css"
    audio_params = AUDIO_PROFILES[protocol][mode]

    sessions[session_id] = {
        "session_id": session_id,
        "code": code,
        "mode": mode,
        "protocol": protocol,
        "audio_params": audio_params,
        "created_at": now,
        "expires_at": now + SESSION_DURATION_SEC,
        "duration_sec": SESSION_DURATION_SEC,
        "broadcast_sec": BROADCAST_DURATION_SEC,
        "attendees": [],
        "records": [],
        "attendee_keys": set(),
        "failed_attempts": {},
    }
    active_session_id = session_id

    return {
        "session_id": session_id,
        "code": code,
        "mode": mode,
        "protocol": protocol,
        "audio_params": audio_params,
        "duration_sec": SESSION_DURATION_SEC,
        "broadcast_sec": BROADCAST_DURATION_SEC,
    }


@app.post("/api/attendance/verify")
async def verify_attendance(payload: VerifyAttendanceRequest) -> dict[str, Any]:
    now = time.monotonic()
    session_id = payload.session_id.strip()
    student_name = payload.student_name.strip()
    submitted_code = payload.code.strip()

    session = sessions.get(session_id)
    if session is None:
        return {
            "accepted": False,
            "message": "رقم الجلسة غير موجود أو غير نشط.",
            "elapsed_sec": 0.0,
        }

    elapsed_sec = round(max(0.0, now - session["created_at"]), 2)

    if not student_name:
        return {
            "accepted": False,
            "message": "يرجى إدخال اسم الطالب.",
            "elapsed_sec": elapsed_sec,
        }

    if len(student_name) > MAX_STUDENT_NAME_LENGTH:
        return {
            "accepted": False,
            "message": f"اسم الطالب طويل جداً (الحد الأقصى {MAX_STUDENT_NAME_LENGTH} حرفاً).",
            "elapsed_sec": elapsed_sec,
        }

    if now > session["expires_at"]:
        return {
            "accepted": False,
            "message": f"انتهت مهلة الجلسة ({session['duration_sec']} ثانية).",
            "elapsed_sec": elapsed_sec,
        }

    student_key = student_name.casefold()
    failed_count = session["failed_attempts"].get(student_key, 0)
    if failed_count >= MAX_FAILED_ATTEMPTS_PER_STUDENT:
        return {
            "accepted": False,
            "message": "تم تجاوز الحد المسموح من المحاولات الخاطئة لهذه الجلسة.",
            "elapsed_sec": elapsed_sec,
        }

    is_binary_16 = len(submitted_code) == 16 and all(c in "01" for c in submitted_code)
    if not is_binary_16 or not secrets.compare_digest(submitted_code, session["code"]):
        session["failed_attempts"][student_key] = failed_count + 1
        return {
            "accepted": False,
            "message": "الكود الصوتي غير مطابق.",
            "elapsed_sec": elapsed_sec,
        }

    if student_key in session["attendee_keys"]:
        return {
            "accepted": False,
            "message": "تم تسجيل حضورك مسبقاً في هذه الجلسة.",
            "elapsed_sec": elapsed_sec,
        }

    session["attendee_keys"].add(student_key)
    session["attendees"].append(student_name)
    session["records"].append(
        {
            "student_name": student_name,
            "elapsed_sec": elapsed_sec,
            "protocol": payload.protocol or session["protocol"],
            "snr_db": payload.snr_db,
            "sync_snr_db": payload.sync_snr_db,
            "decode_ms": payload.decode_ms,
            "hard_errors": payload.hard_errors,
            "combined_used": payload.combined_used,
            "sample_rate": payload.sample_rate,
        }
    )

    return {
        "accepted": True,
        "message": f"حاضر — تم تسجيل {student_name} بنجاح.",
        "elapsed_sec": elapsed_sec,
    }


@app.get("/api/session/active")
async def get_active_session() -> JSONResponse:
    if active_session_id is None:
        return JSONResponse(status_code=404, content={"detail": "لا توجد جلسة نشطة حالياً."})

    session = sessions.get(active_session_id)
    now = time.monotonic()
    if session is None or now > session["expires_at"]:
        return JSONResponse(status_code=404, content={"detail": "لا توجد جلسة نشطة حالياً."})

    # Single Source of Truth: never return the secret 16-bit code
    return JSONResponse(
        content={
            "session_id": active_session_id,
            "mode": session["mode"],
            "protocol": session["protocol"],
            "audio_params": session["audio_params"],
            "duration_sec": session["duration_sec"],
            "remaining_sec": round(max(0.0, session["expires_at"] - now), 1),
        }
    )


@app.get("/api/session/{session_id}")
async def get_session(session_id: str) -> JSONResponse:
    session = sessions.get(session_id)
    if session is None:
        return JSONResponse(status_code=404, content={"detail": "الجلسة غير موجودة."})

    now = time.monotonic()
    active = now <= session["expires_at"]
    # Single Source of Truth: never return the secret 16-bit code
    return JSONResponse(
        content={
            "active": active,
            "mode": session["mode"],
            "protocol": session["protocol"],
            "audio_params": session["audio_params"],
            "duration_sec": session["duration_sec"],
            "remaining_sec": round(max(0.0, session["expires_at"] - now), 1),
            "attendees": session["attendees"],
            "records": session["records"],
        }
    )


app.mount("/static", StaticFiles(directory=STATIC_DIR, html=False), name="static_files")
app.mount("/", StaticFiles(directory=STATIC_DIR, html=False), name="static")