# `.vaila` Open Project Format

`.vaila` is OpenBiomech's open, free, non-proprietary project format. A file
is an ordinary ZIP archive and can be inspected with any ZIP/JSON tool. It
contains no pickle, executable code, encryption, DRM, or vendor-only codec.

## Media type and version

- Extension: `.vaila`
- Media type: `application/vnd.vaila.project+zip`
- Current schema: `1`
- Text encoding: UTF-8
- Numeric units: SI unless an artifact explicitly declares another unit
- Quaternion order: scalar-first `(w, x, y, z)`
- Euler/Cardan angles: sequence and units are mandatory metadata

## Archive layout

```text
project.vaila
├── manifest.json
├── trial.json
├── viewer-state.json
├── analyses.json
└── source/
    └── original.c3d        # optional; may also be CSV or .3d
```

`manifest.json` identifies `format: "vaila-project"`,
`schema_version: 1`, the media type, and each member's byte length and SHA-256
digest. Readers must reject unsupported versions, missing/checksum-invalid
members, encrypted members, path traversal, excessive member count, and
unreasonable expanded size.

## `trial.json`

The complete currently edited trial:

- `name`, `rate_hz`, marker `labels`, and `xyz` trajectories in metres;
- force-platform geometry, COP, force and contact arrays when available;
- synchronized calibrated `analog` samples as
  `[point_frame][subsample][channel]`;
- `analog_labels`, `analog_units`, and `analog_rate_hz`.

Missing numeric samples are JSON `null`, never non-standard `NaN`.

## `viewer-state.json`

Reproducible editing and visualization state, including:

- raw marker trajectories and force-platform state needed to recompute edits;
- laboratory reference-system axes;
- filter, smoothing, interpolation and outlier-processing configuration;
- active skeleton, frame, marker selections, camera, theme and display state;
- edited FPS and playback controls;
- optional `derivativeMethod`: `"central"` or `"spline"`, the method of the
  velocity/acceleration plots (`plot1Mode`/`plot2Mode` name the mode, for
  example `active-vel-xy`, `active-acc-3d`; the old `active-speed` is read as
  `active-vel-3d`);
- optional `markerSizeOverrides`: map of marker label → pixel size for
  per-point sizing (global `markerSize` remains the default);
- optional `skeletonByGroup`: map of person/object group key (or `_all_`) to
  `{ templateId, pairs }` so multi-person skeletons applied via click-target
  accumulate and round-trip;
- optional `layers`: the other trials open as overlays. Each entry has
  `name`, `template` (skeleton id), `custom_template` (custom skeleton JSON or
  `null`), `visible`, `color` and `data` (a trial payload with the same shape
  as `trial.json`). Readers that do not know `layers` open the active trial
  only. Optional time-sync fields (missing = `0` / `null`):
  - `offsetFrames`: sync offset in that layer's own frames (may be
    fractional). On the shared timeline `T` (seconds) a layer at rate `r`
    shows frame `round(T * r + offsetFrames)`; positive shows later frames;
  - `trimIn`, `trimOut`: inclusive 0-based frame window; outside it the
    layer is hidden (`null` = file start / end). Non-destructive: `data`
    always holds every frame.
- optional `activeLayerSync`: `{ offsetFrames, trimIn, trimOut }` of the
  active trial when layers are open. Its `trimIn`/`trimOut` limit playback,
  and its offset moves the reference of the shared timeline
  (`T = (frame - offsetFrames) / rate_hz`).
- optional `referenceVideo`: reference videos are *not*
  embedded; the archive records where they are, and the GUI re-attaches the
  files that still exist on reopen (`POST /api/register_videos`):
  - `sources`: list of `{ name, path, fps }` — `path` is the absolute host
    path of the browser-playable file (for example a `*_compress.mp4`), `fps`
    the ffprobe average frame rate or `null`;
  - `activeIndex`: index into `sources` of video A (the clock that drives
    mocap playback together with `videoFrameOffset`, in mocap frames);
  - `superposition`: `{ enabled, bIndex, opacity, blend, wipe, bOffsetFrames,
    scale, rotDeg, tx, ty, flip, showB }`. B is first contain-fitted and
    centred in A, then scaled by `scale`, rotated `rotDeg` degrees clockwise
    (image axes), mirrored horizontally when `flip`, and shifted by
    (`tx`, `ty`) A pixels. `blend` is `normal`, `difference`, `screen` or
    `wipe`. B's time is A's time + `bOffsetFrames` / B fps;
  - `dlt`: `null` or `{ name, frames, params, kind, units, showMarkers,
    showBones, showLabels }`, a DLT calibration of camera A: `params` holds
    one row of 11 (`kind` 3, DLT3D) or 8 (`kind` 2, DLT2D) parameters per
    entry of `frames` (video frame where the row starts). `units` scales the
    file coordinates (metres) into the calibration's units (1, 100 or 1000).

The archive stores both raw and resulting trajectories so reopening does not
apply a filter or coordinate transform twice.

## `analyses.json`

An extensible JSON object. Built-in artifacts use explicit `schema_version`,
units, marker/segment definitions and sampling rate:

- `distance`: selected marker pair and per-frame distance in metres;
- `orientations`: marker-defined rotation matrices, scalar-first quaternions,
  all selected Euler/Cardan sequences (`xyz`, `xzy`, `yxz`, `yzx`, `zxy`,
  `zyx`), and per-sequence gimbal-lock margins;
- `inverse_dynamics`: SI forces, moments, powers and model inputs/results;
- `attachments`: inert JSON or CSV analysis results, including output from
  the `openbiomech dynamics` command.

Unknown analysis keys must be preserved by readers. This allows new
biomechanical analyses without breaking schema-1 projects.

## C3D export

Saving an edited C3D writes the current markers, gaps, FPS, analog samples,
channel names, channel units and synchronized analog rate. The optional
original source inside `.vaila` remains available as provenance and for
future preservation of additional vendor-specific parameters.

## License and interoperability

The format specification and implementation are part of the AGPL-3.0-or-later
OpenBiomech project. No payment, account, cloud service, or proprietary
software is required to create, inspect or implement `.vaila` files.
