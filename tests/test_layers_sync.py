"""Layer time sync: the resampling endpoint and a live Chrome run of the layer controls."""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread

import numpy as np
import pytest

from openbiomech.marker_trial import MarkerTrial
from openbiomech.trial_io import load_trial
from openbiomech.viewer import create_server, resample_trial_payload, trial_payload

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browser_support import chrome_headless_args, find_chrome  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "data" / "rec3d_20260826_121305_m.c3d"


def _half_rate(trial: MarkerTrial) -> MarkerTrial:
    xyz = trial.xyz[::2]
    return MarkerTrial(
        labels=trial.labels,
        rate_hz=trial.rate_hz / 2,
        xyz=xyz,
        residuals=np.where(np.isfinite(xyz).all(axis=2), 0.0, np.nan),
    )


def test_resample_trial_payload_doubles_rate_and_renames():
    trial = load_trial(GOLDEN)
    half = trial_payload(_half_rate(trial), "half.c3d")
    out = resample_trial_payload({"trial": half, "rate_hz": trial.rate_hz})
    payload = out["trial"]
    assert payload["name"] == "half_100hz.c3d"
    assert payload["rate_hz"] == trial.rate_hz
    xyz = np.array(payload["xyz"], dtype=np.float64)
    assert xyz.shape == trial.xyz.shape
    # Even frames are the original samples; odd ones are linear midpoints.
    np.testing.assert_allclose(xyz[::2], trial.xyz[::2], atol=1e-12, equal_nan=True)
    mid = 0.5 * (trial.xyz[0:-2:2] + trial.xyz[2::2])
    np.testing.assert_allclose(xyz[1:-1:2], mid, atol=1e-12, equal_nan=True)
    assert out["source_rate_hz"] == trial.rate_hz / 2
    assert "analog" not in payload


def test_resample_endpoint_validates_input():
    trial = load_trial(GOLDEN)
    half = trial_payload(_half_rate(trial), "half.c3d")
    half["force_plates"] = [{"id": 1}]
    server, url = create_server(0)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    conn = HTTPConnection("127.0.0.1", server.server_port, timeout=60)
    headers = {"Authorization": f"Bearer {url.split('#')[1]}", "Content-Type": "application/json"}
    try:
        body = json.dumps({"trial": half, "rate_hz": 100.0, "kind": "cubic"})
        conn.request("POST", "/api/resample_trial", body, headers)
        reply = conn.getresponse()
        data = json.loads(reply.read())
        assert reply.status == 200, data
        assert len(data["trial"]["xyz"]) == trial.xyz.shape[0]
        assert any("markers only" in w for w in data["warnings"])

        for bad in (
            {"trial": half, "rate_hz": 0},
            {"trial": half, "rate_hz": 100.0, "kind": "quintic"},
            {"rate_hz": 100.0},
        ):
            conn.request("POST", "/api/resample_trial", json.dumps(bad), headers)
            reply = conn.getresponse()
            assert reply.status == 400
            assert json.loads(reply.read())["error"]

        # No session token: refused (small body, since the server will not read it).
        anon = HTTPConnection("127.0.0.1", server.server_port, timeout=30)
        anon.request("POST", "/api/resample_trial", "{}", {"Content-Type": "application/json"})
        reply = anon.getresponse()
        reply.read()
        anon.close()
        assert reply.status in (401, 403)
    finally:
        conn.close()
        server.shutdown()
        server.server_close()


def test_layer_sync_live_in_chrome(tmp_path: Path):
    """Offset, In/Out, align starts, active switch, resample, playback window, .vaila."""
    node, chrome = shutil.which("node"), find_chrome()
    if not node or not chrome:
        pytest.skip("node or chrome not installed")
    trial = load_trial(GOLDEN)
    layer_path = tmp_path / "layer.json"
    layer_path.write_text(json.dumps(trial_payload(_half_rate(trial), "half.c3d")), "utf-8")

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        cdp_port = s.getsockname()[1]
    proc = subprocess.Popen(
        [chrome, *chrome_headless_args(tmp_path / "chrome", cdp_port), "about:blank"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    server, url = create_server(0, initial_payload=trial_payload(trial, GOLDEN.name))
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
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
            [node, str(ROOT / "tests" / "layers_sync_smoke.mjs"), url, str(layer_path)],
            env=dict(os.environ, CDP_PORT=str(cdp_port)),
            capture_output=True,
            text=True,
            timeout=180,
        )
        print(res.stdout)
        assert res.returncode == 0, f"layer sync smoke failed:\n{res.stderr}\n{res.stdout}"
    finally:
        server.shutdown()
        server.server_close()
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
