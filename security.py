"""Security extension point (owned by the backend partner).

Implements inside the caller's BEGIN IMMEDIATE transaction:
  1. Blank device_token rejection (defends against whitespace-only tokens).
  2. Per-session MVP device lock (deters casual proxy check-in on the same browser).
  3. Sliding-window rate limiting keyed on device_token (avoids locking out a
     classmate by external_id) plus a session-wide circuit breaker.
  4. Audit logging in a dedicated `sec_events` table.

Rules preserved: no commit(), no rollback(), no executescript(), no writes to `attendance`.
"""

from __future__ import annotations

import sqlite3
from typing import Optional

DEVICE_MAX_FAILURES = 5
DEVICE_WINDOW_SEC = 180.0

SESSION_MAX_FAILURES = 60
SESSION_WINDOW_SEC = 60.0

MSG_MISSING_DEVICE = "معرّف الجهاز مفقود."
MSG_DEVICE_REUSE = "تم رفض التسجيل: هذا الجهاز سجّل حضور طالب آخر في هذه الجلسة."
MSG_RATE_DEVICE = "تم إيقاف المحاولات مؤقتاً لهذا الجهاز بسبب كثرة الرموز الخاطئة. انتظر قليلاً ثم أعد المحاولة."
MSG_RATE_SESSION = "تم إيقاف التحقق مؤقتاً بسبب كثرة المحاولات الخاطئة في هذه الجلسة. انتظر دقيقة وأعد المحاولة."


def _ensure_tables(conn: sqlite3.Connection) -> None:
    """Create security-owned table and index lazily inside the current transaction."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS sec_events (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id    TEXT    NOT NULL,
            external_id   TEXT,
            device_token  TEXT,
            outcome       TEXT    NOT NULL,
            detail        TEXT,
            created_at    REAL    NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS ix_sec_events_lookup
        ON sec_events (session_id, outcome, created_at, device_token)
        """
    )


def _normalize_token(device_token: Optional[str]) -> str:
    return (device_token or "").strip().lower()


def _log_event(
    conn: sqlite3.Connection,
    session_id: str,
    external_id: Optional[str],
    token: str,
    outcome: str,
    detail: Optional[str],
    now: float,
) -> None:
    conn.execute(
        """
        INSERT INTO sec_events (session_id, external_id, device_token, outcome, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (session_id, external_id, token, outcome, detail, now),
    )


def _log_once_in_window(
    conn: sqlite3.Connection,
    session_id: str,
    external_id: Optional[str],
    token: str,
    outcome: str,
    detail: str,
    now: float,
    window_sec: float,
) -> None:
    exists = conn.execute(
        """
        SELECT 1
        FROM sec_events
        WHERE session_id = ?
          AND device_token = ?
          AND outcome = ?
          AND created_at >= ?
        LIMIT 1
        """,
        (session_id, token, outcome, now - window_sec),
    ).fetchone()
    if exists is None:
        _log_event(conn, session_id, external_id, token, outcome, detail, now)


def before_verify(
    conn: sqlite3.Connection,
    session: sqlite3.Row,
    external_id: str,
    device_token: str,
    now: float,
) -> tuple[bool, Optional[str]]:
    """Return (False, 'Arabic message') to block the attempt before code comparison."""
    _ensure_tables(conn)
    sid = session["id"]
    token = _normalize_token(device_token)

    # 1. Reject blank / whitespace-only tokens (main.py checks min_length before strip).
    if not token:
        _log_once_in_window(
            conn, sid, external_id, "", "blocked_missing_device", "blank token", now, 60.0
        )
        return False, MSG_MISSING_DEVICE

    # 2. MVP anti-proxy device lock: one browser token may record only one student per session.
    holder = conn.execute(
        """
        SELECT external_id
        FROM attendance
        WHERE session_id = ?
          AND LOWER(TRIM(device_token)) = ?
          AND external_id <> ?
        LIMIT 1
        """,
        (sid, token, external_id),
    ).fetchone()
    if holder is not None:
        _log_event(
            conn,
            sid,
            external_id,
            token,
            "blocked_device_reuse",
            f"already used by '{holder[0]}'",
            now,
        )
        return False, MSG_DEVICE_REUSE

    # 3. Per-device rate limit (keyed on device_token, never external_id alone).
    device_failures = conn.execute(
        """
        SELECT COUNT(*)
        FROM sec_events
        WHERE session_id = ?
          AND outcome = 'bad_code'
          AND created_at >= ?
          AND device_token = ?
        """,
        (sid, now - DEVICE_WINDOW_SEC, token),
    ).fetchone()[0]
    if device_failures >= DEVICE_MAX_FAILURES:
        _log_once_in_window(
            conn,
            sid,
            external_id,
            token,
            "blocked_rate_device",
            f"{device_failures} bad codes in {int(DEVICE_WINDOW_SEC)}s",
            now,
            DEVICE_WINDOW_SEC,
        )
        return False, MSG_RATE_DEVICE

    # 4. Session-wide circuit breaker (slows token-rotating brute force).
    session_failures = conn.execute(
        """
        SELECT COUNT(*)
        FROM sec_events
        WHERE session_id = ?
          AND outcome = 'bad_code'
          AND created_at >= ?
        """,
        (sid, now - SESSION_WINDOW_SEC),
    ).fetchone()[0]
    if session_failures >= SESSION_MAX_FAILURES:
        _log_once_in_window(
            conn,
            sid,
            external_id,
            "",
            "blocked_rate_session",
            f"{session_failures} bad codes in {int(SESSION_WINDOW_SEC)}s",
            now,
            SESSION_WINDOW_SEC,
        )
        return False, MSG_RATE_SESSION

    return True, None


def after_result(
    conn: sqlite3.Connection,
    session: sqlite3.Row,
    external_id: str,
    device_token: str,
    accepted: bool,
    reason: Optional[str],
    now: float,
) -> None:
    """Observe the outcome. Blocked attempts are logged inside before_verify."""
    if reason == "blocked":
        return None
    _ensure_tables(conn)
    outcome = "accepted" if accepted else (reason or "unknown")
    _log_event(
        conn, session["id"], external_id, _normalize_token(device_token), outcome, None, now
    )
    return None