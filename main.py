# Owner: backend member

from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

app = FastAPI(title="Acoustic Attendance Verification MVP")

STATIC_DIR = Path(__file__).resolve().parent / "static"


@app.post("/api/session/start")
async def start_session() -> JSONResponse:
    # TODO (Section 5 & Section 6):
    # - Single Source of Truth: server generates and stores the secret 16-bit code in RAM only.
    # - Create a new active session with a 15-second expiration window (expires_at = now + 15s).
    # - Return { "session_id": "...", "code": "<16-bit>", "duration_sec": 15 }.
    return JSONResponse(status_code=501, content={"detail": "Not implemented"})


@app.post("/api/attendance/verify")
async def verify_attendance() -> JSONResponse:
    # TODO (Section 5 & Section 6):
    # - Single Source of Truth: server holds the valid code; student never receives it or checks match locally.
    # - Accept attendance only if ALL four Section 5 conditions hold:
    #   1. session_id exists and is active.
    #   2. Request arrives within the 15-second limit (now <= expires_at).
    #   3. Submitted 16-bit code matches the session code 100% (no partial/50% matching).
    #   4. Student has not already been marked present in this session (prevent duplicates).
    # - Return { "accepted": true/false, "message": "...", "elapsed_sec": <float> }.
    return JSONResponse(status_code=501, content={"detail": "Not implemented"})


@app.get("/api/session/active")
async def get_active_session() -> JSONResponse:
    # TODO (Section 5):
    # - Single Source of Truth: return ONLY { "session_id": "..." } for the currently active session.
    # - NEVER return the secret 16-bit code on this endpoint (used by student.html).
    return JSONResponse(status_code=501, content={"detail": "Not implemented"})


@app.get("/api/session/{session_id}")
async def get_session(session_id: str) -> JSONResponse:
    # TODO (Section 5 & Section 6):
    # - Single Source of Truth: NEVER return the secret 16-bit code on this endpoint.
    # - Verify session_id exists and return { "active": true/false, "attendees": [...] }.
    return JSONResponse(status_code=501, content={"detail": "Not implemented"})


# Mount static files at root AFTER registering API routes so /teacher.html and /student.html work.
app.mount("/", StaticFiles(directory=STATIC_DIR, html=False), name="static")
