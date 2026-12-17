"""Marker derivatives against analytic ground truth (synthetic)."""

from __future__ import annotations

import numpy as np
import pytest

from openbiomech.biomech_math.derivatives import marker_derivatives

RATE = 200.0


def _trajectory(seconds: float = 2.0) -> tuple[np.ndarray, np.ndarray]:
    t = np.arange(int(seconds * RATE) + 1) / RATE
    xyz = np.stack([np.sin(2 * t), 0.5 * t**2, 3.0 + 0.0 * t], axis=1)
    return t, xyz


def test_central_matches_analytic_velocity_and_acceleration():
    t, xyz = _trajectory()
    d = marker_derivatives(xyz, RATE)
    inner = slice(1, -1)
    np.testing.assert_allclose(d["vx"][inner], 2 * np.cos(2 * t)[inner], atol=2e-4)
    np.testing.assert_allclose(d["vy"][inner], t[inner], atol=1e-9)
    np.testing.assert_allclose(d["vz"], 0.0, atol=1e-12)
    np.testing.assert_allclose(d["ay"][inner], 1.0, atol=1e-6)
    np.testing.assert_allclose(d["ax"][inner], -4 * np.sin(2 * t)[inner], atol=2e-3)
    assert np.isnan(d["ax"][[0, -1]]).all()
    assert np.isfinite(d["vx"][[0, -1]]).all()  # one-sided at the ends


def test_planes_and_3d_are_hypot_of_components():
    _, xyz = _trajectory()
    d = marker_derivatives(xyz, RATE)
    np.testing.assert_allclose(d["vxy"], np.hypot(d["vx"], d["vy"]))
    np.testing.assert_allclose(d["vxz"], np.hypot(d["vx"], d["vz"]))
    np.testing.assert_allclose(d["vyz"], np.hypot(d["vy"], d["vz"]))
    np.testing.assert_allclose(d["a3d"], np.sqrt(d["ax"] ** 2 + d["ay"] ** 2 + d["az"] ** 2))
    np.testing.assert_allclose(d["axy"], np.hypot(d["ax"], d["ay"]))


def test_gaps_are_never_bridged():
    _, xyz = _trajectory()
    xyz[100:105] = np.nan
    for method in ("central", "spline"):
        d = marker_derivatives(xyz, RATE, method=method)
        assert np.isnan(d["v3d"][100:105]).all(), method
        assert np.isnan(d["a3d"][100:105]).all(), method
    c = marker_derivatives(xyz, RATE)
    assert np.isnan(c["vx"][[99, 105]]).all()  # stencil touches the gap
    assert np.isnan(c["ax"][[99, 100, 104, 105]]).all()
    assert np.isfinite(c["vx"][[98, 106]]).all()


def test_spline_recovers_derivatives_of_noisy_data():
    t, xyz = _trajectory(4.0)
    rng = np.random.default_rng(7)
    noisy = xyz + rng.normal(0, 2e-3, xyz.shape)
    central = marker_derivatives(noisy, RATE)
    spline = marker_derivatives(noisy, RATE, method="spline")
    core = slice(40, -40)
    err_c = np.abs(central["ay"][core] - 1.0).mean()
    err_s = np.abs(spline["ay"][core] - 1.0).mean()
    assert err_s < err_c / 5
    np.testing.assert_allclose(spline["vx"][core], 2 * np.cos(2 * t)[core], atol=0.05)


def test_validation():
    _, xyz = _trajectory(0.2)
    with pytest.raises(ValueError):
        marker_derivatives(xyz, RATE, method="cubic")
    with pytest.raises(ValueError):
        marker_derivatives(xyz, 0.0)
    with pytest.raises(ValueError):
        marker_derivatives(xyz[:, :2], RATE)
    tiny = marker_derivatives(xyz[:2], RATE)
    assert np.isnan(tiny["ax"]).all()


def test_endpoint_returns_columns_and_rejects_bad_input():
    import json
    from http.client import HTTPConnection
    from threading import Thread

    from openbiomech.viewer import create_server

    _, xyz = _trajectory(0.5)
    rows = [[None, None, None] if i == 20 else list(map(float, p)) for i, p in enumerate(xyz)]
    server, url = create_server(0)
    Thread(target=server.serve_forever, daemon=True).start()
    conn = HTTPConnection("127.0.0.1", server.server_port, timeout=30)
    headers = {"Authorization": f"Bearer {url.split('#')[1]}", "Content-Type": "application/json"}
    try:
        for method in ("central", "spline"):
            body = {"xyz": rows, "rate_hz": RATE, "method": method}
            conn.request("POST", "/api/analyze/marker_derivatives", json.dumps(body), headers)
            reply = conn.getresponse()
            data = json.loads(reply.read())
            assert reply.status == 200, data
            cols = data["columns"]
            assert len(cols["v3d"]) == len(rows)
            assert cols["vx"][20] is None
            assert cols["axy"][50] is not None
        for bad in ({"xyz": rows, "rate_hz": 0}, {"xyz": rows, "rate_hz": RATE, "method": "x"}, []):
            conn.request("POST", "/api/analyze/marker_derivatives", json.dumps(bad), headers)
            reply = conn.getresponse()
            reply.read()
            assert reply.status == 400
    finally:
        conn.close()
        server.shutdown()
        server.server_close()


def test_derivatives_live_in_chrome(tmp_path):
    """Plot modes, chips, spline endpoint, CSV exports and session state against Python."""
    import json
    import os
    import shutil
    import socket
    import subprocess
    import sys
    import time
    import urllib.request
    from pathlib import Path
    from threading import Thread

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from browser_support import chrome_headless_args, find_chrome

    from openbiomech.trial_io import load_trial
    from openbiomech.viewer import create_server, trial_payload

    node, chrome = shutil.which("node"), find_chrome()
    if not node or not chrome:
        pytest.skip("node or chrome not installed")
    root = Path(__file__).resolve().parent.parent
    c3d = root / "data" / "rec3d_20260826_121305_m.c3d"
    trial = load_trial(c3d)
    marker = 5
    series = np.asarray(trial.xyz[:, marker, :], dtype=np.float64)
    series[200:204] = np.nan  # an occlusion, to pin NaN handling in both implementations

    def column_lists(method: str) -> dict:
        cols = marker_derivatives(series, trial.rate_hz, method=method)
        return {
            k: [None if not np.isfinite(v) else float(v) for v in col] for k, col in cols.items()
        }

    oracle = {
        "marker": marker,
        "central": column_lists("central"),
        "spline": column_lists("spline"),
    }
    oracle_path = tmp_path / "oracle.json"
    oracle_path.write_text(json.dumps(oracle), encoding="utf-8")
    payload = trial_payload(trial, c3d.name)
    payload["xyz"][200:204] = [
        [[None, None, None] if i == marker else p for i, p in enumerate(f)]
        for f in payload["xyz"][200:204]
    ]

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        cdp_port = s.getsockname()[1]
    proc = subprocess.Popen(
        [chrome, *chrome_headless_args(tmp_path / "chrome", cdp_port), "about:blank"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    server, url = create_server(0, initial_payload=payload)
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        for _ in range(100):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1):
                    break
            except OSError:
                time.sleep(0.1)
        else:
            pytest.fail("Chrome CDP did not become ready in time")
        res = subprocess.run(
            [node, str(root / "tests" / "derivatives_smoke.mjs"), url, str(oracle_path)],
            env=dict(os.environ, CDP_PORT=str(cdp_port)),
            capture_output=True,
            text=True,
            timeout=180,
        )
        print(res.stdout)
        assert res.returncode == 0, f"derivatives smoke failed:\n{res.stderr}\n{res.stdout}"
    finally:
        server.shutdown()
        server.server_close()
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
