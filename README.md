# FOLDED SPHERE (v2.0)

Real-time network latency-driven 3D elastic sphere spatial folding sculpture.

`FOLDED SPHERE` abstracts global network topology into a blank, borderless elastic sphere (`IcosahedronGeometry(1.0, 5)` — 10,242 vertices, 20,480 isotropic faces). Low-latency links generate internal tension that pulls corresponding surface regions inward until they crease and nearly touch through the interior; switching active exits releases the sphere with viscoelastic rubber damping; unreachable or timed-out nodes deflate and perforate into hollow voids exposing the matte charcoal interior.

## Architecture

- **Backend (`backend/`)**: Python 3.10+ async prober (`websockets`, `aiohttp`, `aiohttp-socks`) serving the static frontend on HTTP `:8080` and pushing 1 Hz JSON telemetry over WebSocket `:8765`.
- **Frontend (`frontend/`)**: Zero-build offline ES Module Three.js renderer with vendored `three.module.js`, `OrbitControls.js`, and `STLExporter.js` under `frontend/vendor/`.

```text
folded-sphere/
├── README.md
├── requirements.txt
├── config/
│   ├── nodes.json             # 18 neutral global datacenter probe targets (IATA / ASN / lat,lon)
│   └── exits.example.json     # Multi-port local SOCKS5/HTTP proxy exit template
├── backend/
│   ├── main.py                # HTTP static server (8080) + WebSocket push (8765)
│   ├── prober.py              # mock / live-single / live-multi / replay probers
│   └── recorder.py            # JSONL telemetry recorder & offline replayer
├── logs/                      # Recorded live telemetry sessions (*.jsonl)
└── frontend/
    ├── vendor/                # Offline Three.js modules (three.module.js, OrbitControls.js, STLExporter.js)
    ├── index.html             # Fullscreen 3D canvas + minimalist 2D engineering HUD
    ├── style.css              # Monochrome Swiss grid typography
    ├── physics_sphere.js      # 3D elastic sphere physics engine
    └── app.js                 # Three.js scene, studio lighting, 3 material modes, callouts, PNG/STL export
```

## Quick Start

```bash
pip install -r requirements.txt
python3 backend/main.py --mode mock
```

Open `http://localhost:8080`.

### Operating Modes

| Mode | Command | Description |
| :--- | :--- | :--- |
| `mock` | `python3 backend/main.py --mode mock` | Default exhibition/demo mode. Auto-rotates active exits every 10–14s with simulated low-RTT pinches, high-RTT bulges, and void cycles. |
| `live-single` | `python3 backend/main.py --mode live-single` | Probes all 18 targets concurrently via TCP/HTTP from the host network (no root required) and records to `logs/*.jsonl`. |
| `live-multi` | `python3 backend/main.py --mode live-multi` | Rotates across local SOCKS5/HTTP proxy ports defined in `config/exits.json` and records to `logs/*.jsonl`. |
| `replay` | `python3 backend/main.py --mode replay` | Replays the latest (or `--replay-file <path>`) `.jsonl` recording at original timing intervals. |

## Keyboard Controls

| Key | Action |
| :--- | :--- |
| `1` / `2` / `3` | Switch material mode: `1:LATEX` (matte porcelain/latex) / `2:WIRE` (occluded monochrome wireframe) / `3:CHORDS` (translucent membrane + internal tension chords) |
| `I` | Invert theme (Dark Gallery `#0A0A0A` ↔ Light Publication `#F4F3EF`) |
| `H` | Toggle HUD & 2D callout labels (pure sculpture mode) |
| `Space` | Freeze / resume physics deformation |
| `N` | Trigger next active exit switch (`mock` / `live-multi`) |
| `S` | Export current frame as PNG |
| `E` | Export current deformed 3D mesh as binary `.stl` for 3D printing |

## Tactile Tuning

Key physical feel constants live in `frontend/physics_sphere.js` (`PhysicsSphere` constructor):

- `alphaPinch` (default `0.90`): inward pinch depth for low-latency pairs.
- `springK` (default `34.0`) & `dampingC` (default `6.8`): viscoelastic rubber stiffness and underdamped rebound.
