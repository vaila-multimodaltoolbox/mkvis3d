"""DLT3D/DLT2D read, calibrate and project against a synthetic pinhole camera."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from numpy.testing import assert_allclose

from openbiomech.biomech_math.dlt import (
    dlt2d_project,
    dlt3d_calibrate,
    dlt3d_from_projection_matrix,
    dlt3d_project,
    read_dlt_file,
)


def _camera() -> np.ndarray:
    """1920x1080 camera 4 m from the origin, yawed 20 deg and pitched down 10 deg."""
    f = 1400.0
    K = np.array([[f, 0.0, 960.0], [0.0, f, 540.0], [0.0, 0.0, 1.0]])
    yaw, pitch = np.radians(20.0), np.radians(-10.0)
    Ry = np.array([[np.cos(yaw), 0, np.sin(yaw)], [0, 1, 0], [-np.sin(yaw), 0, np.cos(yaw)]])
    Rx = np.array(
        [[1, 0, 0], [0, np.cos(pitch), -np.sin(pitch)], [0, np.sin(pitch), np.cos(pitch)]]
    )
    # World Z up -> camera looking along +Y, image v down.
    world_to_cam = np.array([[1.0, 0, 0], [0, 0, -1.0], [0, 1.0, 0]])
    R = Rx @ Ry @ world_to_cam
    C = np.array([0.5, -4.0, 1.2])  # camera centre in world (m)
    t = -R @ C
    return K @ np.hstack([R, t[:, None]])


def _pinhole(P: np.ndarray, xyz: np.ndarray) -> np.ndarray:
    h = np.hstack([xyz, np.ones((len(xyz), 1))]) @ P.T
    return h[:, :2] / h[:, 2:3]


def _cloud() -> np.ndarray:
    rng = np.random.default_rng(7)
    return rng.uniform([-1.0, -1.0, 0.0], [1.0, 1.0, 1.9], size=(40, 3))


def test_dlt3d_projection_matches_pinhole_camera():
    P = _camera()
    L = dlt3d_from_projection_matrix(P)
    xyz = _cloud()
    assert_allclose(dlt3d_project(L, xyz), _pinhole(P, xyz), atol=1e-9)


def test_dlt3d_calibration_recovers_parameters():
    P = _camera()
    L_true = dlt3d_from_projection_matrix(P)
    xyz = _cloud()
    L = dlt3d_calibrate(xyz, _pinhole(P, xyz))
    assert_allclose(L, L_true, rtol=1e-7, atol=1e-9)


def test_dlt3d_project_keeps_frame_axes_and_nan():
    L = dlt3d_from_projection_matrix(_camera())
    pts = np.full((5, 2, 3), 0.3)
    pts[1, 0] = np.nan
    uv = dlt3d_project(L, pts)
    assert uv.shape == (5, 2, 2)
    assert np.isnan(uv[1, 0]).all()
    assert np.isfinite(uv[0]).all()


def test_dlt2d_projects_floor_points_like_dlt3d_at_z0():
    P = _camera()
    L3 = dlt3d_from_projection_matrix(P)
    L2 = np.array([L3[0], L3[1], L3[3], L3[4], L3[5], L3[7], L3[8], L3[9]])
    xy = _cloud()[:, :2]
    floor = np.hstack([xy, np.zeros((len(xy), 1))])
    assert_allclose(dlt2d_project(L2, xy), dlt3d_project(L3, floor), atol=1e-9)


def test_read_vaila_dlt_files(tmp_path: Path):
    L = dlt3d_from_projection_matrix(_camera())
    path = tmp_path / "cam.dlt3d"
    header = "frame," + ",".join(f"dlt_param_{i}" for i in range(1, 12))
    path.write_text(f"{header}\n0,{','.join(repr(float(v)) for v in L)}\n", encoding="utf-8")
    frames, params = read_dlt_file(path)
    assert frames.tolist() == [0]
    assert_allclose(params[0], L)

    bare = tmp_path / "bare.dlt3d"
    bare.write_text("\n".join(repr(float(v)) for v in L) + "\n", encoding="utf-8")
    assert_allclose(read_dlt_file(bare)[1][0], L)

    plane = tmp_path / "floor.dlt2d"
    plane.write_text(
        "frame," + ",".join(f"dlt_param_{i}" for i in range(1, 9)) + "\n0,1,2,3,4,5,6,7,8\n",
        encoding="utf-8",
    )
    assert read_dlt_file(plane)[1].shape == (1, 8)

    bad = tmp_path / "bad.dlt3d"
    bad.write_text("1,2,3\n", encoding="utf-8")
    with pytest.raises(ValueError, match="11"):
        read_dlt_file(bad)
