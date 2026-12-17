# mkvis3d — OpenBiomech

**Package version:** `0.0.5` (see `[project].version` in `pyproject.toml`). **Python:** 3.12.x (pinned in-repo for `uv`).

**Last updated:** 2026-12-16 | **Full Guide:** [INSTRUCTIONS.md](INSTRUCTIONS.md)

**New in 0.0.5:** compare two videos with ◐ A+B (opacity, Difference/Screen/Wipe, alignment, MP4 export) and project markers onto a video with ⌖ DLT3D; synchronize C3D/CSV layers (per-layer offset, In/Out window, resampling to one frame rate); velocity and acceleration plots per component, 3D and per plane; macOS file dialogs; one-line installers. Full history: [CHANGELOG.md](CHANGELOG.md).

<div align="center">
  <table>
    <tr>
      <th>Operating System</th>
      <th>Installation Method</th>
      <th>Status</th>
    </tr>
    <tr>
      <td><strong>🪟 Windows</strong></td>
      <td>uv (Recommended)</td>
      <td>✅ Ready</td>
    </tr>
    <tr>
      <td><strong>🐧 Linux</strong></td>
      <td>uv (Recommended)</td>
      <td>✅ Ready</td>
    </tr>
    <tr>
      <td><strong>🍎 macOS</strong></td>
      <td>uv (Recommended)</td>
      <td>✅ Ready</td>
    </tr>
  </table>
</div>

## ⚡ Install Now

Pick one. All of them install into your user folder, need no administrator
rights, and use **[uv](https://docs.astral.sh/uv/)** (installed for you if
missing). Run the same command again to update.

**🐧 Linux and 🍎 macOS — one line** (`curl` or `wget`):

```bash
# with curl
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d.sh)"

# with wget
/bin/bash -c "$(wget -qO- https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d.sh)"
```

**🪟 Windows — PowerShell**:

```powershell
irm https://raw.githubusercontent.com/vaila-multimodaltoolbox/mkvis3d/main/install_mkvis3d_win.ps1 | iex
```

Then start it from any terminal (open a new one the first time), or from the
Start Menu (Windows), the applications menu (Linux) or `~/Applications/mkvis3d.app` (macOS):

```bash
mkvis3d gui                 # open the viewer
mkvis3d gui trial.c3d       # open a file
mkvis3d --help              # all commands
```

> Use the `/bin/bash -c "$(...)"` form, **not** `... | bash`: piping the script
> into `bash` takes over the keyboard, so the installer cannot ask where to install.

**Other ways**

```bash
# git clone + the local installer (identical result, easy to inspect first)
git clone https://github.com/vaila-multimodaltoolbox/mkvis3d
cd mkvis3d
./install_mkvis3d.sh                    # Windows: .\install_mkvis3d_win.ps1

# only uv, no launcher or menu entry
git clone https://github.com/vaila-multimodaltoolbox/mkvis3d && cd mkvis3d
uv run mkvis3d.py

# uv tool: a global `mkvis3d` command without keeping a clone
uv tool install git+https://github.com/vaila-multimodaltoolbox/mkvis3d
```

Installer options (see `./install_mkvis3d.sh --help`): `--dir PATH` (default
`./mkvis3d`), `--profile` (`~/mkvis3d`), `--ref BRANCH_OR_TAG` (default `main`),
`--dry-run` (show what would happen and change nothing), `--no-launcher`,
`--dev` (also install pytest/ruff/ty), `-y` (no questions). On Windows use
`-Dir`, `-UserProfile`, `-Ref`, `-DryRun`, `-NoLauncher`, `-Dev`, `-Yes`; through
`irm | iex` set `MKVIS3D_DIR`, `MKVIS3D_REF`, `MKVIS3D_YES=1` or
`MKVIS3D_DRY_RUN=1` instead.

**Uninstall:** `./uninstall_mkvis3d.sh` (or `uninstall_mkvis3d_win.ps1`)
removes the command and the menu entry and keeps your folder; add `--purge`
(`-Purge`) to delete it too.

**Optional:** `ffmpeg` converts reference videos the browser cannot play and
exports the A+B superposition (`brew install ffmpeg`, `sudo apt install ffmpeg`,
`winget install Gyan.FFmpeg`). Any recent Chrome, Chromium or Firefox works.

See [INSTRUCTIONS.md](INSTRUCTIONS.md) for operational guides and integration with **vailá**.

## Introduction

Analysis of human movement is fundamental in health and sports biomechanics.
Commercial suites such as C-Motion **Visual3D** and BTK **Mokka** are the
de-facto standard for C3D-based motion capture review and processing, but
they are closed-source and license-gated. **mkvis3d** (Python package name
`openbiomech`) is an open-source, reproducible alternative: a C3D/CSV/`.3d`
motion viewer plus the underlying biomechanics math — rigid-body
registration, filtering, ISB joint kinematics, body segment parameters, gait
events, and inverse dynamics with force plates.

### What you can do with it

- Open C3D, CSV and `.3d` motion files (or several at once as layers) and orbit, play and scrub them.
- Edit trajectories (gap fill, filters, virtual points) and export C3D with the analog data preserved.
- Measure distances and angles; compute segment bases, Euler/Cardan angles and inverse dynamics with force plates.
- Plot position, velocity and acceleration (components, 3D, per plane) and export them to CSV.
- Play a synchronized reference video, superpose two videos, and project markers onto a video with a DLT3D calibration.
- Synchronize layers recorded at different frame rates and save everything in an open `.vaila` project.

## Table of Contents

- [Install Now](#-install-now)
- [Introduction](#introduction)
- [Relationship to _vailá_](#relationship-to-vailá)
- [Current Status](#current-status)
- [Project Structure](#project-structure)
- [Installation and Setup](#installation-and-setup)
- [Running mkvis3d](#running-mkvis3d)
- [Building Standalone Executables](#building-standalone-executables)
- [Updating and removing](#updating-and-removing)
- [Troubleshooting](#troubleshooting)
- [Automated Testing](#automated-testing)
- [Data](#data)
- [Documentation](#documentation)
- [Citing](#citing)
- [Contribution](#contribution)
- [License](#license)

---

## Relationship to _vailá_

mkvis3d is developed by the same author as
**[_vailá_ — Multimodal Toolbox](https://github.com/vaila-multimodaltoolbox/vaila)**
and is built to eventually be integrated into it as vailá's dedicated 3D
viewer and biomechanics-core module (Frame C → **Visualization**, alongside
`Show C3D` / `Show CSV 3D`). Concretely, that means:

- Every math module ported from `vailá` cites its exact source file and
  function in its own docstring — see
  [CLAUDE.md § Reused from vailá](CLAUDE.md#reused-from-vailá). Math already
  tested in `vailá` production is reused here, not silently re-derived.
- Shared visual identity: `assets/icons/` reuses the `vailá` app icon
  (`vaila.png`/`.ico`/`.icns`) across all three platforms' launchers/binaries.
- The `data/` golden fixture is one real `vailá` `rec3d` export (see
  [Data](#data)), used to cross-validate the native C3D reader against
  `vailá`'s own CSV output.
- Until integration lands, mkvis3d ships and runs standalone (its own `uv`
  project, its own CLI, its own GUI) — it does not require a `vailá`
  checkout to build or run.

## Current Status

mkvis3d is in its **Python prototype** phase: de-risking the core math (C3D
parsing, rigid-body registration, filtering, inverse dynamics) in Python
before committing to the long-term Rust rewrite described in
[docs/architecture.md](docs/architecture.md). See
**[CLAUDE.md](CLAUDE.md)** for the authoritative, up-to-date phase statement;
the table below is a snapshot.

| Target Rust crate | Python module (today) | Status |
|---|---|---|
| `c3d-io` | `openbiomech/c3d_io/` | **Done.** Native NumPy binary parser (header, parameters, 3D + analog data, SoA layout) for Intel/VAX/MIPS, int16 and float storage. `POINT:UNITS` normalized to SI metres. Matches `ezc3d` bit-for-bit on the golden fixture. |
| `biomech-math` | `openbiomech/biomech_math/` | **Done.** Butterworth filtering, Kabsch rigid-body registration, scalar-first quaternions + Cardan extraction + SLERP, GCV smoothing splines. |
| `biomech-model` | `openbiomech/model/` | **Done.** Landmarks, segments, Grood & Suntay ISB joint kinematics, Zeni et al. gait events, Dumas/de Leva body segment parameters. |
| `inverse-dynamics` | `openbiomech/inverse_dynamics/` | **Done.** Force plate types 1-5 + COP, recursive Newton-Euler, joint power, distal-to-proximal segment chain. |
| `pipeline-cli` | `openbiomech/cli.py` | **Done** (hand-scoped, not the full target pipeline DSL). `info`, `segment`, `view`, `gui`, `blender`, `bvh`, `filter`, `lcs`, `demo`, `dynamics` — see [docs/cli.md](docs/cli.md). |
| `viewer-core` / `gui-app` | `openbiomech/viewer.{py,html,js}` | **Done.** Zero-dependency HTML5 Canvas 3D viewer: playback, processing, marker-defined quaternion/multi-sequence Euler analysis, inverse-dynamics execution, force platform/GRF overlays, analog-preserving edited C3D export, and complete open `.vaila` project save/reopen. |

## Project Structure

```bash
mkvis3d
├── CLAUDE.md / AGENTS.md / GEMINI.md   # AI assistant instructions (current phase, conventions)
├── .ai-memory/                          # Git-backed cross-harness memory (PROTOCOL.md, HANDOFF.md)
├── docs/                                # Project docs (this hub, CLI reference, target architecture)
├── install_mkvis3d.sh / _win.ps1        # One-line installers (Linux+macOS / Windows); uninstall_mkvis3d* remove them
├── CHANGELOG.md                         # Version history
├── mkvis3d.py                           # Main entry point (CLI + GUI; self-bootstraps into .venv)
├── run_app.py                           # Thin compatibility wrapper around mkvis3d.py
├── mkvis3d.bat / .command / _launcher.sh  # Double-clickable OS launchers
├── mkvis3d.spec                         # PyInstaller spec for standalone binaries
├── pyproject.toml / uv.lock             # uv-managed dependencies (NumPy, SciPy, pandas, ezc3d)
├── openbiomech/                         # The Python package (see table above)
│   ├── c3d_io/                          # Native C3D binary reader
│   ├── biomech_math/                    # Filtering, rigid body, rotations, splines
│   ├── model/                           # Landmarks, segments, ISB joints, events, BSP
│   ├── inverse_dynamics/                # Force plates, Newton-Euler, joint power
│   ├── cli.py                           # `mkvis3d` / `openbiomech` console script
│   ├── viewer.py / .html / .js          # Local GUI viewer (stdlib HTTP + Canvas)
│   ├── trial_io.py / csv_io.py          # File-format dispatch and CSV I/O
│   └── blender_io.py                    # Blender Python script export
├── blender_addon/                       # Standalone Blender import add-on
├── skeleton_templates/                  # Marker-set → skeleton templates (MediaPipe, COCO, OpenPose, ...)
├── scripts/                             # Build/launcher helper scripts (PyInstaller, desktop entries)
├── data/                                # Golden fixture (see Data below)
├── tests/                               # pytest suite
└── vendor/                              # Gitignored read-only reference checkouts (e.g. BTKCore)
```

**Developer quick reference:** [CLAUDE.md](CLAUDE.md) (current phase, commands,
conventions), [AGENTS.md](AGENTS.md) (memory protocol, harness-agnostic).

---

## Installation and Setup

The quickest route is [Install Now](#-install-now). This section covers the
manual route and what the installers do.

### ⚡ Engine: Powered by _uv_

mkvis3d uses **[uv](https://github.com/astral-sh/uv)**, an extremely fast
Python package installer and resolver written in Rust — the same toolchain
as `vailá`. No separate Python distribution is required; `uv` manages Python
3.12 for you, and `uv.lock` guarantees what runs on one machine runs on
another.

```bash
# Install uv (skip if already installed)
curl -LsSf https://astral.sh/uv/install.sh | sh        # Linux / macOS
# Windows PowerShell:
# irm https://astral.sh/uv/install.ps1 | iex

git clone https://github.com/vaila-multimodaltoolbox/mkvis3d
cd mkvis3d
uv sync            # creates .venv, installs numpy/scipy/pandas/ezc3d + dev tools
uv run mkvis3d gui
```

What `install_mkvis3d.sh` / `install_mkvis3d_win.ps1` add on top of that:
check `git`; install `uv` when missing; clone (or `git pull --ff-only` an
existing clone, never over local changes); `uv sync --no-dev`; create the
`mkvis3d` command (`~/.local/bin/mkvis3d`, or `mkvis3d.cmd` on Windows) and
a menu entry; and tell you about optional tools. The install location is
recorded in `~/.config/mkvis3d/install.env` (`%APPDATA%\mkvis3d` on Windows) so
the uninstaller removes exactly what was created.

### Double-click launchers

Portable launcher scripts are checked into the repo root, so you don't need
to remember `uv run` once `uv sync` has run once:

- 🐧 `./mkvis3d_launcher.sh`
- 🍎 `./mkvis3d.command`
- 🪟 `mkvis3d.bat`

Each one prefers a standalone `dist/mkvis3d` binary (or `dist/mkvis3d.app` on macOS)
if one has been built (see [Building Standalone Executables](#building-standalone-executables)),
falls back to `uv run mkvis3d gui`, and finally to a bare `python3 -m openbiomech.cli gui` if `uv` isn't on `PATH`.
On macOS, `./mkvis3d.command` also automatically clears Gatekeeper quarantine flags if needed.

---

## Running mkvis3d

### GUI (recommended)

```bash
uv run mkvis3d gui                     # open the local viewer, pick a file in the browser
uv run mkvis3d gui data/trial.c3d      # load a file immediately
```

`gui` starts a **loopback-only** local web server (stdlib `http.server`, no
external dependency) and opens it in your default browser: playback,
orbit/pan/zoom, distance measurement, real-time synced charts, force
platform / GRF vector overlays, and CSV/HTML export. C3D, CSV, and `.3d`
files can also be uploaded directly from the browser.

**Open multiple files.** *File > Open File...* (and the sidebar picker) accept
several C3D/CSV/`.3d` at once: the first becomes the active trial; the rest are
added as layers. *File > Add File(s) as Layers...* keeps adding overlays when a
trial is already open.

**Layers.** Extra trials share one scene (for example one rec3d C3D per player).
Each layer has its own skeleton template, visibility and marker color in the
sidebar *Layers* list. The active layer is the one you edit, plot and export.
The other layers are read-only overlays, synchronized by time to the active
trial. *File > Sample Trials > Soccer Field Reference (kiki49)* adds the 49
real-world pitch keypoints (metres, origin at the centre spot, z up), the same
world frame as vailá freekiki DLT calibrations and rec3d output.

**Reference video, superposition and DLT3D overlay.** *File > Load Reference
Video* (or `--video PATH`, or a video beside the motion file) plays a video in
lock-step with the trial; non-browser codecs and containers are converted once
with ffmpeg to `*_compress.mp4`. In the video pane, **◐ A+B** draws a second
video (B, which may be the same file) over it with adjustable opacity and
*Normal*, *Difference*, *Screen* or *Wipe* blending, a per-video frame offset,
manual or two-landmark alignment (move, scale, rotate, mirror), A/B swap, a PNG
snapshot, and a frame-exact **MP4 export** (`*_superposed.mp4`) to replay the
comparison as a single video. **⌖ DLT3D** loads a vailá `.dlt3d` calibration of
the camera and projects the markers and skeleton onto the video. ffmpeg is
found on `PATH` or in Homebrew/MacPorts locations (`brew install ffmpeg` on
macOS).

**Synchronize layers (C3D/CSV).** Each layer row has **sync** (offset in its
own frames, so trials with different frame rates line up on a common event),
**In/Out** (a non-destructive window; the active layer's window limits
playback), **⇤ Align starts**, and **⇄ fps**, which resamples a layer to the
active trial's frame rate (linear or cubic, optional anti-alias; gaps are never
bridged). All of it is saved in the `.vaila` project.

**Velocity and acceleration.** Plot 1/2 can show the active marker's velocity
or acceleration as X, Y, Z components, 3D magnitude, or 2D magnitude in the XY,
XZ and YZ planes, by central differences or a smoothing spline. **CSV** exports
the plotted curves; **📊 Derivs CSV** exports position, velocity and
acceleration of the marker.

### CLI

```bash
uv run mkvis3d info data/rec3d_20260826_121305_m.c3d
uv run mkvis3d view data/trial.c3d --output trial_viewer.html
uv run mkvis3d filter data/trial.c3d --smooth butterworth --cutoff 6.0 --output trial_filtered.csv
uv run mkvis3d --version
uv run mkvis3d dynamics demo_trial.json --output dynamics.csv
```

Both `mkvis3d` and `openbiomech` are installed as console scripts (same
code) by `uv sync`. For the full command reference — every flag, default,
and example — see:

- **[CLI Reference (Markdown)](docs/cli.md)** · **[CLI Reference (HTML)](docs/cli.html)**

---

## Building Standalone Executables

For distributing mkvis3d to machines without Python/`uv`, a PyInstaller spec
(`mkvis3d.spec`) bundles the app (including `viewer.html`/`.js`, skeleton
templates, and icons) into a single-file binary:

```bash
uv run python scripts/build_app.py
# Linux   -> dist/mkvis3d
# macOS   -> dist/mkvis3d.app
# Windows -> dist/mkvis3d.exe
```

### Windows portable executable

On a Windows development machine, double-click `scripts\build_windows.bat`
or run the command above. Give the resulting `dist\mkvis3d.exe` to the user;
it does not require Python, `uv`, or the source tree on their computer.

The user starts mkvis3d by double-clicking the executable. A terminal window
remains open while the local viewer runs in the default browser. To finish,
choose **File → Encerrar mkvis3d** in the viewer or close the terminal window.

An unsigned build may show Microsoft Defender SmartScreen on first launch.
Only when the file came from a trusted source, the user can choose **More
info → Run anyway**. Avoiding that warning for public distribution requires
signing the executable with a trusted Windows code-signing certificate.

### 🍎 macOS portable application (.app)

On a macOS development machine, build with:

```bash
uv run python scripts/build_app.py
# or
./scripts/build_macos.sh
```

This generates `dist/mkvis3d.app` and packages `dist/mkvis3d-macos-app.zip` for GitHub Release distribution.

> [!IMPORTANT]
> ### ⚠️ Instrução importante para os usuários de Mac (Gatekeeper / Quarentena)
>
> Como o app ainda não possui uma assinatura paga de desenvolvedor Apple (notarização):
> Quando o usuário baixar o `.zip` pelo navegador e descompactar o `mkvis3d.app`, o macOS bloqueará a execução dizendo que *"o app não pôde ser verificado"* ou que *"está corrompido"*.
>
> Na descrição do seu Release e no suporte a usuários de Mac, informe:
>
> **No macOS (primeira execução):**
> - Clique com o **botão direito (ou Control + clique)** sobre o `mkvis3d.app` e escolha **Abrir (Open)**.
> - **Ou** execute no Terminal:
>   ```bash
>   xattr -cr mkvis3d.app
>   # ou se moveu para /Applications:
>   xattr -cr /Applications/mkvis3d.app
>   ```
>
> Alternativamente, execute o assistente de instalação local para configurar automaticamente e remover a quarentena:
> ```bash
> ./scripts/install_macos.sh
> # ou via CLI:
> uv run mkvis3d install
> ```

`.github/workflows/build_executables.yml` runs the same script on
`ubuntu-latest`/`macos-latest`/`windows-latest` for every push to `main` and
every `v*` tag, uploading `mkvis3d-linux-x86_64`,
`mkvis3d-windows-x86_64.exe`, and `mkvis3d-macos-app.zip` as build artifacts.

---

## Updating and removing

- **Update:** run the install command again, or `git pull` inside the folder
  and then `uv sync`. Local changes are never overwritten.
- **Another version:** `./install_mkvis3d.sh --ref TAG_OR_BRANCH` installs that version.
- **Remove:** `./uninstall_mkvis3d.sh` (add `--purge` to delete the folder).

## Troubleshooting

- **`mkvis3d: command not found`** — open a new terminal; if it persists, add
  `~/.local/bin` to your `PATH` (the installer prints the exact line).
- **A video does not play** — check `ffmpeg -version`; mkvis3d converts
  videos the browser cannot play once, to `*_compress.mp4` beside the original.
- **macOS asks for permission when choosing a file** — allow *Automation* for
  your terminal in System Settings > Privacy & Security.
- **The browser did not open** — run `mkvis3d gui --no-browser` and open the
  printed address (it contains a session token).
- **Behind a proxy or offline** — clone on a connected machine, then run
  `./install_mkvis3d.sh` inside the clone; `uv sync` needs access to PyPI
  (or a configured mirror).

## Automated Testing

```bash
uv run pytest -v              # full suite
uv run pytest -m "not browser" -v   # skip Selenium cross-browser tests
uv run ruff check .            # lint
uv run ruff format .           # format
uv run ty check                # type check
```

The suite covers native C3D parsing against the `ezc3d` oracle and the
golden CSV fixture, every `biomech_math`/`model`/`inverse_dynamics` module
against synthetic ground truth, CLI subcommands, Blender/BVH export, and (as
`browser`-marked tests) the GUI viewer across Chrome/Chromium/Firefox via
Selenium. Viewer features are also checked in a real browser through
scripts in `tests/*.mjs` (they need `node` and Chrome, plus Firefox for the
cross-browser run, and are skipped when those are missing). The installers
are covered by `tests/test_install_scripts.py` (syntax, `--dry-run`, and a
real install into a temporary folder).

---

## Data

`data/` holds one real `vailá` `rec3d` export in four parallel formats (same
trial): `.csv`/`.3d` (wide per-marker CSV, identical to each other), `.bvh`,
and `_m.c3d` (binary C3D, 70 markers `p0..p69`, 631 frames, 100 Hz, no
analog channels), plus `pilot0102_squat03.c3d` (a force-plate trial used to
test the inverse-dynamics/GRF pipeline). This is the golden fixture that
cross-validates the C3D reader against the CSV — see
`tests/test_c3d_io_golden.py`. Do not modify these files; do not add large
binary fixtures without checking size.

---

## Documentation

- **[📖 User Manual & Biomechanics Guide](docs/MANUAL.md)** ([Interactive HTML](docs/manual.html)) — **complete software guide, mathematical derivations, Cartesian bases, relative kinematics, virtual points, and practical tutorials**
- **[Documentation Hub](docs/index.md)** ([HTML](docs/index.html)) — start here
- **[CLI Reference](docs/cli.md)** ([HTML](docs/cli.html)) — every `mkvis3d` command, flags, and examples
- **[Open `.vaila` Project Format](docs/vaila-format.md)** — versioned ZIP/JSON specification for complete reproducible projects
- **[Target Architecture](docs/architecture.md)** ([HTML](docs/architecture.html)) — the long-term Rust workspace (7 crates) and the ISB/Kabsch/Butterworth/GCVSPL/force-plate/Newton-Euler math reference
- **[CLAUDE.md](CLAUDE.md)** — current phase, commands, and Python conventions for AI assistants (also read by Codex/Cursor via [AGENTS.md](AGENTS.md) and Gemini via [GEMINI.md](GEMINI.md))

---

## Citing

mkvis3d does not yet have a standalone citation — it is a pre-integration
prototype for _vailá_. Until it is merged into and released as part of
_vailá_, please cite the parent toolbox if you use mkvis3d in research:

```bibtex
@misc{vaila2024,
  title={vailá - Versatile Anarcho Integrated Liberation Ánalysis in Multimodal Toolbox},
  author={Paulo Roberto Pereira Santiago and Guilherme Manna Cesar and Ligia Yumi Mochida and Juan Aceros and others},
  year={2024},
  eprint={2410.07238},
  archivePrefix={arXiv},
  primaryClass={cs.HC},
  url={https://arxiv.org/abs/2410.07238}
}
```

See **[vailá on GitHub](https://github.com/vaila-multimodaltoolbox/vaila)** and
**[vailá on arXiv](https://arxiv.org/abs/2410.07238)** for the full citation list.

## Contribution

Contributions are welcome. Fork the repository, branch for your change, and
open a pull request. Before submitting: run `uv run pytest -v`,
`uv run ruff check .`, `uv run ruff format .`, and `uv run ty check`. Follow
the memory protocol in [`.ai-memory/PROTOCOL.md`](.ai-memory/PROTOCOL.md) and
the conventions in [`CLAUDE.md`](CLAUDE.md) — in particular, never silently
duplicate math already tested in `vailá` (check
`/home/preto/data/vaila/vaila/` first, or the public
[_vailá_ repository](https://github.com/vaila-multimodaltoolbox/vaila) if you
don't have a local checkout).

## License

This project is licensed under the GNU Affero General Public License v3.0
(AGPLv3), matching `pyproject.toml`'s `license = "AGPL-3.0-or-later"`. This
license ensures that any use of mkvis3d, including network/server usage,
maintains the freedom of the software and requires source code availability.

See <https://www.gnu.org/licenses/agpl-3.0.html> for the full license text.
