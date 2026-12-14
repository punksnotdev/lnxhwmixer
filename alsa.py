"""ALSA control access through amixer / alsactl (no compiled deps).

A card exposes:  controls (dict numid -> control dict), set_many(), and pushes
value changes to a broadcast callback as [{numid, values}, ...].
"""
import os
import re
import shutil
import subprocess
import threading
import time

HEAD_RE = re.compile(r"^numid=(\d+),iface=(\w+),name='(.*)'(.*)$")
SCALAR_TYPES = {"INTEGER", "INTEGER64", "BOOLEAN", "ENUMERATED"}


def _kv(s):
    out = {}
    for part in s.split(","):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def _db(s):
    return float(s.replace("dB", ""))


def parse_contents(text):
    """Parse `amixer contents` / `amixer cget` output into control dicts."""
    controls = []
    cur = None
    cur_range = None
    for raw in text.splitlines():
        m = HEAD_RE.match(raw)
        if m:
            cur = {"numid": int(m[1]), "iface": m[2], "name": m[3], "index": 0}
            rest = m[4]
            mi = re.search(r",index=(\d+)", rest)
            if mi:
                cur["index"] = int(mi[1])
            md = re.search(r",device=(\d+)", rest)
            if md:
                cur["device"] = int(md[1])
            controls.append(cur)
            cur_range = None
            continue
        if cur is None:
            continue
        line = raw.strip()
        if line.startswith("; type="):
            kv = _kv(line[2:])
            cur["type"] = kv.get("type")
            cur["access"] = kv.get("access", "")
            cur["count"] = int(kv.get("values", "1"))
            for k in ("min", "max", "step"):
                if k in kv:
                    cur[k] = int(kv[k])
            if "items" in kv:
                cur["items"] = []
        elif line.startswith("; Item #"):
            mm = re.match(r"; Item #(\d+) '(.*)'$", line)
            if mm and "items" in cur:
                cur["items"].append(mm[2])
        elif line.startswith(": values="):
            vals = line[len(": values="):]
            t = cur.get("type")
            if t not in SCALAR_TYPES:
                continue
            parts = vals.split(",")
            if t == "BOOLEAN":
                cur["values"] = [p == "on" for p in parts]
            else:
                try:
                    cur["values"] = [int(p) for p in parts]
                except ValueError:
                    pass
        elif line.startswith("| dBscale-"):
            kv = _kv(line[len("| dBscale-"):])
            sc = {"kind": "scale", "min": _db(kv["min"]), "step": _db(kv["step"]),
                  "mute": kv.get("mute") == "1"}
            if cur_range is not None:
                cur_range["scale"] = sc
            else:
                cur["db"] = sc
        elif line.startswith("| dBminmax") or line.lower().startswith("| dblinear-"):
            kind = "linear" if "inear" in line else "minmax"
            body = line.split("-", 1)[1]
            kv = _kv(body)
            try:
                cur["db"] = {"kind": kind, "min": _db(kv["min"]), "max": _db(kv["max"]),
                             "mute": "mute" in line.split("-", 1)[0] or kv.get("mute") == "1"}
            except (KeyError, ValueError):
                pass
        elif line.startswith("| dBrange-"):
            cur["db"] = {"kind": "range", "ranges": []}
        elif line.startswith("rangemin=") and cur.get("db", {}).get("kind") == "range":
            kv = _kv(line.replace(",,", ","))
            cur_range = {"rmin": int(kv["rangemin"]), "rmax": int(kv["rangemax"])}
            cur["db"]["ranges"].append(cur_range)
    return controls


def list_cards():
    """[(index, id, longname)] from /proc/asound/cards."""
    cards = []
    try:
        lines = open("/proc/asound/cards").read().splitlines()
    except OSError:
        return cards
    for i, line in enumerate(lines):
        m = re.match(r"^\s*(\d+)\s+\[(\S+)\s*\]:\s*(.*)$", line)
        if m:
            long = lines[i + 1].strip() if i + 1 < len(lines) else m[3]
            name = m[3].split(" - ", 1)[-1].strip()
            cards.append({"index": int(m[1]), "id": m[2], "name": name, "longname": long})
    return cards


class AlsaCard:
    """A real ALSA card. Writes go through a persistent `amixer -s`; changes
    (ours and anyone else's: alsamixer, hardware knobs) come back through
    `alsactl monitor` and are re-read and broadcast."""

    def __init__(self, index, card_id, name, broadcast):
        self.key = card_id          # ALSA card id ("USB", "sofhdadsp"): stable across replugs
        self.index = index
        self.name = name
        self.broadcast = broadcast
        self.controls = {}
        self._lock = threading.Lock()
        self._dirty = set()
        self._wake = threading.Event()
        self._writer = None
        self._mon = None
        self.stopped = False
        self.reload()
        threading.Thread(target=self._monitor, daemon=True).start()
        threading.Thread(target=self._refresher, daemon=True).start()

    # -- reading ------------------------------------------------------------
    def _amixer(self, *args):
        r = subprocess.run(["amixer", "-c", str(self.index), *args],
                           capture_output=True, text=True, timeout=5)
        return r.stdout

    def reload(self):
        ctls = parse_contents(self._amixer("contents"))
        self.controls = {c["numid"]: c for c in ctls}

    def _read(self, numids):
        if len(numids) > 8:
            return parse_contents(self._amixer("contents"))
        out = []
        for n in numids:
            out += parse_contents(self._amixer("cget", f"numid={n}"))
        return out

    def _monitor(self):
        cmd = ["alsactl", "monitor", f"hw:{self.index}"]
        if shutil.which("stdbuf"):
            cmd = ["stdbuf", "-oL", *cmd]
        while not self.stopped:
            try:
                p = self._mon = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
                for line in p.stdout:
                    m = re.search(r"#(\d+)", line)
                    if m:
                        with self._lock:
                            self._dirty.add(int(m[1]))
                        self._wake.set()
            except OSError:
                pass
            time.sleep(1)  # monitor died (card unplugged?) - retry

    def stop(self):
        """Card was unplugged: end the helper processes and threads."""
        self.stopped = True
        for p in (self._mon, self._writer):
            if p and p.poll() is None:
                p.kill()
        self._wake.set()

    def _refresher(self):
        while not self.stopped:
            self._wake.wait()
            if self.stopped:
                return
            time.sleep(0.02)  # coalesce bursts (a fader drag fires many events)
            with self._lock:
                ids = sorted(self._dirty)
                self._dirty.clear()
                self._wake.clear()
            try:
                fresh = self._read(ids)
            except Exception:
                continue
            changed = []
            for c in fresh:
                old = self.controls.get(c["numid"])
                if old is None or old.get("values") != c.get("values"):
                    self.controls[c["numid"]] = c
                    if "values" in c:
                        changed.append({"numid": c["numid"], "values": c["values"]})
            if changed:
                self.broadcast(self.key, changed)

    # -- writing ------------------------------------------------------------
    def _write_line(self, line):
        for _ in range(2):
            if self._writer is None or self._writer.poll() is not None:
                self._writer = subprocess.Popen(
                    ["amixer", "-c", str(self.index), "-s", "-q"],
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, text=True, bufsize=1)
            try:
                self._writer.stdin.write(line + "\n")
                self._writer.stdin.flush()
                return
            except (BrokenPipeError, OSError):
                self._writer = None

    def set_many(self, sets):
        lines = []
        for s in sets:
            vals = validate(self.controls.get(int(s["numid"])), s.get("values"))
            if vals is not None:
                lines.append(f"cset numid={int(s['numid'])} " + ",".join(_fmt(v) for v in vals))
        with self._lock:
            for line in lines:
                self._write_line(line)
        return len(lines)


def _fmt(v):
    if isinstance(v, bool):
        return "on" if v else "off"
    return str(int(v))


def validate(ctl, values):
    """Coerce/clamp client values against the control's description; None if unusable."""
    if not ctl or not isinstance(values, list) or not values:
        return None
    if "w" not in ctl.get("access", "")[:3]:
        return None
    t = ctl.get("type")
    n = ctl.get("count", 1)
    values = (values + [values[-1]] * n)[:n]
    out = []
    for v in values:
        if t == "BOOLEAN":
            out.append(bool(v))
        elif t in ("INTEGER", "INTEGER64"):
            out.append(max(ctl.get("min", 0), min(ctl.get("max", 0), int(v))))
        elif t == "ENUMERATED":
            iv = int(v)
            if not 0 <= iv < len(ctl.get("items", [])):
                return None
            out.append(iv)
        else:
            return None
    return out
