# Changelog

All notable changes to mkvis3d (OpenBiomech). Versions follow
`[project].version` in `pyproject.toml`.

## 0.0.5

### Added
- **Reference video superposition (◐ A+B):** draw a second video (or the same one twice) over the reference video with adjustable opacity and *Normal*, *Difference*, *Screen* and *Wipe* blending; per-video frame offset (B in its own frames, so different frame rates line up); move, scale, rotate and mirror B; two-landmark alignment; swap A and B; show/hide B with `X`; PNG snapshot; frame-exact **MP4 export** (`*_superposed.mp4`).
- **DLT3D overlay (⌖ DLT3D):** load a vailá `.dlt3d` calibration (a `.dlt2d` maps the floor plane) and project the markers, skeleton and labels onto the video.
- **Layer time sync:** per-layer **sync** offset (in the layer's own frames), non-destructive **In/Out** window, **Align starts**, and **⇄ fps** resampling of a layer to the active trial's frame rate (linear or cubic, optional anti-alias; gaps are never bridged). The active layer's In/Out limits playback. Saved in `.vaila`.
- **Velocity and acceleration plots:** per component (X, Y, Z), 3D, and 2D in the XY, XZ and YZ planes; central differences or GCV smoothing spline; CSV export of the plotted curves and a full **Derivs CSV**.
- **Installers:** `install_mkvis3d.sh` (Linux and macOS) and `install_mkvis3d_win.ps1` (Windows) for one-line install with `curl`, `wget` or `irm | iex`, plus matching uninstall scripts.
- `mkvis3d --version`; examples in `mkvis3d --help`.
- `.vaila` project files open from the command line (`mkvis3d work.vaila`) and save the reference videos, superposition and DLT state (`referenceVideo`), layer sync, and the derivative method.
- macOS native file dialogs for *Load Reference Video* and *Save As*.

### Changed
- The old *3D Velocity / Speed* plot mode is now *Velocity 3D* by central differences (it was a backward difference, one frame late). Saved sessions map to it automatically.
- An overlay layer outside its window is hidden instead of frozen on its last pose.
- ffmpeg is found in Homebrew and MacPorts locations when the app is started from Finder; H.264 in `.avi`, `.mkv` and `.mov` is copied to `.mp4` without re-encoding.
- `Option` (Alt) shortcuts work on macOS; `Cmd`/`Ctrl` + letter stay with the browser.

### Fixed
- Playback could step back one frame when Play was pressed (first animation-frame timestamp earlier than the click).
- Partially written ffmpeg outputs no longer count as converted videos; `Range` requests with unsatisfiable or malformed ranges are handled; video suffixes in upper case are found.
- The pop-out video window follows the frame offset; an ended video no longer restarts from zero while the motion keeps playing.

### Security note
- `POST /api/register_videos` (used to re-attach the videos of a `.vaila` project) accepts absolute paths of existing video files from the page. It requires the session token and only accepts video suffixes, but it is an exception to the rule that the viewer never trusts host paths from the client.

## 0.0.4
- de Leva whole-body centre of mass works on MediaPipe Pose 33 and other whole-body templates; virtual marker label shortened to `CoM`; multi-C3D layer skeleton select and style improvements.

## 0.0.3
- Sample Trials submenu (inline) includes the Soccer Field Reference; Open File accepts several C3D/CSV/.3d (first active, the rest layers); GUI hardening (label escaping, session auth on sample and field APIs, no client-supplied save path).
