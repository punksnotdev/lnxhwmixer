# MIXER: ALSA mixer in the browser (proof of concept)

A web UI for any ALSA card, with dedicated matrix and routing views for big
interfaces like the Scarlett 18i20. Python standard library only, no build
step, no npm.

```sh
python3 server.py                  # http://127.0.0.1:8018
python3 server.py --host 0.0.0.0   # control it from a phone or laptop on the LAN / tailnet
python3 server.py --sim 18i20-gen3 # simulate another card: 18i20-gen1 (default), 18i8-gen1, 18i20-gen3, none
google-chrome --app=http://127.0.0.1:8018   # a desktop-app window, no browser chrome
```

There is no authentication: anyone who can reach the port can change the
mixer. Keep the default `127.0.0.1`, or bind to the Tailscale address only.

## Views

- **Mixer**: alsamixer, but readable. Every volume becomes a fader with a dB
  scale and console taper, stereo pairs are linked (split them with the
  `linked` button), and playback switches show as Mute buttons. Everything else
  goes into settings cards. Same-shaped groups are folded into tables (the
  Line In 1..8 pad/air/48V table, talkback A..L).
- **Matrix** (cards with a mixer matrix): inputs × mixes grid.
  Drag a cell vertically to change its gain, use the wheel to nudge it, and
  double-click to toggle between 0 dB and off. Hold shift for fine control.
  Each row header is a dropdown that picks what feeds that mixer input. Each
  column header shows the outputs that mix reaches. Click a column to get a
  Focusrite-Control-style fader bank for that mix.
- **Routing** (cards with routing enums): destinations × sources grid,
  one lit dot per row, click to re-route. Columns are colour-coded by source
  family (analogue / S/PDIF / ADAT / mixes / computer).

Changes from anywhere (alsamixer, another browser, hardware knobs) show up
live.

## How it works

- `alsa.py` parses `amixer contents` (names, types, ranges, enum items, dB
  TLVs). Writes go through one persistent `amixer -s` per card. `alsactl
  monitor` reports changed controls, which are re-read and pushed to browsers
  over Server-Sent Events.
- `sim.py`: simulated cards, so the UI can be built without the hardware.
  - Scarlett 1st gen (18i20, 18i8) is generated from the device tables in the
    kernel driver (`sound/usb/mixer_scarlett.c`). `python3 sim.py` checks the
    18i8 simulation against the real dump in `dumps/`, and it currently
    matches exactly: 212 of 212 controls (names, types, ranges, enum items, dB).
  - Scarlett 18i20 3rd gen follows the scarlett2 driver: 12 mixes × 25 inputs,
    52 sources.
- `dumps/`: `amixer contents` captured from real hardware.
- `static/app.js` classifies controls by name, so the views follow whatever
  the driver exposes:
  - matrix: `Mix A Input 01 Playback Volume` (scarlett2: Gen 2/3, Clarett) and
    `Matrix 01 Mix A Playback Volume` (Gen 1)
  - routing: any writable enum with 8 or more items. One grid per source
    list: on 1st gen, one grid covers outputs and capture and another covers
    the mixer inputs. 1st gen output strips also get their L/R source
    selectors.
  - everything else: strips and settings, grouped by name

## Scarlett 1st gen notes

- An output's `Playback Switch` *off* means muted. The driver inverts the
  hardware mute, and the UI shows it as a lit red Mute button.
- Levels run from −128 to +6 dB with no mute flag, so the UI treats −128 dB as off.
- The tested 18i8 reported, on plug-in: all outputs muted, every output and
  capture channel fed from PCM 1, every matrix cell at 0 dB, and the global
  `Master Playback Volume` at −128 dB. Nothing was changed on the hardware
  except a 1 dB test on one matrix cell, which was restored.

## Next steps

- When the real 18i20 is back, capture its `amixer -c N contents` into
  `dumps/` and run `python3 sim.py dumps/<file> 18i20` to confirm the
  simulation.
- Meters: scarlett2 exposes a `Level Meter` control (hidden for now). Poll it
  about 20 times a second and draw meters on the strips and matrix rows.
- Stereo mixes: treat A/B, C/D… as pairs, with pan and gain (as Focusrite
  Control does).
- Presets: save and recall named snapshots (`alsactl store -f`).
- Replace the amixer subprocesses with libasound via ctypes for lower
  latency and fewer processes, if it is ever needed.
