"""Translate Glutton producer events into Honey Watch events.

Glutton (https://github.com/mushorg/glutton) sends one JSON document per session,
whose `decoded` field is a list of frames (what the attacker sent, what the honeypot
answered). A session can hold several login attempts and commands, so one Glutton
event becomes several Honey Watch events: one per credential pair, shell command or
HTTP request, or a single "session" event when nothing finer can be extracted.

Field reference: Glutton's docs/logging.md and docs/protocols/*.md.
"""
import base64
import calendar
import time

MAX_SUB_EVENTS = 40
_TELNET_NOT_SHELL = {"username", "password", "binary", "tls_client_hello", ""}
_EXPLOIT_FLAGS = ("shellcode", "log4shell", "php2shell", "plex2shell", "citrix", "xor_key")


def _timestamp(value):
    try:
        base, _, frac = str(value).rstrip("Z").partition(".")
        return calendar.timegm(time.strptime(base[:19], "%Y-%m-%dT%H:%M:%S")) + float("0." + (frac[:6] or "0"))
    except ValueError:
        return time.time()


def _b64_text(value, limit=2048):
    try:
        return base64.b64decode(value or "")[:limit].decode("utf-8", "replace")
    except (ValueError, TypeError):
        return ""


def _b64_hex(value, limit=64):
    try:
        return base64.b64decode(value or "")[:limit].hex()
    except (ValueError, TypeError):
        return ""


def _http_details(frame):
    """Method/path come decoded; user-agent and body are dug out of the raw request."""
    raw = _b64_text(frame.get("payload"), 4096)
    head, _, body = raw.partition("\r\n\r\n")
    agent = ""
    for line in head.split("\r\n")[1:]:
        name, _, value = line.partition(":")
        if name.strip().lower() == "user-agent":
            agent = value.strip()[:256]
    path = str(frame.get("path", ""))
    if frame.get("query"):
        path += "?" + str(frame["query"])
    return {"method": str(frame.get("command", "?"))[:16], "path": path[:1024],
            "user_agent": agent, "body": body[:2048]}


def convert(src, sensor="glutton"):
    """Return the list of Honey Watch events (plain dicts for normalize()) for one Glutton event."""
    handlers = src.get("handlers") if isinstance(src.get("handlers"), list) else []
    service = str(handlers[-1] if handlers else src.get("handler") or src.get("transport") or "tcp")
    if service == "tls" and len(handlers) > 1:
        service = str(handlers[-2])
    decoded = src.get("decoded")
    frames = [f for f in (decoded if isinstance(decoded, list) else [decoded]) if isinstance(f, dict)]
    reads = [f for f in frames if f.get("direction") == "read"]

    common = {"transport": src.get("transport"), "scanner": src.get("scanner"),
              "ptr": src.get("srcPtr"), "end": src.get("endReason"),
              "stack": "/".join(str(h) for h in handlers) if len(handlers) > 2 else None}
    tls = src.get("tls") if isinstance(src.get("tls"), dict) else {}
    if tls:
        common.update(tls=True, sni=tls.get("serverName"), ja4=tls.get("ja4"))
    for frame in reads:  # client fingerprints, when the protocol has them
        if frame.get("version") and "client" not in common:
            common["client"] = str(frame["version"])[:128]
        if frame.get("hassh"):
            common["hassh"] = frame["hassh"]
    if any(flag in frame for frame in reads for flag in _EXPLOIT_FLAGS):
        common["exploit"] = True

    base = {
        "ts": _timestamp(src.get("timestamp")),
        "sensor": sensor,
        "service": service[:32],
        "src_ip": src.get("srcHost"),
        "src_port": src.get("srcPort"),
        "dst_port": src.get("dstPort"),
    }

    def event(kind, username=None, password=None, **data):
        merged = dict(common)
        merged.update(data)
        out = dict(base, kind="%s.%s" % (service[:32], kind), username=username, password=password)
        out["data"] = {k: v for k, v in merged.items() if v not in (None, "", False)}
        return out

    events = []
    pending_user = None
    for frame in reads:
        if len(events) >= MAX_SUB_EVENTS:
            break
        command = str(frame.get("command") or "")
        user = frame.get("username") or frame.get("user")
        password = frame.get("password")

        if service == "telnet":
            line = str(frame.get("message") or "").strip("\r\n\x00 ")
            if command == "username":
                pending_user = line
            elif command == "password":
                events.append(event("login", pending_user, line))
            elif command not in _TELNET_NOT_SHELL and line:
                events.append(event("command", pending_user, command=line[:2048], url=frame.get("path")))
            continue

        if service == "http" and "path" in frame:
            events.append(event("request", user, password, **_http_details(frame)))
        elif frame.get("pubkey_fingerprint"):
            events.append(event("pubkey", user, fingerprint=frame["pubkey_fingerprint"],
                                algo=frame.get("pubkey_type")))
        elif user or password:
            pending_user = user or pending_user
            events.append(event("login", user, password))
        elif service == "ssh" and command in ("cmd", "exec"):
            events.append(event("command", pending_user, command=_b64_text(frame.get("payload")).strip()))
        elif service == "ssh" and command == "write-file":
            events.append(event("command", pending_user,
                                command="> %s" % frame.get("path", "?"), sha256=frame.get("payload_hash")))

    if not events:
        # Nothing structured to split on: keep one event describing the whole session.
        steps = [str(f["command"]) for f in reads if f.get("command")]
        payload = src.get("payload") or (reads[0].get("payload") if reads else "")
        events.append(event("session",
                            commands=" ".join(dict.fromkeys(steps))[:300],
                            payload=_b64_text(payload, 512), hex=_b64_hex(payload),
                            frames=len(frames) or None))
    return events
