# mkvis3d (OpenBiomech) — Operational & Developer Guide

*Version: see `pyproject.toml` (0.0.5) | Updated: 16 December 2026 | History: [CHANGELOG.md](CHANGELOG.md)*
*Main Entrypoint: `mkvis3d.py` | Standalone Package: `openbiomech`*

---

## 1. Quick Start

### Install

```bash
# Linux / macOS (curl or wget)
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d.sh)"
# Windows PowerShell
irm https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d_win.ps1 | iex
```

Or `git clone` + `./install_mkvis3d.sh`, or just `uv run mkvis3d.py` in a clone.
Run the installer again to update; `./uninstall_mkvis3d.sh` removes it. Details
and options: [README.md](README.md#-install-now).

### Running the application

```bash
# 1. Interactive 3D web viewer (default browser)
mkvis3d gui                      # after installing; or: python mkvis3d.py
./mkvis3d_launcher.sh            # from a clone

# 2. Open a motion file or a complete .vaila project directly
mkvis3d data/rec3d_20260826_121305_m.c3d
mkvis3d work.vaila

# 3. Synchronized reference video (repeat --video for several cameras)
mkvis3d gui trial.c3d --video cam1.mp4 --video cam2.mp4
#    In the video pane: ◐ A+B superposes a second video, ⌖ DLT3D projects markers onto it.

# 4. Standalone offline HTML viewer
mkvis3d view trial.c3d --output trial_viewer.html

# 5. Laboratory coordinate system (LCS) alignment
mkvis3d lcs trial.c3d --ap +Z --axial +Y --output aligned.c3d

# 6. Gap interpolation and Butterworth low-pass filter
mkvis3d filter trial.c3d --cutoff 6.0 --interp linear --output filtered.c3d
```

On Windows, double-click `mkvis3d.bat` or use the Start Menu shortcut. In a clone,
`python mkvis3d.py ...` accepts the same arguments as `mkvis3d ...`.

### Working with several trials and videos

- **Layers:** open several C3D/CSV files at once. Each layer row has **sync**
  (offset in its own frames), **In/Out** (non-destructive window), **⇤ Align
  starts** and **⇄ fps** (resample to the active trial's rate). See
  [docs/MANUAL.md](docs/MANUAL.md#932-synchronize-layers-offset-inout-resampling).
- **Plots:** velocity and acceleration of the active marker by component, 3D
  and per plane, with CSV export ([manual 8.2.1](docs/MANUAL.md#821-velocity-and-acceleration-plots)).
- **Videos:** A+B superposition with MP4 export, and DLT3D projection
  ([manual 8.4](docs/MANUAL.md#84-synchronized-reference-video)).
- **Projects:** *File > Save Complete Project (.vaila)* keeps the trial, edits, analyses,
  layers (with their sync), and the reference videos and superposition
  ([format](docs/vaila-format.md)).

## 2. Integration with vailá Ecosystem

`mkvis3d` operates in tandem with `vaila` (Multimodal Biomechanics Toolbox):

1. **Reconstructed 3D Marker Sets**:
   - `vaila/rec3d.py` and `vaila/rec3d_one_dlt3d.py` output standard `*_m.c3d` (meters) and wide CSVs (`frame, p0_x, p0_y, ...`).
   - Load them directly into `mkvis3d` via drag-and-drop or command line.

2. **SAM 3D Body (DINOv3) Keypoints**:
   - Monocular 3D body pose estimation from `vaila/sam3dinov3.py` outputs 70 MHR keypoints.
   - Choose `SAM3+DINOv3 MHR-70 (70)` in the viewer dropdown for lateralized color coding:
     - Left side: Green (`#00ff00`)
     - Right side: Orange (`#ff8000`)
     - Midline: Light Blue (`#3399ff`)

3. **Soccer Pitch & 3D Goal Geometry**:
   - For stadium and sports field calibration, load `data/soccerfield_kiki_custom.c3d` or `vaila/models/soccerfield_kiki.csv`.
   - Choose `Soccer Field Kiki (49)` in the viewer dropdown to render pitch lines, 3D goal posts, crossbars, net depth ground points, corner flags ($z = 1.5$ m), center circle, and penalty arcs.
   - Center circle and penalty arcs ("meia-lua") are **procedural** (not skeleton bones). Geometry follows FIFA Law 1 / vailá `drawsportsfields.penalty_arc_geometry`: radius from stored arc intersections or the centre-circle Y span (fallback 9.15 m); arc clipped to the penalty-area line and drawn only outside the box toward midfield.

---

## 3. Skeleton Templates & Dual-Index Support

`skeleton_templates/` hosts 14 standardized skeleton connection maps:
- `mediapipe_pose33.json` (33 kp)
- `yolo_coco17.json` (17 kp)
- `openpose_body25.json` (25 kp)
- `halpe26.json` (26 kp)
- `fifa_body15.json` (15 kp)
- `sam3dinov3_mhr70.json` (70 kp)
- `sapiens2_goliath308.json` (308 kp)
- `mediapipe_hand21.json` (21 kp)
- `mediapipe_hands42.json` (42 kp)
- `mediapipe_holistic75.json` (75 kp)
- `coco_wholebody133.json` (133 kp)
- `soccerfield_pitch32.json` (32 kp)
- `soccerfield_calib29.json` (29 kp)
- `soccerfield_kiki49.json` (49 kp)

### Dual-Index Engine
The viewer (`openbiomech/viewer.js`) and Python backend (`openbiomech/skeleton.py`) transparently detect:
- **0-based indexing** (`p0..p(N-1)`): Used by vailá wide CSV exports (`p0_x, p0_y, ...`).
- **1-based indexing** (`p1..pN`): Legacy templates and pre-0.4.5 vailá exports (all bundled templates and `data/` fixtures are now 0-based).
- **Semantic names**: Labels like `Nose`, `Left_Shoulder` resolve case-insensitively with hyphen/underscore normalization.

---

## 4. Keyboard Shortcuts

The complete table is in [docs/MANUAL.md](docs/MANUAL.md#12-keyboard--mouse-shortcuts)
and in the viewer (`F1`). The most used:

- `Space`: Play / Pause
- `←` / `→`: step one frame backward / forward; `Home` / `End`: first / last frame
- `+` / `-`: marker size; `C`: cycle marker colors; `T`: marker trail; `L`: labels; `B`: bones; `G`: ground grid
- `X`: show / hide video B in the A+B superposition
- `Alt + K` / `Alt + L` / `Alt + F`: kinematics, reference system, filtering (`Option` on macOS)
- `Left Click + Drag`: orbit; `Shift + Drag`: pan; `Scroll Wheel`: zoom
- Double-click a splitter: reset its size

---

## 5. Automated Tests

```bash
uv run pytest -q                                   # full suite
uv run pytest tests/test_skeleton_templates.py -v
uv run pytest tests/test_application.py tests/test_cli.py tests/test_blender_io.py -v
uv run ruff check . && uv run ty check
```
