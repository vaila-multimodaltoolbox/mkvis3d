"""Direct Linear Transformation (DLT) camera models: read, calibrate, project.

DLT3D (11 parameters, Abdel-Aziz & Karara 1971)::

    u = (L1 X + L2 Y + L3 Z + L4) / (L9 X + L10 Y + L11 Z + 1)
    v = (L5 X + L6 Y + L7 Z + L8) / (L9 X + L10 Y + L11 Z + 1)

DLT2D (8 parameters, a plane homography for Z = 0)::

    u = (L1 X + L2 Y + L3) / (L7 X + L8 Y + 1)
    v = (L4 X + L5 Y + L6) / (L7 X + L8 Y + 1)

``dlt3d_calibrate`` ports vailá ``vaila/dlt3d.py:calculate_dlt3d_params``
(same linear least-squares system). File layout follows vailá's
``save_dlt_parameters``: a CSV header ``frame,dlt_param_1..dlt_param_N`` and one
row per frame (a single row for a static camera). Pixel coordinates are image
pixels with the origin at the top-left corner and v pointing down.

The viewer re-implements ``dlt3d_project`` in JavaScript to draw markers and
skeleton over the reference video; tests use this module as the oracle.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from numpy.typing import NDArray

DLT3D_PARAMS = 11
DLT2D_PARAMS = 8


def read_dlt_file(path: str | Path) -> tuple[NDArray[np.int64], NDArray[np.float64]]:
    """Read a vailá ``.dlt3d`` / ``.dlt2d`` file.

    Returns ``(frames, params)`` with ``params`` shaped ``(rows, 11)`` or
    ``(rows, 8)``. A headerless file holding just the parameters (one row of
    11/8 numbers, or one number per line) is accepted with frame 0.
    """
    text = Path(path).read_text(encoding="utf-8-sig")
    rows: list[list[float]] = []
    header_has_frame = False
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        cells = [c.strip() for c in line.replace(";", ",").replace("\t", ",").split(",")]
        cells = [c for c in cells if c] if len(cells) > 1 else line.split()
        try:
            rows.append([float(c) for c in cells])
        except ValueError:
            header_has_frame = cells[0].lower() == "frame"
            continue
    if not rows:
        raise ValueError(f"{path}: no DLT parameters found")
    if all(len(r) == 1 for r in rows):  # one number per line
        rows = [[v[0] for v in rows]]
    width = len(rows[0])
    if any(len(r) != width for r in rows):
        raise ValueError(f"{path}: rows have different lengths")
    data = np.asarray(rows, dtype=np.float64)
    if header_has_frame or width in (DLT3D_PARAMS + 1, DLT2D_PARAMS + 1):
        frames = data[:, 0].astype(np.int64)
        params = data[:, 1:]
    else:
        frames = np.zeros(len(data), dtype=np.int64)
        params = data
    if params.shape[1] not in (DLT3D_PARAMS, DLT2D_PARAMS):
        raise ValueError(
            f"{path}: expected 11 (DLT3D) or 8 (DLT2D) parameters per row, got {params.shape[1]}"
        )
    return frames, params


def dlt3d_project(L: NDArray[np.float64], xyz: NDArray[np.float64]) -> NDArray[np.float64]:
    """Project world points ``(..., 3)`` to pixels ``(..., 2)``; NaN where behind/undefined."""
    L = np.asarray(L, dtype=np.float64).reshape(DLT3D_PARAMS)
    p = np.asarray(xyz, dtype=np.float64)
    X, Y, Z = p[..., 0], p[..., 1], p[..., 2]
    w = L[8] * X + L[9] * Y + L[10] * Z + 1.0
    with np.errstate(divide="ignore", invalid="ignore"):
        u = (L[0] * X + L[1] * Y + L[2] * Z + L[3]) / w
        v = (L[4] * X + L[5] * Y + L[6] * Z + L[7]) / w
    out = np.stack([u, v], axis=-1)
    out[np.abs(w) < 1e-12] = np.nan
    return out


def dlt2d_project(L: NDArray[np.float64], xy: NDArray[np.float64]) -> NDArray[np.float64]:
    """Project plane points ``(..., 2)`` (Z = 0) to pixels ``(..., 2)``."""
    L = np.asarray(L, dtype=np.float64).reshape(DLT2D_PARAMS)
    p = np.asarray(xy, dtype=np.float64)
    X, Y = p[..., 0], p[..., 1]
    w = L[6] * X + L[7] * Y + 1.0
    with np.errstate(divide="ignore", invalid="ignore"):
        u = (L[0] * X + L[1] * Y + L[2]) / w
        v = (L[3] * X + L[4] * Y + L[5]) / w
    return np.stack([u, v], axis=-1)


def dlt3d_calibrate(xyz: NDArray[np.float64], uv: NDArray[np.float64]) -> NDArray[np.float64]:
    """Least-squares DLT3D from >= 6 non-coplanar control points (vailá port)."""
    xyz = np.asarray(xyz, dtype=np.float64)
    uv = np.asarray(uv, dtype=np.float64)
    if xyz.shape[0] != uv.shape[0] or xyz.shape[0] < 6:
        raise ValueError("DLT3D needs at least 6 matching 3D/2D control points")
    n = xyz.shape[0]
    A = np.zeros((2 * n, DLT3D_PARAMS))
    B = np.zeros(2 * n)
    for i in range(n):
        X, Y, Z = xyz[i]
        u, v = uv[i]
        A[2 * i, 0:4] = [X, Y, Z, 1.0]
        A[2 * i, 8:11] = [-u * X, -u * Y, -u * Z]
        B[2 * i] = u
        A[2 * i + 1, 4:8] = [X, Y, Z, 1.0]
        A[2 * i + 1, 8:11] = [-v * X, -v * Y, -v * Z]
        B[2 * i + 1] = v
    L, *_ = np.linalg.lstsq(A, B, rcond=None)
    return L


def dlt3d_from_projection_matrix(P: NDArray[np.float64]) -> NDArray[np.float64]:
    """11 DLT parameters from a 3x4 pinhole matrix ``P`` (normalised so P[2,3] = 1)."""
    P = np.asarray(P, dtype=np.float64).reshape(3, 4)
    if abs(P[2, 3]) < 1e-12:
        raise ValueError("P[2,3] is zero: the world origin lies in the camera's focal plane")
    P = P / P[2, 3]
    return np.concatenate([P[0], P[1], P[2, :3]])
