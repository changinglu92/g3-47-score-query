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
from urllib.parse import parse_qs, unquote, urlparse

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
SCORE_FILE = os.environ.get("G347_SCORE_FILE", os.path.join(DATA_DIR, "scores.json"))
CURRENT_STAGE = "高三上 第三次综合考试"
COOKIE_NAME = "g347_teacher"
COOKIE_PATH = "/g3-47-score-query/"
SESSION_HOURS = 12
PBKDF2_ITERS = 260000
TZ = timezone(timedelta(hours=8))
NAME_RE = re.compile(r"^[\u4e00-\u9fffA-Za-z0-9_·•\-]{2,20}$")

_login_hits: dict[str, list[float]] = {}
_names_cache: dict = {"mtime": 0, "names": set()}
_scores_cache: dict = {"mtime": 0, "by_name": {}}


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



FORBIDDEN_SCORE_KEYS = {
    "准考证号",
    "自定义考号",
    "身份证号",
    "idHash",
    "hukou",
    "password",
    "IP",
    "UA",
}


def _strip_forbidden(obj):
    if isinstance(obj, dict):
        return {k: _strip_forbidden(v) for k, v in obj.items() if k not in FORBIDDEN_SCORE_KEYS}
    if isinstance(obj, list):
        return [_strip_forbidden(x) for x in obj]
    return obj


def load_scores() -> dict[str, dict]:
    """Name -> sanitized student score record. Private DATA_DIR only."""
    try:
        mtime = os.path.getmtime(SCORE_FILE)
    except OSError:
        return dict(_scores_cache["by_name"])
    if mtime != _scores_cache["mtime"]:
        try:
            with open(SCORE_FILE, "r", encoding="utf-8") as f:
                raw = json.load(f)
            by_name: dict[str, dict] = {}
            if isinstance(raw, list):
                rows = raw
            elif isinstance(raw, dict) and isinstance(raw.get("students"), list):
                rows = raw["students"]
            else:
                rows = []
            for item in rows:
                if not isinstance(item, dict):
                    continue
                name = str(item.get("name") or "").strip()
                if not name:
                    continue
                by_name[name] = _strip_forbidden(item)
            _scores_cache["mtime"] = mtime
            _scores_cache["by_name"] = by_name
        except (OSError, json.JSONDecodeError, TypeError):
            pass
    return dict(_scores_cache["by_name"])


def _is_blank(v) -> bool:
    return v is None or v == "" or v == "-" or v == "—"


def _is_absent(v) -> bool:
    if _is_blank(v):
        return False
    return "缺考" in str(v)


def _numish(v):
    if _is_blank(v) or _is_absent(v):
        return None
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v
    try:
        return float(str(v).strip())
    except (TypeError, ValueError):
        return None


def _subject(label: str, score, rank, delta) -> dict:
    return {
        "name": label,
        "score": None if _is_blank(score) else score,
        "rank": None if _is_blank(rank) else rank,
        "delta": None if _is_blank(delta) else delta,
        "absent": _is_absent(score),
    }


def build_student_view(rec: dict) -> dict:
    latest = rec.get("latest") if isinstance(rec.get("latest"), dict) else {}
    exams = rec.get("exams") if isinstance(rec.get("exams"), list) else []
    has_third = any(isinstance(e, dict) and e.get("阶段") == CURRENT_STAGE for e in exams)
    lang_label = str(rec.get("langLabel") or latest.get("选考科目") or "").strip()
    # Prefer explicit langLabel (英语/日语)
    lang = str(rec.get("langLabel") or "").strip() or "英语"
    class_name = str(latest.get("班级") or "").strip()
    electives = str(latest.get("选考科目") or "").strip()

    total = latest.get("总分")
    absent = _is_absent(total)
    # 缺考学生可能只有 latest、没有写入 exams 场次
    has_record = bool(has_third) or absent or not _is_blank(total)
    has_scores = has_record and not absent and _numish(total) is not None

    subjects = [
        _subject("语文", latest.get("语文"), latest.get("语文级排"), latest.get("语文进退步")),
        _subject("数学", latest.get("数学"), latest.get("数学级排"), latest.get("数学进退步")),
    ]
    if lang == "日语" or (not _is_blank(latest.get("日语")) and _is_blank(latest.get("英语总分"))):
        subjects.append(_subject("日语", latest.get("日语"), latest.get("日语级排"), latest.get("日语进退步")))
        lang = "日语"
    else:
        subjects.append(
            _subject("英语", latest.get("英语总分"), latest.get("英语总分级排"), latest.get("英语总分进退步"))
        )
        lang = "英语"
    subjects.append(_subject("历史", latest.get("历史"), latest.get("历史级排"), latest.get("历史进退步")))
    subjects.append(_subject("政治", latest.get("政治"), latest.get("政治级排"), latest.get("政治进退步")))
    if not _is_blank(latest.get("生物学")) or "生" in electives:
        subjects.append(_subject("生物", latest.get("生物学"), latest.get("生物级排"), latest.get("生物进退步")))
    if not _is_blank(latest.get("化学")) or "化" in electives:
        subjects.append(_subject("化学", latest.get("化学"), latest.get("化学级排"), latest.get("化学进退步")))

    total_num = _numish(total)
    cut = None
    if total_num is not None:
        cut = {
            "doubleFirst": {"line": 589, "diff": round(total_num - 589, 2)},
            "specialControl": {"line": 528, "diff": round(total_num - 528, 2)},
            "undergrad": {"line": 323, "diff": round(total_num - 323, 2)},
            "note": "历史方向选考总分对照",
        }

    return {
        "ok": True,
        "name": str(rec.get("name") or ""),
        "langLabel": lang,
        "className": class_name,
        "electives": electives,
        "examLabel": "第三次综合",
        "examStage": CURRENT_STAGE,
        "hasRecord": has_record,
        "hasScores": has_scores,
        "absent": bool(absent) if has_record else False,
        "message": (
            "本次缺考/暂无成绩"
            if (has_record and absent) or not has_record
            else ""
        ),
        "latest": {
            "total": None if _is_blank(total) else total,
            "rank": None if _is_blank(latest.get("总分级排")) else latest.get("总分级排"),
            "delta": None if _is_blank(latest.get("总分进退步")) else latest.get("总分进退步"),
            "absent": bool(absent),
            "subjects": subjects,
        },
        "cutLines": cut,
        # Public-page shape for teacher 履历 / charts (already stripped of forbidden keys).
        "latestRecord": latest,
        "exams": [e for e in exams if isinstance(e, dict)],
    }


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
        parsed = urlparse(self.path)
        path = parsed.path
        if path in ("/", "/health"):
            self._send(200, {"ok": True})
            return
        if path == "/stats":
            if not valid_session(self._cookie_token()):
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            self._send(200, summarize(read_log()))
            return
        if path == "/student":
            self._student(parsed.query)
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


    def _student(self, query: str):
        if not valid_session(self._cookie_token()):
            # same status whether or not the name exists
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        qs = parse_qs(query, keep_blank_values=False)
        raw_name = ""
        if "name" in qs and qs["name"]:
            raw_name = unquote(qs["name"][0] or "")
        name = str(raw_name).strip()
        if not NAME_RE.match(name):
            self._send(400, {"ok": False, "error": "bad_name"})
            return
        rec = load_scores().get(name)
        if not rec:
            self._send(404, {"ok": False, "error": "not_found"})
            return
        self._send(200, build_student_view(rec))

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
    load_scores()
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    sys.stderr.write(
        "g347-api listening on %s:%s data=%s teacher_pw=%s names=%d scores=%d\n"
        % (HOST, PORT, DATA_DIR, "yes" if teacher_configured() else "not_configured", len(load_names()), len(load_scores()))
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
