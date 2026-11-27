"""Honey Watch server: accounts, sensors, and the attacks each account's sensors report.

  POST   /api/auth/signup, /api/auth/login, /api/auth/logout    session cookie
  GET    /api/me                      the account and its sensors
  POST   /api/me/password             change the password
  DELETE /api/me                      delete the account and everything it stored
  POST   /api/sensors                 new sensor: returns its key, shown once
  POST   /api/sensors/{id}/rotate     new key for a sensor
  DELETE /api/sensors/{id}

  POST /api/sensor/hello     a sensor checks its key (used by the setup)
  POST /api/ingest           events in the native format
  POST /api/ingest/glutton   events as Glutton's HTTP producer sends them

  GET /api/events   latest events of the account, newest first
  GET /api/stats    counters and top lists over a time window
  GET /api/stream   live events (Server-Sent Events)

Sensors authenticate with their key, browsers with the session cookie. Every stored row
carries the account it belongs to, and every read is filtered on it.
"""
import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from typing import Optional
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

import glutton

DB_PATH = os.environ.get("DB_PATH", "/data/honeywatch.db")
GEOIP_PATH = os.environ.get("GEOIP_PATH", "/data/geoip.mmdb")
RETENTION_DAYS = float(os.environ.get("RETENTION_DAYS", "30"))
ALLOW_SIGNUP = os.environ.get("ALLOW_SIGNUP", "true").lower() in ("1", "true", "yes", "on")
MAX_SENSORS = int(os.environ.get("MAX_SENSORS", "10"))
# Per sensor: sustained events per second, and how many may arrive at once.
INGEST_RATE = float(os.environ.get("INGEST_RATE", "50"))
INGEST_BURST = float(os.environ.get("INGEST_BURST", "3000"))
SESSION_DAYS = 30
COOKIE = "hw_session"
WEB_DIR = os.environ.get("WEB_DIR")  # dev only: serve the site without the web container

app = FastAPI(title="honey-watch", docs_url=None, redoc_url=None, openapi_url=None)
_lock = threading.Lock()          # the one writer
_subscribers = {}                 # user id -> set of queues (open dashboards)

db = sqlite3.connect(DB_PATH, check_same_thread=False)
db.row_factory = sqlite3.Row
# A database from the single-user version (no accounts): its events are set aside, not mixed in.
if any(db.execute("SELECT 1 FROM sqlite_master WHERE name = 'events'")) and \
        "user_id" not in [c["name"] for c in db.execute("PRAGMA table_info(events)")]:
    db.executescript("""
    DROP INDEX IF EXISTS idx_events_ts; DROP INDEX IF EXISTS idx_events_category; DROP INDEX IF EXISTS idx_events_ip;
    ALTER TABLE events RENAME TO events_legacy;
    DROP TABLE IF EXISTS tally; DROP TABLE IF EXISTS meta;
    """)
db.executescript("""
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires REAL NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sensors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL, name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE, key_hint TEXT NOT NULL,
    created_at REAL NOT NULL, last_seen REAL, events INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sensors_user ON sensors(user_id);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL, sensor_id INTEGER,
    ts REAL NOT NULL,
    sensor TEXT, service TEXT, kind TEXT, category TEXT,
    src_ip TEXT, src_port INTEGER, dst_port INTEGER, country TEXT,
    username TEXT, password TEXT, summary TEXT, data TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id);
CREATE INDEX IF NOT EXISTS idx_events_user_ts ON events(user_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_user_category ON events(user_id, category);
CREATE INDEX IF NOT EXISTS idx_events_user_ip ON events(user_id, src_ip);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
-- Hourly counters behind /api/stats: grouping the raw events is far too slow once they are
-- counted in hundreds of thousands.
CREATE TABLE IF NOT EXISTS tally (
    user_id INTEGER NOT NULL, key TEXT NOT NULL, bucket INTEGER NOT NULL, value TEXT NOT NULL, n INTEGER NOT NULL,
    PRIMARY KEY (user_id, key, bucket, value)
) WITHOUT ROWID;
""")

# Reads never wait for a write: each thread gets its own connection (WAL lets them run side by side).
_local = threading.local()


def _reader():
    conn = getattr(_local, "conn", None)
    if conn is None:
        conn = _local.conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
    return conn


# --- GeoIP (optional: drop a country .mmdb at GEOIP_PATH) --------------------

_geo = None
_geo_cache = {}
try:
    import maxminddb
    if os.path.exists(GEOIP_PATH):
        _geo = maxminddb.open_database(GEOIP_PATH)
except Exception:
    _geo = None


def country_of(ip):
    if _geo is None:
        return None
    if ip not in _geo_cache:
        if len(_geo_cache) > 20000:
            _geo_cache.clear()
        try:
            record = _geo.get(ip) or {}
            _geo_cache[ip] = (record.get("country") or {}).get("iso_code")
        except Exception:
            _geo_cache[ip] = None
    return _geo_cache[ip]


# --- Classification: raw event -> attack category (the dashboard's monsters) --

_EXPLOIT = re.compile(
    r"\.\./|%2e%2e|/etc/passwd|\$\{jndi|cgi-bin|/bin/(ba)?sh|wget|curl[ +]|<script|union.{1,20}select"
    r"|eval\(|base64_decode|phpunit|shell|cmd=|exec=|invokefunction|/actuator|/boaform|/hnap1"
    r"|gponform|setup\.cgi|\$\(|`", re.I)
_UA_EXPLOIT = re.compile(r"\$\{jndi|\(\)\s*\{|\$\(|`")  # log4shell / shellshock in the User-Agent
_SECRETS = re.compile(
    r"\.env|\.aws|\.ssh|id_rsa|credentials|secrets?\b|config\.(json|ya?ml|php|js)|\.git|\.svn"
    r"|\.ds_store|backup|dump|\.sql|\.zip|\.tar|\.bak|\.htpasswd|\.npmrc|docker-compose", re.I)
_CMS = re.compile(r"wp-|wordpress|xmlrpc|phpmyadmin|/pma|\.php|admin|login|manager|joomla|drupal", re.I)
_DB = {"mysql", "redis", "mongodb", "mssql", "postgres", "memcache", "memcached", "elasticsearch",
       "cassandra", "cql", "firebird", "couchdb", "ldap", "tns", "clickhouse", "influxdb"}
_REMOTE = {"rdp", "rfb", "vnc", "spice", "x11", "teamviewer", "pcanywhere", "nomachine", "citrix", "winrm"}
_IOT = {"mqtt", "coap", "rtsp", "sip", "adb", "dahua", "dvrip", "hisilicon", "tuya", "hiflying", "sadp",
        "modbus", "dnp3", "enip", "opcua", "bacnet", "knx", "upnp", "ssdp", "wsdiscovery", "realtek",
        "iscsi", "ipp", "pjl", "onvif", "tr069", "s7", "fox", "dicom", "hl7"}


def classify(ev):
    """Pick the attack category (the dashboard's monster) of a normalized event."""
    service, kind, data = ev["service"], ev["kind"], ev["data"]
    action = kind.rpartition(".")[2]
    if data.get("exploit"):
        return "exploit"
    if service in ("ssh", "telnet"):
        if action in ("command", "download"):
            return "shell-intruder"
        if action in ("login", "pubkey"):
            return service + "-bruteforce"
        return "port-probe"
    if service == "ftp":
        return "ftp-bruteforce" if action in ("login", "command") else "port-probe"
    if service == "http":
        if action != "request":
            return "port-probe"
        target = "%s %s" % (data.get("path", ""), data.get("body", ""))
        if _EXPLOIT.search(target) or _UA_EXPLOIT.search(str(data.get("user_agent", ""))):
            return "exploit"
        path = str(data.get("path", ""))
        if _SECRETS.search(path):
            return "secret-hunter"
        if _CMS.search(path):
            return "cms-scan"
        return "web-crawler"
    proto = data.get("proto") or service
    if proto in _DB:
        return "db-raid"
    if proto in _REMOTE:
        return "remote-desktop"
    if proto in _IOT:
        return "iot-hijack"
    return "port-probe"


def summarize(ev):
    kind, data, service = ev["kind"], ev["data"], ev["service"]
    action = kind.rpartition(".")[2]
    if action == "login":
        text = "%s / %s" % (ev["username"] or "", ev["password"] or "")
        return text if service in ("ssh", "telnet", "ftp") else "%s: %s" % (service, text)
    if action == "pubkey":
        return "%s + clé %s" % (ev["username"] or "", data.get("algo", ""))
    if action == "download":
        return "⬇ %s" % data.get("url", "")
    if action == "command":
        return "$ %s" % data.get("command", "")
    if action == "request":
        return "%s %s" % (data.get("method", "?"), data.get("path", ""))
    text = "%s :%s" % (data.get("proto") or service, ev["dst_port"])
    if data.get("commands"):
        text += " · %s" % data["commands"]
    if data.get("scanner"):
        text += " (%s)" % data["scanner"]
    return text


def _text(value, limit):
    return None if value is None else str(value)[:limit]


def _int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def normalize(raw, sensor):
    """Sensors are trusted with a key, but everything they relay comes from attackers."""
    data = raw.get("data") if isinstance(raw.get("data"), dict) else {}
    if len(json.dumps(data)) > 8192:
        data = {"truncated": True}
    try:
        ip = str(ipaddress.ip_address(str(raw.get("src_ip"))))
    except ValueError:
        ip = "0.0.0.0"
    now = time.time()
    try:
        ts = min(float(raw.get("ts")), now + 300)    # a clock ahead must not escape the retention
    except (TypeError, ValueError):
        ts = now
    ev = {
        "user_id": sensor["user_id"],
        "sensor_id": sensor["id"],
        "ts": ts,
        "sensor": sensor["name"],                    # the account's name for it, not what the sender claims
        "service": _text(raw.get("service"), 32) or "tcp",
        "kind": _text(raw.get("kind"), 48) or "unknown",
        "src_ip": ip,
        "src_port": _int(raw.get("src_port")),
        "dst_port": _int(raw.get("dst_port")),
        "country": country_of(ip),
        "username": _text(raw.get("username"), 128),
        "password": _text(raw.get("password"), 128),
        "data": data,
    }
    ev["category"] = classify(ev)
    ev["summary"] = summarize(ev)[:300]
    return ev


_COLUMNS = ("user_id", "sensor_id", "ts", "sensor", "service", "kind", "category", "src_ip", "src_port",
            "dst_port", "country", "username", "password", "summary", "data")


def _row(row):
    ev = dict(row)
    ev.pop("user_id", None)
    ev["data"] = json.loads(ev["data"] or "{}")
    return ev


# --- Rate limits (in memory: one process) ------------------------------------

_buckets = {}
_buckets_lock = threading.Lock()


def _allow(key, rate, burst, cost=1.0):
    """Token bucket: `burst` at once, refilled at `rate` per second."""
    now = time.monotonic()
    with _buckets_lock:
        if len(_buckets) > 50000:
            _buckets.clear()
        tokens, at = _buckets.get(key, (burst, now))
        tokens = min(burst, tokens + (now - at) * rate)
        if tokens < cost:
            _buckets[key] = (tokens, now)
            return False
        _buckets[key] = (tokens - cost, now)
        return True


# --- Accounts and sessions ---------------------------------------------------

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_SCRYPT = dict(n=2 ** 14, r=8, p=1, dklen=32)


def _digest(secret):
    return hashlib.sha256(secret.encode()).hexdigest()


def _hash_password(password, salt=None):
    salt = salt or secrets.token_bytes(16)
    return "scrypt$%s$%s" % (salt.hex(), hashlib.scrypt(password.encode(), salt=salt, **_SCRYPT).hex())


def _check_password(password, stored):
    try:
        _, salt, _ = stored.split("$")
        return hmac.compare_digest(_hash_password(password, bytes.fromhex(salt)), stored)
    except ValueError:
        return False


_DUMMY_PASSWORD = _hash_password(secrets.token_hex(8))     # compared against when the email is unknown


def _same_origin(request: Request):
    """Cookie-authenticated writes: refuse those a page of another site makes the browser send."""
    origin = request.headers.get("origin")
    if origin and urlsplit(origin).netloc != request.headers.get("host"):
        raise HTTPException(403, "cross-site request")


def _current_user(request: Request):
    token = request.cookies.get(COOKIE)
    row = token and _reader().execute(
        "SELECT u.id, u.email, u.password FROM sessions s JOIN users u ON u.id = s.user_id "
        "WHERE s.token = ? AND s.expires > ?", (_digest(token), time.time())).fetchone()
    if not row:
        raise HTTPException(401, "not signed in")
    return row


def _open_session(request, response, user_id):
    token = secrets.token_urlsafe(32)
    with _lock:
        db.execute("INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)",
                   (_digest(token), user_id, time.time() + SESSION_DAYS * 86400))
        db.commit()
    response.set_cookie(COOKIE, token, max_age=SESSION_DAYS * 86400, httponly=True, samesite="lax",
                        secure=request.url.scheme == "https", path="/")


async def _fields(request, *names):
    try:
        body = await request.json()
    except ValueError:
        body = None
    if not isinstance(body, dict) or not all(isinstance(body.get(n), str) for n in names):
        raise HTTPException(400, "expected JSON with: %s" % ", ".join(names))
    return [body[n] for n in names]


def _throttle_auth(request):
    if not _allow(("auth", request.client.host if request.client else ""), 1 / 30, 10):
        raise HTTPException(429, "Trop de tentatives, réessaie dans quelques minutes.")


def _valid_password(password):
    if not 10 <= len(password) <= 200:
        raise HTTPException(400, "Le mot de passe doit faire entre 10 et 200 caractères.")


def _new_key():
    return "hw_" + secrets.token_hex(20)          # letters, digits, underscore: safe inside a URL and a .env


def _create_sensor(user_id, name):
    """The caller holds the lock and commits. Returns the sensor with its key, readable this once."""
    key = _new_key()
    cursor = db.execute(
        "INSERT INTO sensors (user_id, name, key_hash, key_hint, created_at) VALUES (?, ?, ?, ?, ?)",
        (user_id, name, _digest(key), key[-4:], time.time()))
    return {"id": cursor.lastrowid, "name": name, "key": key}


@app.get("/api/config")
def config():
    return {"signup": ALLOW_SIGNUP}


@app.post("/api/auth/signup", dependencies=[Depends(_same_origin)])
async def signup(request: Request, response: Response):
    if not ALLOW_SIGNUP:
        raise HTTPException(403, "Les inscriptions sont fermées.")
    _throttle_auth(request)
    email, password = await _fields(request, "email", "password")
    email = email.strip().lower()
    if len(email) > 254 or not _EMAIL.match(email):
        raise HTTPException(400, "Adresse e-mail invalide.")
    _valid_password(password)
    hashed = await run_in_threadpool(_hash_password, password)
    with _lock:
        try:
            user_id = db.execute("INSERT INTO users (email, password, created_at) VALUES (?, ?, ?)",
                                 (email, hashed, time.time())).lastrowid
        except sqlite3.IntegrityError:
            raise HTTPException(409, "Un compte existe déjà avec cette adresse.")
        sensor = _create_sensor(user_id, "Ma sonde")     # so the account starts with a key to install
        db.commit()
    _open_session(request, response, user_id)
    return {"email": email, "sensor": sensor}


@app.post("/api/auth/login", dependencies=[Depends(_same_origin)])
async def login(request: Request, response: Response):
    _throttle_auth(request)
    email, password = await _fields(request, "email", "password")
    row = _reader().execute("SELECT id, password FROM users WHERE email = ?", (email.strip().lower(),)).fetchone()
    ok = await run_in_threadpool(_check_password, password[:200], row["password"] if row else _DUMMY_PASSWORD)
    if not row or not ok:
        raise HTTPException(401, "Adresse ou mot de passe incorrect.")
    _open_session(request, response, row["id"])
    return {"ok": True}


@app.post("/api/auth/logout", dependencies=[Depends(_same_origin)])
def logout(request: Request, response: Response):
    token = request.cookies.get(COOKIE)
    if token:
        with _lock:
            db.execute("DELETE FROM sessions WHERE token = ?", (_digest(token),))
            db.commit()
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(_current_user)):
    sensors = _reader().execute(
        "SELECT id, name, key_hint, created_at, last_seen, events FROM sensors WHERE user_id = ? ORDER BY id",
        (user["id"],)).fetchall()
    return {"email": user["email"], "sensors": [dict(s) for s in sensors],
            "retention_days": RETENTION_DAYS, "max_sensors": MAX_SENSORS}


@app.post("/api/me/password", dependencies=[Depends(_same_origin)])
async def change_password(request: Request, user=Depends(_current_user)):
    _throttle_auth(request)
    current, new = await _fields(request, "current", "new")
    if not await run_in_threadpool(_check_password, current[:200], user["password"]):
        raise HTTPException(403, "Mot de passe actuel incorrect.")
    _valid_password(new)
    hashed = await run_in_threadpool(_hash_password, new)
    with _lock:                                      # the other browsers are signed out
        db.execute("UPDATE users SET password = ? WHERE id = ?", (hashed, user["id"]))
        db.execute("DELETE FROM sessions WHERE user_id = ? AND token != ?",
                   (user["id"], _digest(request.cookies.get(COOKIE, ""))))
        db.commit()
    return {"ok": True}


@app.delete("/api/me", dependencies=[Depends(_same_origin)])
async def delete_account(request: Request, response: Response, user=Depends(_current_user)):
    _throttle_auth(request)
    (password,) = await _fields(request, "password")
    if not await run_in_threadpool(_check_password, password[:200], user["password"]):
        raise HTTPException(403, "Mot de passe incorrect.")

    def wipe():
        with _lock:
            for table in ("events", "tally", "sensors", "sessions"):
                db.execute("DELETE FROM %s WHERE user_id = ?" % table, (user["id"],))
            db.execute("DELETE FROM users WHERE id = ?", (user["id"],))
            db.commit()
        _sensor_cache.clear()
        _stats_cache.clear()
    await run_in_threadpool(wipe)
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


# --- Sensors -----------------------------------------------------------------

_sensor_cache = {}                # key digest -> sensor; emptied whenever a key stops being valid


def _sensor_name(name):
    name = " ".join(name.split())[:40]
    if not name:
        raise HTTPException(400, "Donne un nom à la sonde.")
    return name


@app.post("/api/sensors", dependencies=[Depends(_same_origin)])
async def create_sensor(request: Request, user=Depends(_current_user)):
    (name,) = await _fields(request, "name")
    name = _sensor_name(name)
    with _lock:
        if db.execute("SELECT COUNT(*) FROM sensors WHERE user_id = ?", (user["id"],)).fetchone()[0] >= MAX_SENSORS:
            raise HTTPException(409, "Nombre maximal de sondes atteint (%d)." % MAX_SENSORS)
        sensor = _create_sensor(user["id"], name)
        db.commit()
    return sensor


@app.post("/api/sensors/{sensor_id}/rotate", dependencies=[Depends(_same_origin)])
def rotate_sensor(sensor_id: int, user=Depends(_current_user)):
    key = _new_key()
    with _lock:
        changed = db.execute("UPDATE sensors SET key_hash = ?, key_hint = ? WHERE id = ? AND user_id = ?",
                             (_digest(key), key[-4:], sensor_id, user["id"])).rowcount
        db.commit()
    if not changed:
        raise HTTPException(404, "Sonde introuvable.")
    _sensor_cache.clear()
    return {"id": sensor_id, "key": key}


@app.delete("/api/sensors/{sensor_id}", dependencies=[Depends(_same_origin)])
def delete_sensor(sensor_id: int, user=Depends(_current_user)):
    """The sensor can no longer send. What it already reported stays until the retention removes it."""
    with _lock:
        changed = db.execute("DELETE FROM sensors WHERE id = ? AND user_id = ?", (sensor_id, user["id"])).rowcount
        db.commit()
    if not changed:
        raise HTTPException(404, "Sonde introuvable.")
    _sensor_cache.clear()
    return {"ok": True}


def _sensor(authorization):
    """The sensor a key belongs to. Bearer, or HTTP Basic for senders that only take a URL (Glutton)."""
    scheme, _, value = (authorization or "").partition(" ")
    key = ""
    if scheme.lower() == "bearer":
        key = value.strip()
    elif scheme.lower() == "basic":
        try:
            key = base64.b64decode(value).decode("utf-8", "replace").partition(":")[2]
        except ValueError:
            pass
    if not key.startswith("hw_") or len(key) > 100:
        raise HTTPException(401, "bad sensor key")
    digest = _digest(key)
    sensor = _sensor_cache.get(digest)
    if sensor is None:
        row = _reader().execute("SELECT id, user_id, name FROM sensors WHERE key_hash = ?", (digest,)).fetchone()
        if row is None:
            raise HTTPException(401, "bad sensor key")
        if len(_sensor_cache) > 10000:
            _sensor_cache.clear()
        sensor = _sensor_cache[digest] = dict(row)
    return sensor


async def _json_body(request, limit):
    if int(request.headers.get("content-length") or 0) > limit:
        raise HTTPException(413, "body too large")
    try:
        return await request.json()
    except ValueError:
        raise HTTPException(400, "invalid JSON")


def _facets(ev):
    """What one event adds to the hourly counters: (key, value) pairs. `ev["data"]` is a dict."""
    data = ev.get("data") or {}
    kind, service = ev.get("kind") or "", ev.get("service")
    login = kind.endswith(".login")
    pairs = [
        ("category", ev.get("category")), ("ips", ev.get("src_ip")), ("countries", ev.get("country")),
        ("services", service), ("ports", ev.get("dst_port")), ("passwords", ev.get("password")),
        ("usernames", ev.get("username") if login else None),
        ("combos", "%s / %s" % (ev["username"], ev["password"])
            if login and ev.get("username") is not None and ev.get("password") is not None else None),
        ("paths", data.get("path") if service == "http" else None),
        ("commands", data.get("command") if kind.endswith(".command") else None),
        ("downloads", data.get("url")), ("scanners", data.get("scanner")), ("clients", data.get("client")),
        ("user_agents", data.get("user_agent") if service == "http" else None),
    ]
    return [(key, str(value)[:300]) for key, value in pairs if value is not None and value != ""]


def _tally(user_id, events):
    """Add events to the account's hourly counters. The caller holds the lock and commits."""
    counts = {}
    for ev in events:
        bucket = int(ev["ts"] // 3600)
        for key, value in _facets(ev):
            counts[(key, bucket, value)] = counts.get((key, bucket, value), 0) + 1
    db.executemany(
        "INSERT INTO tally (user_id, key, bucket, value, n) VALUES (?, ?, ?, ?, ?) "
        "ON CONFLICT (user_id, key, bucket, value) DO UPDATE SET n = n + excluded.n",
        [(user_id, key, bucket, value, n) for (key, bucket, value), n in counts.items()])


def _insert(sensor, raw_events):
    events = [normalize(e, sensor) for e in raw_events if isinstance(e, dict)]
    with _lock:
        for ev in events:
            values = [json.dumps(ev[c]) if c == "data" else ev[c] for c in _COLUMNS]
            cursor = db.execute(
                "INSERT INTO events (%s) VALUES (%s)" % (",".join(_COLUMNS), ",".join("?" * len(_COLUMNS))),
                values)
            ev["id"] = cursor.lastrowid
        _tally(sensor["user_id"], events)
        db.execute("UPDATE sensors SET last_seen = ?, events = events + ? WHERE id = ?",
                   (time.time(), len(events), sensor["id"]))
        db.commit()
    for ev in events:
        del ev["user_id"]
    return events


async def _store(sensor, raw_events):
    raw_events = raw_events[:500]
    if not _allow(("ingest", sensor["id"]), INGEST_RATE, INGEST_BURST, max(1, len(raw_events))):
        raise HTTPException(429, "sensor over its rate limit")
    events = await run_in_threadpool(_insert, sensor, raw_events)    # the disk never holds up the live stream
    for ev in events:
        for subscriber in list(_subscribers.get(sensor["user_id"], ())):
            try:
                subscriber.put_nowait(ev)
            except asyncio.QueueFull:
                pass  # slow dashboard: it will catch up through /api/events
    return {"stored": len(events)}


@app.post("/api/sensor/hello")
def hello(authorization: Optional[str] = Header(None)):
    """Lets the setup check a key before starting the honeypot, and marks the sensor as seen."""
    sensor = _sensor(authorization)
    with _lock:
        db.execute("UPDATE sensors SET last_seen = ? WHERE id = ?", (time.time(), sensor["id"]))
        db.commit()
    return {"ok": True, "sensor": sensor["name"]}


@app.post("/api/ingest")
async def ingest(request: Request, authorization: Optional[str] = Header(None)):
    """Native format: {"events": [...]}. The contract for any custom sensor."""
    sensor = _sensor(authorization)
    body = await _json_body(request, 4_000_000)
    raw_events = body.get("events") if isinstance(body, dict) else None
    if not isinstance(raw_events, list):
        raise HTTPException(400, "expected {events: [...]}")
    return await _store(sensor, raw_events)


@app.post("/api/ingest/glutton")
async def ingest_glutton(request: Request, authorization: Optional[str] = Header(None)):
    """Glutton's HTTP producer posts one of its own events per request."""
    sensor = _sensor(authorization)
    body = await _json_body(request, 2_000_000)
    if not isinstance(body, dict):
        raise HTTPException(400, "expected a Glutton event")
    return await _store(sensor, glutton.convert(body))


# --- Reading: always the signed-in account's rows ----------------------------

@app.get("/api/events")
def events(limit: int = Query(100, ge=1, le=500), before_id: Optional[int] = None,
           category: Optional[str] = None, src_ip: Optional[str] = None,
           hours: float = Query(0, ge=0, le=24 * 365), user=Depends(_current_user)):
    conn = _reader()
    where, args = ["user_id = ?"], [user["id"]]
    if hours:
        # Ids follow time: the window becomes a lower bound on the id, which the newest-first scan can stop at.
        first = conn.execute("SELECT id FROM events WHERE user_id = ? AND ts >= ? ORDER BY ts LIMIT 1",
                             (user["id"], time.time() - hours * 3600)).fetchone()
        if first is None:
            return {"events": []}
        where.append("id >= ?")
        args.append(first[0])
    if before_id is not None:
        where.append("id < ?")
        args.append(before_id)
    if category:
        where.append("category = ?")
        args.append(category)
    if src_ip:
        where.append("src_ip = ?")
        args.append(src_ip)
    sql = "SELECT * FROM events WHERE %s ORDER BY id DESC LIMIT ?" % " AND ".join(where)
    rows = conn.execute(sql, args + [limit]).fetchall()
    return {"events": [_row(r) for r in rows]}


_TOPS = ("passwords", "usernames", "combos", "paths", "commands", "downloads", "services", "ports",
         "scanners", "clients", "user_agents", "countries")
_stats_lock = threading.Lock()
_stats_cache = {}


def _top(conn, column, user_id, since, extra="", limit=10):
    sql = ("SELECT %s AS value, COUNT(*) AS count FROM events WHERE user_id = ? AND ts >= ? AND %s IS NOT NULL "
           "AND %s != '' %s GROUP BY value ORDER BY count DESC LIMIT ?" % (column, column, column, extra))
    return [[r["value"], r["count"]] for r in conn.execute(sql, (user_id, since, limit))]


def _stats_exact(conn, user_id, since):
    """Short windows: counted on the events themselves, to the second."""
    total, unique_ips = conn.execute(
        "SELECT COUNT(*), COUNT(DISTINCT src_ip) FROM events WHERE user_id = ? AND ts >= ?",
        (user_id, since)).fetchone()
    by_category = {r[0]: r[1] for r in conn.execute(
        "SELECT category, COUNT(*) FROM events WHERE user_id = ? AND ts >= ? GROUP BY category", (user_id, since))}
    ips = [[r[0], r[1], r[2]] for r in conn.execute(
        "SELECT src_ip, MAX(country), COUNT(*) AS c FROM events WHERE user_id = ? AND ts >= ? "
        "GROUP BY src_ip ORDER BY c DESC LIMIT 10", (user_id, since))]

    def top(column, extra="", limit=10):
        return _top(conn, column, user_id, since, extra, limit)

    tops = {
        "passwords": top("password"),
        "usernames": top("username", "AND kind LIKE '%.login'"),
        "combos": top("username || ' / ' || password", "AND kind LIKE '%.login'"),
        "paths": top("json_extract(data, '$.path')", "AND service = 'http'"),
        "commands": top("json_extract(data, '$.command')", "AND kind LIKE '%.command'"),
        "downloads": top("json_extract(data, '$.url')"),
        "services": top("service", limit=15),
        "ports": top("dst_port", limit=15),
        "scanners": top("json_extract(data, '$.scanner')"),
        "clients": top("json_extract(data, '$.client')"),
        "user_agents": top("json_extract(data, '$.user_agent')", "AND service = 'http'"),
        "countries": top("country"),
        "ips": ips,
    }
    return total, unique_ips, by_category, tops


def _stats_tally(conn, user_id, since):
    """Long windows: summed from the hourly counters (so the window starts on the hour)."""
    bucket = int(since // 3600)

    def ranked(key, limit):
        return conn.execute(
            "SELECT value, SUM(n) AS c FROM tally WHERE user_id = ? AND key = ? AND bucket >= ? "
            "GROUP BY value ORDER BY c DESC LIMIT ?", (user_id, key, bucket, limit)).fetchall()

    by_category = {r[0]: r[1] for r in ranked("category", 100)}
    unique_ips = conn.execute(
        "SELECT COUNT(DISTINCT value) FROM tally WHERE user_id = ? AND key = 'ips' AND bucket >= ?",
        (user_id, bucket)).fetchone()[0]
    top = {key: [[int(r[0]) if key == "ports" else r[0], r[1]] for r in ranked(key, 15 if key in ("services", "ports") else 10)]
           for key in _TOPS}
    top["ips"] = [[r[0], country_of(r[0]), r[1]] for r in ranked("ips", 10)]
    return sum(by_category.values()), unique_ips, by_category, top


@app.get("/api/stats")
def stats(hours: float = Query(24, ge=0, le=24 * 365), user=Depends(_current_user)):
    user_id = user["id"]
    with _stats_lock:                                    # one computation at a time; the others get its result
        cached = _stats_cache.get((user_id, hours))
        if cached and time.time() - cached[0] < 10:
            return cached[1]
        conn = _reader()
        since = time.time() - hours * 3600 if hours else 0
        total_all = conn.execute("SELECT COALESCE(SUM(n), 0) FROM tally WHERE user_id = ? AND key = 'category'",
                                 (user_id,)).fetchone()[0]
        total, unique_ips, by_category, top = (_stats_exact if 0 < hours <= 2 else _stats_tally)(conn, user_id, since)
        sensors = conn.execute("SELECT COUNT(*), MAX(last_seen) FROM sensors WHERE user_id = ?", (user_id,)).fetchone()
        result = {"hours": hours, "total_all": total_all, "total": total, "unique_ips": unique_ips,
                  "by_category": by_category, "top": top, "geoip": _geo is not None,
                  "sensors": sensors[0], "last_seen": sensors[1]}
        _stats_cache[(user_id, hours)] = (time.time(), result)
        if len(_stats_cache) > 500:
            _stats_cache.pop(next(iter(_stats_cache)))
        return result


@app.get("/api/stream")
async def stream(user=Depends(_current_user)):
    mine = _subscribers.setdefault(user["id"], set())
    if len(mine) >= 20 or sum(len(s) for s in _subscribers.values()) >= 2000:
        raise HTTPException(503, "too many viewers")
    inbox = asyncio.Queue(maxsize=500)
    mine.add(inbox)

    async def generate():
        try:
            yield ": connected\n\n"
            while True:
                try:
                    ev = await asyncio.wait_for(inbox.get(), 15)
                    yield "data: %s\n\n" % json.dumps(ev)
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        finally:
            mine.discard(inbox)
            if not mine and _subscribers.get(user["id"]) is mine:
                del _subscribers[user["id"]]

    return StreamingResponse(generate(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/health")
def health():
    return {"ok": True}


def _purge_loop():
    while True:
        now = time.time()
        with _lock:
            db.execute("DELETE FROM sessions WHERE expires < ?", (now,))
            if RETENTION_DAYS > 0:
                cutoff = now - RETENTION_DAYS * 86400
                db.execute("DELETE FROM events WHERE ts < ?", (cutoff,))
                db.execute("DELETE FROM tally WHERE bucket < ?", (int(cutoff // 3600),))
            db.commit()
        time.sleep(3600)


threading.Thread(target=_purge_loop, daemon=True).start()

if WEB_DIR:
    from fastapi.staticfiles import StaticFiles
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
