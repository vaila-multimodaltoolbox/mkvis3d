"""Resample marker trajectories onto a new, uniform frame rate.

Ported and adapted from vailá `vaila/interp_smooth_core.py`:
`build_target_time_grid`, `resample_column` and `apply_antialias_if_needed`.

Two deliberate differences from vailá:

- The target grid is strictly uniform (frame ``k`` at ``k / rate_out``), because
  the viewer and the C3D writer map frame index to time as ``i / rate``. vailá
  forces the last sample onto the source duration, which makes the last step
  shorter.
- Gaps are never bridged. vailá's ``interp1d`` over the finite samples
  interpolates straight across occlusions and holds the end values outside
  them. Here a target sample inside a gap, or outside the recorded span of
  that marker, stays NaN. Gap filling is a separate, explicit step
  (`openbiomech.biomech_math.filtering.gap_fill`).

Downsampling can apply vailá's optional anti-alias low-pass first: a zero-lag
Butterworth (`butterworth_filter`) at ``0.9 x`` the new Nyquist frequency
unless another cutoff is given, run separately on each continuous segment.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from scipy.interpolate import CubicSpline

from openbiomech.biomech_math.filtering import butterworth_filter

RESAMPLE_KINDS = ("linear", "cubic")
_MIN_ANTIALIAS_RUN = 10  # butterworth_filter leaves shorter runs untouched
_EPS = 1e-9


@dataclass
class ResampleResult:
    """Resampled trajectories plus the notes worth showing the user."""

    xyz: np.ndarray
    rate_hz: float
    warnings: list[str] = field(default_factory=list)


def target_frame_count(n_frames: int, rate_in: float, rate_out: float) -> int:
    """Frames on the uniform grid that stay inside the source span ``[0, (n-1)/rate_in]``."""
    if n_frames < 1:
        raise ValueError("need at least one frame to resample")
    if not (np.isfinite(rate_in) and rate_in > 0 and np.isfinite(rate_out) and rate_out > 0):
        raise ValueError("rates must be finite and positive")
    return int(np.floor((n_frames - 1) * rate_out / rate_in + _EPS)) + 1


def valid_runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """Half-open ``[start, stop)`` index ranges where ``mask`` is continuously True."""
    m = np.asarray(mask, dtype=bool)
    if not m.size:
        return []
    edges = np.diff(np.concatenate(([0], m.astype(np.int8), [0])))
    starts = np.flatnonzero(edges == 1)
    stops = np.flatnonzero(edges == -1)
    return list(zip(starts.tolist(), stops.tolist(), strict=True))


def resample_trajectories(
    xyz: np.ndarray,
    rate_in: float,
    rate_out: float,
    *,
    kind: str = "linear",
    antialias: bool = True,
    antialias_cutoff: float | None = None,
) -> ResampleResult:
    """Resample ``(n_frames, n_markers, 3)`` trajectories from ``rate_in`` to ``rate_out``.

    Args:
        xyz: marker positions; a sample with any NaN coordinate is missing.
        rate_in: source sampling rate in Hz.
        rate_out: target sampling rate in Hz.
        kind: ``"linear"`` or ``"cubic"`` (not-a-knot ``CubicSpline`` per
            continuous segment; segments shorter than 4 samples fall back to
            linear).
        antialias: low-pass each segment before downsampling (no effect when
            ``rate_out >= rate_in``).
        antialias_cutoff: cutoff in Hz; default ``0.9 * rate_out / 2``.

    Returns:
        The resampled ``(n_out, n_markers, 3)`` float64 array, ``rate_out``,
        and warnings.
    """
    data = np.asarray(xyz, dtype=np.float64)
    if data.ndim != 3 or data.shape[2] != 3:
        raise ValueError("xyz must have shape (n_frames, n_markers, 3)")
    if kind not in RESAMPLE_KINDS:
        raise ValueError(f"kind must be one of {RESAMPLE_KINDS}, got {kind!r}")
    n_in, n_markers, _ = data.shape
    n_out = target_frame_count(n_in, rate_in, rate_out)
    warnings: list[str] = []
    if abs(rate_out - rate_in) <= _EPS * max(rate_in, rate_out):
        warnings.append("Target rate equals the source rate; data copied unchanged.")
        return ResampleResult(data.copy(), float(rate_out), warnings)

    downsample = rate_out < rate_in
    cutoff = None
    if antialias and downsample:
        cutoff = float(antialias_cutoff) if antialias_cutoff is not None else 0.9 * rate_out / 2.0
        if not 0.0 < cutoff < rate_in / 2.0:
            raise ValueError(
                f"anti-alias cutoff {cutoff:g} Hz must be between 0 and the source "
                f"Nyquist frequency {rate_in / 2.0:g} Hz"
            )
        warnings.append(
            f"Anti-alias Butterworth low-pass at {cutoff:.4g} Hz applied before downsampling "
            f"({rate_in:g} -> {rate_out:g} Hz)."
        )

    # Target samples expressed as fractional source frame indices.
    pos = np.arange(n_out, dtype=np.float64) * (rate_in / rate_out)
    out = np.full((n_out, n_markers, 3), np.nan, dtype=np.float64)
    short_cubic = False
    short_antialias = False
    for m in range(n_markers):
        series = data[:, m, :]
        for start, stop in valid_runs(np.isfinite(series).all(axis=1)):
            inside = (pos >= start - _EPS) & (pos <= stop - 1 + _EPS)
            if not inside.any():
                continue
            seg = series[start:stop]
            if cutoff is not None:
                if len(seg) >= _MIN_ANTIALIAS_RUN:
                    seg = butterworth_filter(seg, rate_in, cutoff=cutoff, order=4)
                else:
                    short_antialias = True
            p = np.clip(pos[inside], start, stop - 1)
            idx = np.arange(start, stop, dtype=np.float64)
            if len(seg) == 1:
                out[inside, m, :] = seg[0]
            elif kind == "cubic" and len(seg) >= 4:
                out[inside, m, :] = CubicSpline(idx, seg, axis=0)(p)
            else:
                short_cubic |= kind == "cubic"
                for j in range(3):
                    out[inside, m, j] = np.interp(p, idx, seg[:, j])
    if short_cubic:
        warnings.append("Segments shorter than 4 samples were interpolated linearly.")
    if short_antialias:
        warnings.append(
            f"Segments shorter than {_MIN_ANTIALIAS_RUN} samples were not low-pass filtered."
        )
    return ResampleResult(out, float(rate_out), warnings)
