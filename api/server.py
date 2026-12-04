#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Query-log + teacher admin API. Bind to 127.0.0.1 only. No ID numbers."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

try:
    import fcntl
except ImportError:
    fcntl = None

HOST = os.environ.get("G347_API_HOST", "127.0.0.1")
PORT = int(os.environ.get("G347_API_PORT", "1947"))
DATA_DIR = os.environ.get("G347_DATA_DIR", "/var/www/data/g3-47-score-query")
NAMES_FILE = os.environ.get("G347_NAMES_FILE", os.path.join(DATA_DIR, "names.json"))
LOG_FILE = os.environ.get("G347_LOG_FILE", os.path.join(DATA_DIR, "query-log.json"))
TEACHER_PW_FILE = os.environ.get("G347_TEACHER_PW", os.path.join(DATA_DIR, "teacher.pw"))
SESSION_DIR = os.environ.get("G347_SESSIONS", os.path.join(DATA_DIR, "sessions"))
COOKIE_NAME = "g347_teacher"
COOKIE_PATH = "/g3-47-score-query/"
SESSION_HOURS = 12
PBKDF2_ITERS = 260000
TZ = timezone(timedelta(hours=8))
NAME_RE = re.compile(r"^[\u4e00-\u9fffA-Za-z0-9_·•\-]{2,20}$")

_login_hits: dict[str, list[float]] = {}
_names_cache: dict = {"mtime": 0, "names": set()}


def now_iso() -> str:
    return datetime.now(TZ).replace(microsecond=0).isoformat()


def atomic_write(path: str, data: str, mode: int = 0o660) -> None:
    folder = os.path.dirname(path)
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        os.chmod(path, mode)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def hash_password(password: str, salt: bytes | None = None) -> str:
    if salt is None:
        salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERS)
    return "pbkdf2_sha256$%d$%s$%s" % (PBKDF2_ITERS, salt.hex(), dk.hex())


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, iters_s, salt_hex, hash_hex = stored.strip().split("$")
    except ValueError:
        return False
    if scheme != "pbkdf2_sha256":
        return False
    try:
        iters = int(iters_s)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
    except ValueError:
        return False
    got = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters)
    return hmac.compare_digest(got, expected)


def teacher_configured() -> bool:
    return os.path.isfile(TEACHER_PW_FILE) and os.path.getsize(TEACHER_PW_FILE) > 0


def load_password_hash() -> str | None:
    if not teacher_configured():
        return None
    try:
        with open(TEACHER_PW_FILE, "r", encoding="utf-8") as f:
            line = f.read().strip().splitlines()[0].strip()
        return line or None
    except OSError:
        return None


def load_names() -> set[str]:
    try:
        mtime = os.path.getmtime(NAMES_FILE)
    except OSError:
        return set(_names_cache["names"])
    if mtime != _names_cache["mtime"]:
        try:
            with open(NAMES_FILE, "r", encoding="utf-8") as f:
                raw = json.load(f)
            names = {str(n).strip() for n in raw if str(n).strip()}
            _names_cache["mtime"] = mtime
            _names_cache["names"] = names
        except (OSError, json.JSONDecodeError, TypeError):
            pass
    return set(_names_cache["names"])


VISIT_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{16,64}$")
# Visible dwell can never exceed the wall-clock time since the visit started
# (+ small slack for clock skew), and is hard-capped at 3 hours per visit.
MAX_DWELL_SECONDS = 3 * 3600
DWELL_CLOCK_SLACK_SECONDS = 60


def clean_visit_id(value) -> str | None:
    if isinstance(value, str) and VISIT_ID_RE.match(value):
        return value
    return None


def clean_dwell(value) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if value != value or value in (float("inf"), float("-inf")):
            return None
        v = int(value)
        if v < 0:
            return None
        return min(v, MAX_DWELL_SECONDS)
    return None


def _normalize_event(item) -> dict | None:
    if not isinstance(item, dict):
        return None
    name = str(item.get("name") or "").strip()
    at = str(item.get("at") or "").strip()
    if not name or not at:
        return None
    ev = {"name": name, "at": at}
    vid = clean_visit_id(item.get("visitId"))
    if vid:
        ev["visitId"] = vid
    dwell = clean_dwell(item.get("dwellSeconds"))
    if dwell is not None:
        ev["dwellSeconds"] = dwell
    if isinstance(item.get("saved"), bool):
        ev["saved"] = item["saved"]
    return ev


def read_log() -> list[dict]:
    if not os.path.isfile(LOG_FILE):
        return []
    try:
        with open(LOG_FILE, "r", encoding="utf-8") as f:
            if fcntl:
                fcntl.flock(f.fileno(), fcntl.LOCK_SH)
            data = json.load(f)
        ev = data.get("events") if isinstance(data, dict) else data
        if not isinstance(ev, list):
            return []
        out = []
        for item in ev:
            norm = _normalize_event(item)
            if norm:
                out.append(norm)
        return out
    except (OSError, json.JSONDecodeError):
        return []


class _LogLock:
    """Exclusive lock around read-modify-write of the query log."""

    def __enter__(self):
        os.makedirs(DATA_DIR, exist_ok=True)
        self.lf = open(LOG_FILE + ".lock", "a+")
        if fcntl:
            fcntl.flock(self.lf.fileno(), fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        try:
            self.lf.close()
        except OSError:
            pass
        return False


def _write_events(events: list[dict]) -> None:
    # keep last 20k events
    if len(events) > 20000:
        events = events[-20000:]
    payload = json.dumps({"events": events}, ensure_ascii=False, indent=2) + "\n"
    atomic_write(LOG_FILE, payload, 0o660)


def append_log(name: str, at: str, visit_id: str | None = None, tracked: bool = False) -> None:
    with _LogLock():
        events = read_log()
        if visit_id and any(e.get("visitId") == visit_id and e["name"] == name for e in events):
            # same visit already recorded (e.g. retried request): never count twice
            return
        ev = {"name": name, "at": at}
        if visit_id:
            ev["visitId"] = visit_id
        if tracked:
            # new client measures dwell/save, so start from known "0 秒 / 未保存"
            ev["dwellSeconds"] = 0
            ev["saved"] = False
        events.append(ev)
        _write_events(events)


def _seconds_since(iso) -> float | None:
    try:
        started = datetime.fromisoformat(str(iso))
    except (TypeError, ValueError):
        return None
    if started.tzinfo is None:
        started = started.replace(tzinfo=TZ)
    return max(0.0, (datetime.now(TZ) - started).total_seconds())


def update_visit(name: str, visit_id: str, dwell: int | None, saved: bool | None) -> bool:
    """Patch dwell/saved on an existing visit. Never appends a new query."""
    with _LogLock():
        events = read_log()
        target = None
        for e in reversed(events):
            if e.get("visitId") == visit_id and e["name"] == name:
                target = e
                break
        if target is None:
            # The visit's own /log may still be in flight (or was lost on a quick exit).
            # Record it once here; a later /log with the same visitId is ignored.
            target = {
                "name": name,
                "at": now_iso(),
                "visitId": visit_id,
                "dwellSeconds": 0,
                "saved": False,
            }
            events.append(target)
            changed = True
        else:
            changed = False
        if dwell is not None:
            prev = target.get("dwellSeconds")
            prev = prev if isinstance(prev, int) else 0
            new = min(dwell, MAX_DWELL_SECONDS)
            elapsed = _seconds_since(target.get("at"))
            if elapsed is not None:
                new = min(new, int(elapsed) + DWELL_CLOCK_SLACK_SECONDS)
            if new > prev or "dwellSeconds" not in target:
                target["dwellSeconds"] = max(new, prev)
                changed = True
        if saved is True and target.get("saved") is not True:
            target["saved"] = True
            changed = True
        if changed:
            _write_events(events)
        return True


def _visit_view(ev: dict) -> dict:
    return {
        "at": ev["at"],
        "dwellSeconds": ev["dwellSeconds"] if isinstance(ev.get("dwellSeconds"), int) else None,
        "saved": ev["saved"] if isinstance(ev.get("saved"), bool) else None,
    }


def _saved_rollup(visits: list[dict]):
    flags = [v["saved"] for v in visits]
    if any(f is True for f in flags):
        return True
    if flags and all(f is False for f in flags):
        return False
    return None


def summarize(events: list[dict]) -> dict:
    names = sorted(load_names())
    by: dict[str, list[dict]] = {n: [] for n in names}
    for ev in events:
        by.setdefault(ev["name"], []).append(ev)
    students = []
    for name, evs in by.items():
        evs_sorted = sorted(evs, key=lambda e: e["at"])
        visits = [_visit_view(e) for e in evs_sorted]
        last = visits[-1] if visits else None
        students.append({
            "name": name,
            "count": len(visits),
            "lastAt": evs_sorted[-1]["at"] if evs_sorted else "",
            "times": [e["at"] for e in evs_sorted],
            "visits": visits,
            "lastDwellSeconds": last["dwellSeconds"] if last else None,
            "lastSaved": last["saved"] if last else None,
            "everSaved": _saved_rollup(visits),
        })
    queried = [s for s in students if s["count"] > 0]
    queried.sort(key=lambda s: (s["lastAt"], s["count"]), reverse=True)
    pending = [s["name"] for s in students if s["count"] == 0 and s["name"] in names]
    pending.sort()
    return {
        "ok": True,
        "generatedAt": now_iso(),
        "totalQueries": len(events),
        "queriedCount": len(queried),
        "pendingCount": len(pending),
        "classSize": len(names),
        "queried": queried,
        "pending": pending,
    }


def rate_limited(ip: str) -> bool:
    now = time.time()
    hits = [t for t in _login_hits.get(ip, []) if now - t < 600]
    _login_hits[ip] = hits
    return len(hits) >= 8


def note_login_attempt(ip: str) -> None:
    _login_hits.setdefault(ip, []).append(time.time())


def new_session() -> str:
    os.makedirs(SESSION_DIR, exist_ok=True)
    token = secrets.token_urlsafe(32)
    exp = int(time.time()) + SESSION_HOURS * 3600
    path = os.path.join(SESSION_DIR, token)
    atomic_write(path, json.dumps({"exp": exp}) + "\n", 0o660)
    return token


def valid_session(token: str | None) -> bool:
    if not token or not re.fullmatch(r"[A-Za-z0-9_\-]{20,80}", token):
        return False
    path = os.path.join(SESSION_DIR, token)
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        exp = int(data.get("exp") or 0)
        if exp < time.time():
            try:
                os.unlink(path)
            except OSError:
                pass
            return False
        return True
    except (OSError, json.JSONDecodeError, ValueError, TypeError):
        return False


def drop_session(token: str | None) -> None:
    if not token or not re.fullmatch(r"[A-Za-z0-9_\-]{20,80}", token):
        return
    path = os.path.join(SESSION_DIR, token)
    try:
        os.unlink(path)
    except OSError:
        pass


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("g347-api " + (fmt % args) + "\n")

    def _client_ip(self) -> str:
        real = (self.headers.get("X-Real-IP") or "").strip()
        if re.fullmatch(r"[0-9a-fA-F.:]+", real):
            return real
        return self.client_address[0]

    def _cookie_token(self) -> str | None:
        raw = self.headers.get("Cookie") or ""
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:
            return None
        morsel = jar.get(COOKIE_NAME)
        return morsel.value if morsel else None

    def _set_cookie(self, token: str | None, clear: bool = False) -> str:
        if clear or not token:
            return (
                f"{COOKIE_NAME}=; Path={COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax"
            )
        max_age = SESSION_HOURS * 3600
        return (
            f"{COOKIE_NAME}={token}; Path={COOKIE_PATH}; Max-Age={max_age}; "
            "HttpOnly; Secure; SameSite=Lax"
        )

    def _send(self, code: int, body, extra_headers: list[tuple[str, str]] | None = None) -> None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self, max_bytes: int = 4096):
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > max_bytes:
            return None
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return None

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/", "/health"):
            self._send(200, {"ok": True})
            return
        if path == "/stats":
            if not valid_session(self._cookie_token()):
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            self._send(200, summarize(read_log()))
            return
        self._send(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/log":
            self._log_query()
            return
        if path in ("/log/update", "/log-update"):
            self._log_update()
            return
        if path == "/login":
            self._login()
            return
        if path == "/logout":
            token = self._cookie_token()
            drop_session(token)
            self._send(200, {"ok": True}, [("Set-Cookie", self._set_cookie(None, clear=True))])
            return
        self._send(404, {"ok": False, "error": "not_found"})

    def _log_query(self):
        payload = self._read_json(1024)
        if not isinstance(payload, dict):
            self._send(400, {"ok": False, "error": "bad_json"})
            return
        name = str(payload.get("name") or "").strip()
        if not NAME_RE.match(name) or name not in load_names():
            # do not reveal whether a name exists
            self._send(200, {"ok": True})
            return
        visit_id = clean_visit_id(payload.get("visitId"))
        tracked = payload.get("tracked") is True and visit_id is not None
        try:
            append_log(name, now_iso(), visit_id, tracked)
        except OSError as exc:
            sys.stderr.write("g347-api log write failed: %s\n" % exc)
            self._send(500, {"ok": False, "error": "write_failed"})
            return
        self._send(200, {"ok": True})

    def _log_update(self):
        payload = self._read_json(1024)
        if not isinstance(payload, dict):
            self._send(400, {"ok": False, "error": "bad_json"})
            return
        name = str(payload.get("name") or "").strip()
        visit_id = clean_visit_id(payload.get("visitId"))
        if not visit_id or not NAME_RE.match(name) or name not in load_names():
            # do not reveal whether a name exists
            self._send(200, {"ok": True})
            return
        dwell = clean_dwell(payload.get("dwellSeconds"))
        saved = True if payload.get("saved") is True else None
        try:
            update_visit(name, visit_id, dwell, saved)
        except OSError as exc:
            sys.stderr.write("g347-api log update failed: %s\n" % exc)
            self._send(500, {"ok": False, "error": "write_failed"})
            return
        self._send(200, {"ok": True})

    def _login(self):
        ip = self._client_ip()
        if rate_limited(ip):
            self._send(429, {"ok": False, "error": "too_many"})
            return
        stored = load_password_hash()
        if not stored:
            self._send(503, {"ok": False, "error": "not_configured"})
            return
        payload = self._read_json(4096)
        password = ""
        if isinstance(payload, dict):
            password = str(payload.get("password") or "")
        note_login_attempt(ip)
        if not password or not verify_password(password, stored):
            time.sleep(0.25)
            self._send(401, {"ok": False, "error": "bad_password"})
            return
        token = new_session()
        self._send(200, {"ok": True}, [("Set-Cookie", self._set_cookie(token))])


def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    os.makedirs(SESSION_DIR, exist_ok=True)
    load_names()
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    sys.stderr.write(
        "g347-api listening on %s:%s data=%s teacher_pw=%s names=%d\n"
        % (HOST, PORT, DATA_DIR, "yes" if teacher_configured() else "not_configured", len(load_names()))
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
