"""Velocity and acceleration of one marker, per component, 3D and per plane.

Two methods, both gap-safe (a missing sample never contributes, and results are
NaN at a missing frame and wherever a stencil touches one):

- ``"central"`` (default): finite differences of the recorded samples.
  ``v[i] = (p[i+1] - p[i-1]) / 2dt`` (one-sided at the two ends) and
  ``a[i] = (p[i+1] - 2 p[i] + p[i-1]) / dt^2`` (NaN at the two ends). No smoothing,
  so noisy data gives noisy acceleration; filter first (or use the spline).
- ``"spline"``: GCV smoothing spline per coordinate, differentiated analytically
  (`openbiomech.biomech_math.splines.smooth_derivatives`). The spline bridges
  gaps internally, so samples that were missing in the input are masked back to NaN.

The viewer computes the ``"central"`` method client-side with the same stencils;
`tests/test_derivatives.py` and the browser smoke pin the two together.
"""

from __future__ import annotations

import numpy as np

from openbiomech.biomech_math.splines import smooth_derivatives

DERIVATIVE_METHODS = ("central", "spline")
PLANES = {"xy": (0, 1), "xz": (0, 2), "yz": (1, 2)}


def central_derivatives(xyz: np.ndarray, sample_rate: float) -> tuple[np.ndarray, np.ndarray]:
    """Velocity and acceleration ``(n, 3)`` by central differences; NaN near gaps."""
    p = np.asarray(xyz, dtype=np.float64)
    n = p.shape[0]
    dt = 1.0 / sample_rate
    ok = np.isfinite(p).all(axis=1)
    vel = np.full_like(p, np.nan)
    acc = np.full_like(p, np.nan)
    if n >= 3:
        both = ok[:-2] & ok[2:] & ok[1:-1]  # a frame with no sample has no velocity
        vel[1:-1][both] = (p[2:] - p[:-2])[both] / (2 * dt)
        acc[1:-1][both] = (p[2:] - 2 * p[1:-1] + p[:-2])[both] / dt**2
    if n >= 2:
        if ok[0] and ok[1]:
            vel[0] = (p[1] - p[0]) / dt
        if ok[-1] and ok[-2]:
            vel[-1] = (p[-1] - p[-2]) / dt
    return vel, acc


def marker_derivatives(
    xyz: np.ndarray,
    sample_rate: float,
    *,
    method: str = "central",
    lam: float | None = None,
) -> dict[str, np.ndarray]:
    """Named ``(n,)`` columns: position, velocity, acceleration, magnitudes, planes.

    Keys: ``x y z``, ``vx vy vz v3d vxy vxz vyz``, ``ax ay az a3d axy axz ayz``
    (``vxy`` is the speed in the XY plane, and so on). Units follow the input
    (metres in the viewer: m/s and m/s^2).
    """
    if method not in DERIVATIVE_METHODS:
        raise ValueError(f"method must be one of {DERIVATIVE_METHODS}, got {method!r}")
    if not np.isfinite(sample_rate) or sample_rate <= 0:
        raise ValueError("sample_rate must be finite and positive")
    p = np.asarray(xyz, dtype=np.float64)
    if p.ndim != 2 or p.shape[1] != 3:
        raise ValueError("xyz must have shape (n_frames, 3)")
    if method == "spline":
        _, vel, acc = smooth_derivatives(p, sample_rate, lam=lam, max_order=2)
        missing = ~np.isfinite(p).all(axis=1)
        vel[missing] = np.nan
        acc[missing] = np.nan
    else:
        vel, acc = central_derivatives(p, sample_rate)

    out: dict[str, np.ndarray] = {}
    for i, axis in enumerate("xyz"):
        out[axis] = p[:, i]
        out[f"v{axis}"] = vel[:, i]
        out[f"a{axis}"] = acc[:, i]
    for prefix, arr in (("v", vel), ("a", acc)):
        out[f"{prefix}3d"] = np.linalg.norm(arr, axis=1)
        for plane, (i, j) in PLANES.items():
            out[f"{prefix}{plane}"] = np.hypot(arr[:, i], arr[:, j])
    return out
