"""Simulated cards, so the UI can be built and tested without the hardware.

Each simulation reproduces a kernel driver's control names, types, ranges, enum
items and dB scales:

- Scarlett 1st gen (sound/usb/mixer_scarlett.c), built from the driver's own
  device tables. `python3 sim.py dumps/scarlett-18i8-gen1.txt` checks the 18i8
  simulation against a real `amixer contents` dump.
- Scarlett 18i20 3rd gen (sound/usb/mixer_scarlett2.c).
"""
from alsa import validate

NAME_MAX = 43  # SNDRV_CTL_ELEM_ID_NAME_MAXLEN (44) minus NUL: longer names are cut


class SimCard:
    simulated = True

    def __init__(self, key, name, broadcast):
        self.key, self.name, self.broadcast = key, name, broadcast
        self.controls = {}
        self._next = 1

    def add(self, name, type_, values, iface="MIXER", index=0, **kw):
        c = {"numid": self._next, "iface": iface, "name": name[:NAME_MAX], "index": index, "type": type_,
             "access": kw.pop("access", "rw------"), "count": len(values), "values": values, **kw}
        self.controls[self._next] = c
        self._next += 1
        return c

    def boolean(self, name, on=False, **kw):
        return self.add(name, "BOOLEAN", [on], **kw)

    def enum(self, name, items, val=0, **kw):
        return self.add(name, "ENUMERATED", [val], items=list(items), **kw)

    def set_many(self, sets):
        changed = []
        for s in sets:
            c = self.controls.get(int(s["numid"]))
            vals = validate(c, s.get("values"))
            if vals is None:
                continue
            c["values"] = vals
            changed.append({"numid": c["numid"], "values": vals})
        if changed:
            self.broadcast(self.key, changed)
        return len(changed)


# --------------------------------------------------------------- 1st gen
GEN1_DB = {"kind": "scale", "min": -128.0, "step": 1.0, "mute": False}   # 0..134, 0 dB = 128
GEN1 = {  # transcribed from s18i8_info / s18i20_info in mixer_scarlett.c
    "18i8": {
        "outputs": ["Monitor", "Headphone 1", "Headphone 2", "SPDIF"],
        "offsets": [0, 8, 16, 18, 26], "master_len": 35, "matrix_len": 27,
        "switches": [(1, "Impedance"), (1, "Pad"), (2, "Impedance"), (2, "Pad"), (3, "Pad"), (4, "Pad")],
        "mux_init": [8, 9, 10, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 23, 16, 17, 0, 1],
    },
    "18i20": {
        "outputs": ["Monitor", "Line 3/4", "Line 5/6", "Line 7/8", "Line 9/10", "SPDIF",
                    "ADAT 1/2", "ADAT 3/4", "ADAT 5/6", "ADAT 7/8"],
        "offsets": [0, 20, 28, 30, 38], "master_len": 47, "matrix_len": 39,
        "switches": [],
        "mux_init": [20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34, 35, 28, 29, 0, 1],
    },
}
MATRIX_IN, MIXES, CAPTURE = 18, 8, 18


def gen1_item(i, off):
    """scarlett_generate_name()"""
    if i > off[4]:
        return f"Mix {chr(65 + i - off[4] - 1)}"
    if i > off[3]:
        return f"ADAT {i - off[3]}"
    if i > off[2]:
        return f"SPDIF {i - off[2]}"
    if i > off[1]:
        return f"Analog {i - off[1]}"
    if i > off[0]:
        return f"PCM {i - off[0]}"
    return "Off"


class ScarlettGen1(SimCard):
    def __init__(self, model, broadcast):
        super().__init__(f"sim-{model}-gen1", f"Scarlett {model} 1st Gen (simulated)", broadcast)
        d = GEN1[model]
        master_items = [gen1_item(i, d["offsets"]) for i in range(d["master_len"])]
        matrix_items = master_items[:d["matrix_len"]]
        it = master_items.index

        # driver-independent controls the USB audio class parser adds
        for n, on in (("ADAT Validity", False), ("Internal Validity", True), ("S/PDIF Validity", False)):
            self.boolean(n, on, iface="CARD", access="r-------")
        self.boolean("Extension Unit Switch")
        self.boolean("Extension Unit Switch", index=1)
        self.enum(f"Scarlett {model} USB-Sync Clock Source", ["Internal", "S/PDIF", "ADAT"])

        # scarlett_controls_create_generic
        self.boolean("Master Playback Switch", True)
        self.add("Master Playback Volume", "INTEGER", [128], min=0, max=134, step=0, db=GEN1_DB, access="rw---R--")
        # a plausible studio state: pairs fed by mixes A/B, C/D, ...; the rest by the computer
        feeds = ["Mix A", "Mix B", "Mix C", "Mix D", "Mix E", "Mix F", "Mix G", "Mix H"]
        for i, out in enumerate(d["outputs"]):
            l, r = (feeds[2 * i], feeds[2 * i + 1]) if 2 * i + 1 < len(feeds) else (f"PCM {2 * i + 1}", f"PCM {2 * i + 2}")
            self.add(f"Master {i + 1} ({out}) Playback Switch", "BOOLEAN", [True, True])
            self.add(f"Master {i + 1} ({out}) Playback Volume", "INTEGER", [128 - 10 * (i > 0)] * 2,
                     min=0, max=134, step=0, db=GEN1_DB, access="rw---R--")
            self.enum(f"Master {i + 1}L ({out}) Source Playback Enum", master_items, it(l) if l in master_items else 0)
            self.enum(f"Master {i + 1}R ({out}) Source Playback Enum", master_items, it(r) if r in master_items else 0)
        for num, kind in d["switches"]:
            items = ["Line", "Hi-Z"] if kind == "Impedance" else ["0dB", "-10dB"]
            self.enum(f"Input {num} {kind} Switch", items, 0)
        self.enum("Sample Clock Source", ["Internal", "SPDIF", "ADAT"], 0)
        self.enum("Sample Clock Sync Status", ["No Lock", "Locked"], 1, access="r--v----")

        # snd_scarlett_controls_create: matrix + capture routing
        for i in range(MATRIX_IN):
            src = d["mux_init"][i] + 1  # .start = -1
            self.enum(f"Matrix {i + 1:02d} Input Playback Route", matrix_items, src)
            name = matrix_items[src]
            for o in range(MIXES):
                self.add(f"Matrix {i + 1:02d} Mix {chr(65 + o)} Playback Volume", "INTEGER",
                         [self._gain(name, o)], min=0, max=134, step=0, db=GEN1_DB, access="rw---R--")
        capture = ([f"Analog {n}" for n in range(1, 9)] + ["SPDIF 1", "SPDIF 2"] + [f"ADAT {n}" for n in range(1, 9)])
        for i in range(CAPTURE):
            self.enum(f"Input Source {i + 1:02d} Capture Route", master_items, it(capture[i]))

    @staticmethod
    def _gain(src, mix):
        if src == "PCM 1":
            return 128 if mix % 2 == 0 else 0
        if src == "PCM 2":
            return 128 if mix % 2 == 1 else 0
        if src.startswith("Analog") and mix < 4:
            n = int(src.split()[1])
            return 118 - 2 * n if (n % 2) == (1 - mix % 2) or n > 6 else 104
        return 0  # -128 dB, i.e. off


# --------------------------------------------------------------- 3rd gen (scarlett2)
MIX_DB = {"kind": "scale", "min": -80.0, "step": 0.5, "mute": True}     # 0..172, 0 dB = 160
VOL_DB = {"kind": "minmax", "min": -127.0, "max": 0.0, "mute": True}    # 0..127
LINE_OUT_DESCR = ["Monitor 1 L", "Monitor 1 R", "Monitor 2 L", "Monitor 2 R", None, None,
                  "Headphones 1 L", "Headphones 1 R", "Headphones 2 L", "Headphones 2 R"]
SOURCES = (["Off"] + [f"Analogue {i}" for i in range(1, 10)] + [f"S/PDIF {i}" for i in (1, 2)]
           + [f"ADAT {i}" for i in range(1, 9)] + [f"Mix {chr(65 + i)}" for i in range(12)]
           + [f"PCM {i}" for i in range(1, 21)])


class Scarlett18i20Gen3(SimCard):
    def __init__(self, broadcast):
        super().__init__("sim-18i20-gen3", "Scarlett 18i20 3rd Gen (simulated)", broadcast)
        src = SOURCES.index
        self.add("Master HW Playback Volume", "INTEGER", [127], min=0, max=127, step=0, db=VOL_DB, access="r--v----")
        self.boolean("Dim Playback Switch")
        self.boolean("Mute Playback Switch")
        self.enum("Speaker Switching Playback Enum", ["Off", "Main", "Alt"], 1)
        self.enum("Talkback Playback Enum", ["Disabled", "Off", "On"], 1)
        self.enum("Sync Status", ["Unlocked", "Locked"], 1, access="r--v----")
        self.boolean("Phantom Power Persistence Capture Switch")
        self.boolean("MSD Mode Switch")
        self.boolean("Standalone Switch", True)
        for i, d in enumerate(LINE_OUT_DESCR, 1):
            nm = f"Line {i:02d} ({d}) Playback Volume" if d else f"Line {i:02d} Playback Volume"
            self.add(nm, "INTEGER", [117 if i <= 4 else 107], min=0, max=127, step=0, db=VOL_DB)
            self.boolean(f"Line {i:02d} Mute Playback Switch")
            self.enum(f"Line Out {i:02d} Volume Control Playback Enum", ["SW", "HW"], 1 if i <= 2 else 0)
        for i in range(1, 9):
            if i <= 2:
                self.enum(f"Line In {i} Level Capture Enum", ["Line", "Inst"], 1 if i == 2 else 0)
            self.boolean(f"Line In {i} Pad Capture Switch")
            self.boolean(f"Line In {i} Air Capture Switch", i == 1)
        self.boolean("Line In 1-4 Phantom Power Capture Switch", True)
        self.boolean("Line In 5-8 Phantom Power Capture Switch")
        for m in range(12):
            self.boolean(f"Mix {chr(65 + m)} Talkback Playback Switch")
        outs = ["Mix A", "Mix B", "Mix C", "Mix D", "PCM 5", "PCM 6", "Mix E", "Mix F", "Mix G", "Mix H"]
        for i, s in enumerate(outs, 1):
            self.enum(f"Analogue Output {i:02d} Playback Enum", SOURCES, src(s))
        for i in (1, 2):
            self.enum(f"S/PDIF Output {i} Playback Enum", SOURCES, src(f"PCM {10 + i}"))
        for i in range(1, 9):
            self.enum(f"ADAT Output {i} Playback Enum", SOURCES, src(f"PCM {12 + i}"))
        mix_in = ([f"Analogue {i}" for i in range(1, 9)] + ["S/PDIF 1", "S/PDIF 2"]
                  + [f"ADAT {i}" for i in range(1, 9)] + [f"PCM {i}" for i in range(1, 8)])
        for i, s in enumerate(mix_in, 1):
            self.enum(f"Mixer Input {i:02d} Capture Enum", SOURCES, src(s))
        pcm_in = ([f"Analogue {i}" for i in range(1, 9)] + ["S/PDIF 1", "S/PDIF 2"]
                  + [f"ADAT {i}" for i in range(1, 9)] + ["Mix K", "Mix L"])
        for i, s in enumerate(pcm_in, 1):
            self.enum(f"PCM {i:02d} Capture Enum", SOURCES, src(s))

        def gain(mix, inp):
            s = mix_in[inp]
            if s == "PCM 1" and mix in (0, 4, 6):
                return 160
            if s == "PCM 2" and mix in (1, 5, 7):
                return 160
            if s.startswith("Analogue") and mix < 8:
                n = int(s.split()[1])
                base = 148 - (n - 1) * 3
                return base if (n % 2 == 1) == (mix % 2 == 0) or n > 6 else base - 12
            return 0
        for m in range(12):
            for j in range(25):
                self.add(f"Mix {chr(65 + m)} Input {j + 1:02d} Playback Volume", "INTEGER",
                         [gain(m, j)], min=0, max=172, step=0, db=MIX_DB)
        self.add("Level Meter", "INTEGER", [0] * 65, min=0, max=4095, step=0, access="r--v----")


SIMS = {
    "18i20-gen1": lambda b: ScarlettGen1("18i20", b),
    "18i8-gen1": lambda b: ScarlettGen1("18i8", b),
    "18i20-gen3": Scarlett18i20Gen3,
}


if __name__ == "__main__":
    # compare a simulation's controls with a real `amixer contents` dump
    import sys
    from alsa import parse_contents
    dump = sys.argv[1] if len(sys.argv) > 1 else "dumps/scarlett-18i8-gen1.txt"
    model = sys.argv[2] if len(sys.argv) > 2 else "18i8"
    shape = lambda c: (c["iface"], c["type"], c["access"], c["count"], c.get("min"), c.get("max"),
                       tuple(c.get("items", [])), str(c.get("db")))
    real = {(c["name"], c["index"]): c for c in parse_contents(open(dump).read()) if c["iface"] in ("MIXER", "CARD")}
    sim = {(c["name"], c["index"]): c for c in ScarlettGen1(model, lambda *a: None).controls.values()}
    missing, extra = real.keys() - sim.keys(), sim.keys() - real.keys()
    differ = [k for k in real.keys() & sim.keys() if shape(real[k]) != shape(sim[k])]
    print(f"real {len(real)}  sim {len(sim)}  missing {len(missing)}  extra {len(extra)}  differ {len(differ)}")
    for k in sorted(missing):
        print("  missing", k)
    for k in sorted(extra):
        print("  extra  ", k)
    for k in sorted(differ):
        print("  differ ", k, "\n     real", shape(real[k]), "\n     sim ", shape(sim[k]))
    sys.exit(1 if missing or extra or differ else 0)
