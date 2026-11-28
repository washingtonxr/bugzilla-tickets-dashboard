#!/usr/bin/env python3
"""Bugzilla Bug Dashboard - lightweight local server (Python stdlib only).

Run:  python server.py            (opens the dashboard in your browser)
      python server.py --port 9000 --no-browser
"""

import argparse
import json
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA_FILE = ROOT / "data" / "bugs.xml"

# Bugzilla fields we keep a snapshot of, so the board still renders offline.
# Bugzilla's own priority is stored as bugzilla_priority: the "priority" attribute
# on <bug> belongs to the user and must not be overwritten by a refresh.
SNAPSHOT_FIELDS = [
    "summary", "status", "resolution", "product", "component",
    "assigned_to", "creation_time", "last_change_time", "bug_severity", "version",
    "bugzilla_priority",
]
BUGZILLA_FIELDS = ["id"] + [f if f != "bugzilla_priority" else "priority" for f in SNAPSHOT_FIELDS]
USER_FIELDS = ["priority", "deadline", "note", "note_time"]  # edited by the user
SETTING_KEYS = ["bugzilla_url", "assigned_to", "api_key", "username", "password"]

lock = threading.Lock()
state = {"settings": {}, "last_refresh": "", "bugs": {}}


# ---------------------------------------------------------------- database

def parse_state(root):
    """Build an in-memory state from a <bugboard> element."""
    if root.tag != "bugboard":
        raise ValueError("Not a dashboard XML file (root element must be <bugboard>)")
    settings = {k: "" for k in SETTING_KEYS}
    settings_el = root.find("settings")
    if settings_el is not None:
        for k in SETTING_KEYS:
            settings[k] = (settings_el.findtext(k) or "").strip()
    bugs = {}
    for el in root.findall("./bugs/bug"):
        bug_id = (el.get("id") or "").strip()
        if not bug_id.isdigit():
            raise ValueError("Invalid <bug> entry: id must be a number")
        bug = {"id": bug_id, "in_list": el.get("in_list") != "false"}
        for k in USER_FIELDS:
            bug[k] = el.get(k) or ""
        for f in SNAPSHOT_FIELDS:
            bug[f] = el.findtext(f) or ""
        bugs[bug_id] = bug
    return {
        "settings": settings,
        "last_refresh": root.findtext("last_refresh") or "",
        "bugs": bugs,
    }


def to_xml(st):
    root = ET.Element("bugboard")
    settings_el = ET.SubElement(root, "settings")
    for k in SETTING_KEYS:
        ET.SubElement(settings_el, k).text = st["settings"].get(k, "")
    ET.SubElement(root, "last_refresh").text = st["last_refresh"]
    bugs_el = ET.SubElement(root, "bugs")
    for bug_id in sorted(st["bugs"], key=int):
        b = st["bugs"][bug_id]
        el = ET.SubElement(bugs_el, "bug", {k: b.get(k) or "" for k in USER_FIELDS})
        el.set("id", bug_id)
        el.set("in_list", "true" if b.get("in_list", True) else "false")
        for f in SNAPSHOT_FIELDS:
            ET.SubElement(el, f).text = b.get(f) or ""
    ET.indent(root)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def save():
    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)
    DATA_FILE.write_bytes(to_xml(state))


def load():
    if DATA_FILE.exists():
        state.update(parse_state(ET.parse(DATA_FILE).getroot()))
    else:
        state.update({"settings": {k: "" for k in SETTING_KEYS}, "last_refresh": "", "bugs": {}})


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def public_state():
    with lock:
        return {
            "settings": dict(state["settings"]),
            "last_refresh": state["last_refresh"],
            "bugs": [dict(b) for b in state["bugs"].values() if b.get("in_list", True)],
        }


# -------------------------------------------------------------- bugzilla

def default_priority(bugzilla_priority):
    p = (bugzilla_priority or "").upper()
    if p == "P1":
        return "High"
    if p in ("P2", "P3"):
        return "Medium"
    if p.startswith("P"):
        return "Low"
    return "Medium"


def bugzilla_json_error(e):
    """Return Bugzilla's error message if the HTTP error body is a JSON error.
    The body can be read only once, so callers must keep the returned value."""
    try:
        data = json.loads(e.read())
    except (ValueError, OSError):
        return None
    return data.get("message") if data.get("error") else None


def bugzilla_get(settings, suffix, params=None):
    """GET a Bugzilla REST resource. Current Bugzilla serves the REST API under
    /rest/, older or un-rewritten setups under /rest.cgi/."""
    base = settings["bugzilla_url"].rstrip("/")
    params = dict(params or {})
    if settings.get("api_key"):
        params["api_key"] = settings["api_key"]
    if settings.get("username"):
        params["login"] = settings["username"]
        params["password"] = settings.get("password") or ""
    query = urllib.parse.urlencode(params)
    headers = {"Accept": "application/json", "User-Agent": "BugzillaBugDashboard/1.0"}
    for prefix in ("/rest", "/rest.cgi"):
        req = urllib.request.Request(f"{base}{prefix}{suffix}?{query}", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.load(resp)
        except urllib.error.HTTPError as e:
            # A plain 404 means the REST API lives under the other prefix.
            # A 404 with a JSON error is Bugzilla's own answer (e.g. unknown bug).
            message = bugzilla_json_error(e)
            if e.code == 404 and not message:
                continue
            raise RuntimeError(
                f"Bugzilla: {message}" if message
                else f"Bugzilla returned HTTP {e.code} for {base}") from None
        except urllib.error.URLError as e:
            raise RuntimeError(f"Cannot reach Bugzilla at {base}: {e.reason}") from None
        except json.JSONDecodeError:
            raise RuntimeError(f"{base} did not return Bugzilla REST data (check the URL)") from None
        if data.get("error"):
            raise RuntimeError(f"Bugzilla: {data.get('message') or 'unknown error'}")
        return data
    raise RuntimeError(
        f"No Bugzilla REST API found at {base} (tried /rest and /rest.cgi). "
        "Check that the URL points to the Bugzilla root."
        if suffix == "/bug" else
        f"Bugzilla returned no data for {suffix} at {base} (tried /rest and /rest.cgi).")


def fetch_bugs(settings):
    data = bugzilla_get(settings, "/bug", {
        "assigned_to": settings["assigned_to"],
        "include_fields": ",".join(BUGZILLA_FIELDS),
        "limit": 1000,
    })
    return data.get("bugs", [])


def fetch_history(settings, bug_id):
    """Return the change history entries of one bug."""
    data = bugzilla_get(settings, f"/bug/{int(bug_id)}/history")
    bugs = data.get("bugs") or []
    return bugs[0].get("history", []) if bugs else []


def refresh():
    with lock:
        settings = dict(state["settings"])
    if not settings.get("bugzilla_url") or not settings.get("assigned_to"):
        raise ValueError("Set the Bugzilla URL and assignee email first.")
    remote = fetch_bugs(settings)  # outside the lock: may take a while
    now = now_iso()
    with lock:
        listed = set()
        for rb in remote:
            bug_id = str(rb.get("id"))
            b = state["bugs"].setdefault(bug_id, {
                "id": bug_id, "priority": default_priority(rb.get("priority")),
                "deadline": "", "note": "", "note_time": "", "in_list": True,
            })
            for f in SNAPSHOT_FIELDS:
                v = rb.get("priority") if f == "bugzilla_priority" else rb.get(f)
                b[f] = "" if v is None else str(v)
            b["in_list"] = True
            listed.add(bug_id)
        # Bugs no longer returned by Bugzilla are hidden but kept, so notes are not lost.
        for b in state["bugs"].values():
            if b["id"] not in listed:
                b["in_list"] = False
        state["last_refresh"] = now
        save()


# ---------------------------------------------------------------- server

STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}


class Handler(BaseHTTPRequestHandler):
    server_version = "BugDashboard/1.0"

    def log_message(self, fmt, *args):
        print(f"{self.address_string()} - {fmt % args}")

    def _send(self, status, body, ctype="application/json; charset=utf-8", extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status, obj):
        self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def _body(self):
        return self.rfile.read(int(self.headers.get("Content-Length") or 0))

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in STATIC:
            name, ctype = STATIC[path]
            try:
                body = (ROOT / name).read_bytes()
            except OSError:
                return self._json(404, {"error": f"{name} not found"})
            return self._send(200, body, ctype)
        if path == "/api/state":
            return self._json(200, public_state())
        if path.startswith("/api/history/"):
            bug_id = path[len("/api/history/"):]
            if not bug_id.isdigit():
                return self._json(400, {"error": "Invalid bug id"})
            with lock:
                settings = dict(state["settings"])
            if not settings.get("bugzilla_url"):
                return self._json(400, {"error": "Set the Bugzilla URL first."})
            try:
                return self._json(200, {"history": fetch_history(settings, bug_id)})
            except Exception as e:
                return self._json(502, {"error": str(e)})
        if path == "/api/export":
            with lock:
                body = to_xml(state)
            return self._send(200, body, "application/xml; charset=utf-8",
                              {"Content-Disposition": 'attachment; filename="bugs.xml"'})
        self._json(404, {"error": "Not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/refresh":
            try:
                refresh()
            except Exception as e:  # network / config / parse problems -> show to user
                return self._json(502, {"error": str(e)})
            return self._json(200, public_state())

        if path == "/api/import":
            try:
                new_state = parse_state(ET.fromstring(self._body()))
            except ET.ParseError as e:
                return self._json(400, {"error": f"Invalid XML: {e}"})
            except ValueError as e:
                return self._json(400, {"error": str(e)})
            with lock:
                state.update(new_state)
                save()
            return self._json(200, public_state())

        self._json(404, {"error": "Not found"})

    def do_PUT(self):
        path = urllib.parse.urlparse(self.path).path
        try:
            data = json.loads(self._body() or b"{}")
        except json.JSONDecodeError:
            return self._json(400, {"error": "Invalid JSON body"})

        if path == "/api/bug":
            with lock:
                bug = state["bugs"].get(str(data.get("id")))
                if bug is None:
                    return self._json(404, {"error": "Bug not found"})
                if "priority" in data:
                    bug["priority"] = str(data["priority"])
                if "deadline" in data:
                    bug["deadline"] = str(data["deadline"])
                if "note" in data:
                    bug["note"] = str(data["note"])
                    bug["note_time"] = now_iso()
                save()
                return self._json(200, dict(bug))

        if path == "/api/settings":
            with lock:
                for k in SETTING_KEYS:
                    if k in data:
                        state["settings"][k] = str(data[k]).strip()
                save()
                return self._json(200, dict(state["settings"]))

        self._json(404, {"error": "Not found"})


def main():
    ap = argparse.ArgumentParser(description="Bugzilla Bug Dashboard")
    ap.add_argument("--port", type=int, default=8765, help="first port to try (default 8765)")
    ap.add_argument("--no-browser", action="store_true", help="do not open a browser window")
    args = ap.parse_args()

    load()
    server, port = None, args.port
    for _ in range(20):
        try:
            server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            port += 1
    if server is None:
        sys.exit(f"No free port found starting at {args.port}")

    url = f"http://127.0.0.1:{port}"
    print(f"Bugzilla Bug Dashboard: {url}\nDatabase: {DATA_FILE}\nPress Ctrl+C to stop.")
    if not args.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
