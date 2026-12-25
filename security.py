"""Security extension point (owned by the backend partner).

main.py calls two functions. Add protection HERE; do not edit main.py or the HTML.

Order inside one database transaction:
    session open -> student registered -> not already present
    -> before_verify() -> secret code comparison -> after_result()

Rules
  * Do not call conn.commit(), conn.rollback() or conn.executescript(): they would
    break the request's transaction. An exception raised here rolls everything back.
  * Keep your state in your OWN tables, created lazily with
    conn.execute("CREATE TABLE IF NOT EXISTS sec_...").
  * Reading the core table `attendance` is fine; do not write to it.

Where to add each protection
  1. Device lock (before_verify): refuse if this device_token already recorded a
     DIFFERENT student in this session:
         SELECT 1 FROM attendance
         WHERE session_id=? AND device_token=? AND external_id<>?
     The token lives in the browser's storage, so this only deters casual cheating.
  2. Rate limiting (before_verify reads, after_result counts reason == "bad_code").
     This is the most urgent item: a 16-bit code can be guessed by a script.
     WARNING: do not lock by external_id alone, or anyone can lock a classmate out
     by sending wrong codes with their ID. Key on device_token and client traffic
     (a token is easy to reset, so also cap the total failures per session).
  3. Anomaly log (after_result): store rejected attempts. Do not count
     reason == "blocked" as a new failure.

The client IP and login identity are not passed in; adding them needs a change to
main.py, so agree on that together.
"""

from __future__ import annotations

import sqlite3
from typing import Optional


def before_verify(conn: sqlite3.Connection, session: sqlite3.Row, external_id: str,
                  device_token: str, now: float) -> tuple[bool, Optional[str]]:
    """Return (False, "Arabic message for the student") to block the attempt."""
    return True, None


def after_result(conn: sqlite3.Connection, session: sqlite3.Row, external_id: str,
                 device_token: str, accepted: bool, reason: Optional[str], now: float) -> None:
    """Observe the outcome. reason: None, "bad_code", "conflict" or "blocked"."""
    return None
