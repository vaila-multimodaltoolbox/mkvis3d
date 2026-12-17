"""Deterministic tests for openbiomech.biomech_math.resample (synthetic ground truth)."""

from __future__ import annotations

import numpy as np
import pytest

from openbiomech.biomech_math.resample import (
    resample_trajectories,
    target_frame_count,
    valid_runs,
)


def _sine_trial(rate: float, seconds: float, freq: float = 1.5) -> np.ndarray:
    n = int(round(seconds * rate)) + 1
    t = np.arange(n) / rate
    xyz = np.zeros((n, 2, 3))
    xyz[:, 0, 0] = np.sin(2 * np.pi * freq * t)
    xyz[:, 0, 1] = 0.5 * t
    xyz[:, 0, 2] = 1.0
    xyz[:, 1] = xyz[:, 0] + [0.1, 0.0, 0.0]
    return xyz


def test_target_frame_count_stays_inside_source_span():
    assert target_frame_count(201, 100.0, 60.0) == 121  # 2.00 s -> 0..120 at 60 Hz
    assert target_frame_count(200, 100.0, 60.0) == 120  # 1.99 s -> last 60 Hz frame at 1.9833 s
    assert target_frame_count(1, 100.0, 30.0) == 1
    with pytest.raises(ValueError):
        target_frame_count(10, 0.0, 30.0)


def test_valid_runs():
    assert valid_runs(np.array([1, 1, 0, 0, 1, 0, 1, 1, 1], bool)) == [(0, 2), (4, 5), (6, 9)]
    assert valid_runs(np.zeros(3, bool)) == []


@pytest.mark.parametrize("kind,tol", [("linear", 2e-3), ("cubic", 1e-6)])
def test_upsample_matches_analytic_signal(kind, tol):
    src = _sine_trial(100.0, 2.0)
    res = resample_trajectories(src, 100.0, 240.0, kind=kind)
    t = np.arange(res.xyz.shape[0]) / 240.0
    assert res.rate_hz == 240.0
    assert res.xyz.shape == (481, 2, 3)
    assert res.xyz.dtype == np.float64
    np.testing.assert_allclose(res.xyz[:, 0, 0], np.sin(2 * np.pi * 1.5 * t), atol=tol)
    np.testing.assert_allclose(res.xyz[:, 0, 1], 0.5 * t, atol=1e-12)
    np.testing.assert_allclose(res.xyz[:, 1] - res.xyz[:, 0], [[0.1, 0, 0]] * 481, atol=1e-12)


def test_downsample_with_antialias_keeps_slow_signal_and_removes_fast_one():
    rate_in, rate_out = 200.0, 50.0
    n = 401
    t = np.arange(n) / rate_in
    slow = np.sin(2 * np.pi * 1.0 * t)
    fast = 0.5 * np.sin(2 * np.pi * 40.0 * t)  # above the 25 Hz target Nyquist: would alias
    xyz = np.zeros((n, 1, 3))
    xyz[:, 0, 0] = slow + fast
    res = resample_trajectories(xyz, rate_in, rate_out, antialias=True)
    t_out = np.arange(res.xyz.shape[0]) / rate_out
    core = slice(10, -10)  # leave the filter's edge transients out
    err = res.xyz[core, 0, 0] - np.sin(2 * np.pi * 1.0 * t_out)[core]
    assert np.max(np.abs(err)) < 0.05
    plain = resample_trajectories(xyz, rate_in, rate_out, antialias=False)
    assert np.max(np.abs(plain.xyz[core, 0, 0] - np.sin(2 * np.pi * t_out)[core])) > 0.3
    assert any("Anti-alias" in w for w in res.warnings)


def test_gaps_stay_nan_and_are_never_bridged():
    src = _sine_trial(100.0, 1.0)
    src[30:50, 0, :] = np.nan  # 0.30-0.49 s missing for marker 0
    res = resample_trajectories(src, 100.0, 60.0)
    t = np.arange(res.xyz.shape[0]) / 60.0
    in_gap = (t > 0.29 + 1e-9) & (t < 0.50 - 1e-9)
    assert np.isnan(res.xyz[in_gap, 0]).all()
    assert np.isfinite(res.xyz[~in_gap, 0]).all()
    assert np.isfinite(res.xyz[:, 1]).all()  # the other marker is untouched by the gap


def test_marker_missing_everywhere_and_single_sample_runs():
    src = np.full((11, 2, 3), np.nan)
    src[5, 0] = [1.0, 2.0, 3.0]  # one isolated sample at t = 0.05 s
    res = resample_trajectories(src, 100.0, 20.0, antialias=False)  # grid 0, 0.05, 0.10
    np.testing.assert_allclose(res.xyz[1, 0], [1.0, 2.0, 3.0])
    assert np.isnan(res.xyz[[0, 2], 0]).all()
    assert np.isnan(res.xyz[:, 1]).all()


def test_same_rate_copies_and_rejects_bad_input():
    src = _sine_trial(100.0, 0.5)
    res = resample_trajectories(src, 100.0, 100.0)
    np.testing.assert_array_equal(res.xyz, src)
    assert res.xyz is not src
    with pytest.raises(ValueError):
        resample_trajectories(src, 100.0, 50.0, kind="quintic")
    with pytest.raises(ValueError):
        resample_trajectories(src[:, :, :2], 100.0, 50.0)
    with pytest.raises(ValueError):
        resample_trajectories(src, 100.0, 50.0, antialias_cutoff=80.0)
