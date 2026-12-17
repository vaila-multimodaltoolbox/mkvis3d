"""Superposed-video export: geometry, timing and blend against synthetic clips."""

from __future__ import annotations

import math
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from browser_support import make_test_clip

from openbiomech.video_compat import probe_video
from openbiomech.video_superpose import (
    Superposition,
    decompose_similarity,
    default_output_path,
    export_superposition,
    superposition_filtergraph,
)

needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe required",
)


def _frame_rgb(path: Path, index: int, size: tuple[int, int]) -> np.ndarray:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-vf",
            f"select=eq(n\\,{index})",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
        ],
        check=True,
        capture_output=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.uint8).reshape(size[1], size[0], 3).astype(float)


def test_decompose_similarity_roundtrip():
    s, th = 1.7, math.radians(25)
    for mirror in (False, True):
        sx = -s if mirror else s
        m = (math.cos(th) * sx, math.sin(th) * sx, -math.sin(th) * s, math.cos(th) * s, 3, 4)
        scale, angle, mirrored = decompose_similarity(m)
        assert scale == pytest.approx(s)
        assert angle == pytest.approx(th)
        assert mirrored is mirror
    with pytest.raises(ValueError, match="similarity"):
        decompose_similarity((2, 0, 0, 1, 0, 0))


def test_spec_validation_and_graph_shape():
    with pytest.raises(ValueError, match="blend"):
        Superposition.from_json({"blend": "multiply"})
    spec = Superposition.from_json({"blend": "wipe", "opacity": 3, "b_offset_s": -0.5})
    assert spec.opacity == 1.0
    graph = superposition_filtergraph(spec, (320, 240), (320, 240), 30.0)
    assert "setpts=PTS-STARTPTS+0.5/TB" in graph
    assert "crop=160:240:0:0" in graph
    assert graph.endswith("[out]")


def test_default_output_path(tmp_path: Path):
    a = tmp_path / "cam1_compress.mp4"
    assert default_output_path(a, a) == tmp_path / "cam1_superposed.mp4"
    assert default_output_path(a, tmp_path / "cam2.mov") == tmp_path / "cam1__cam2_superposed.mp4"


@needs_ffmpeg
def test_same_clip_difference_is_black_and_offset_is_not(tmp_path: Path):
    clip = make_test_clip(tmp_path / "clip.mp4", seconds=1.0, fps=25, size="160x120")
    out = export_superposition(
        clip, clip, Superposition(blend="difference", opacity=1.0), tmp_path / "same.mp4"
    )
    info = probe_video(out)
    assert info["fps"] == pytest.approx(25.0)
    assert (info["width"], info["height"]) == (160, 120)
    assert info["duration"] == pytest.approx(1.0, abs=0.08)
    assert _frame_rgb(out, 10, (160, 120)).mean() < 4.0

    shifted = export_superposition(
        clip,
        clip,
        Superposition(blend="difference", opacity=1.0, b_offset_s=4 / 25),
        tmp_path / "shifted.mp4",
    )
    assert _frame_rgb(shifted, 10, (160, 120)).mean() > 15.0


@needs_ffmpeg
def test_normal_blend_places_scaled_rotated_mirrored_b(tmp_path: Path):
    a = tmp_path / "a.mp4"
    b = tmp_path / "b.mp4"
    for path, color in ((a, "black"), (b, "white")):
        subprocess.run(
            [
                "ffmpeg", "-y", "-v", "error", "-f", "lavfi",
                "-i", f"color=c={color}:s=200x100:r=10:d=0.5",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
            ],
            check=True,
        )  # fmt: skip
    # B (200x100) at half size, rotated 90 deg, mirrored, centred at A (150, 50).
    s, th = 0.5, math.pi / 2
    m = [math.cos(th) * -s, math.sin(th) * -s, -math.sin(th) * s, math.cos(th) * s]
    e = 150 - (m[0] * 100 + m[2] * 50)
    f = 50 - (m[1] * 100 + m[3] * 50)
    matrix = (m[0], m[1], m[2], m[3], e, f)
    spec = Superposition(matrix=matrix, opacity=1.0, blend="normal")
    out = export_superposition(a, b, spec, tmp_path / "placed.mp4")
    rgb = _frame_rgb(out, 2, (200, 100))
    # Rotated B covers x in [125, 175], y in [0, 100]: white there, black elsewhere.
    assert rgb[50, 150].mean() > 200
    assert rgb[10, 140].mean() > 200
    assert rgb[50, 60].mean() < 40
    assert rgb[50, 190].mean() < 40

    half = export_superposition(
        a, b, Superposition(matrix=matrix, opacity=0.5), tmp_path / "half.mp4"
    )
    assert 90 < _frame_rgb(half, 2, (200, 100))[50, 150].mean() < 165


@needs_ffmpeg
@pytest.mark.parametrize("blend", ["wipe", "screen"])
def test_wipe_and_screen_with_b_starting_late(tmp_path: Path, blend: str):
    clip = make_test_clip(tmp_path / "clip.mp4", seconds=1.0, fps=25, size="160x120")
    spec = Superposition(blend=blend, opacity=1.0, wipe=0.5, b_offset_s=-0.4)
    out = export_superposition(clip, clip, spec, tmp_path / f"{blend}.mp4")
    info = probe_video(out)
    assert info["duration"] == pytest.approx(1.0, abs=0.08)
    src = _frame_rgb(clip, 3, (160, 120))
    got = _frame_rgb(out, 3, (160, 120))
    # Before B starts (t < 0.4 s) the output is A alone.
    assert np.abs(got - src).mean() < 6.0
    if blend == "wipe":
        late = _frame_rgb(out, 20, (160, 120))
        a_late = _frame_rgb(clip, 20, (160, 120))
        b_late = _frame_rgb(clip, 10, (160, 120))  # B at t - 0.4 s
        assert np.abs(late[:, :70] - a_late[:, :70]).mean() < 6.0
        assert np.abs(late[:, 90:] - b_late[:, 90:]).mean() < 6.0


@pytest.mark.browser
@needs_ffmpeg
def test_superposition_live_in_chrome(tmp_path: Path):
    """Same clip as A and B in headless Chrome: blend, sync, align, DLT3D, export."""
    import json
    import os
    import socket
    import time
    import urllib.request
    from threading import Thread

    from browser_support import chrome_headless_args, find_chrome

    from openbiomech.biomech_math.dlt import dlt3d_from_projection_matrix, dlt3d_project
    from openbiomech.trial_io import load_trial
    from openbiomech.viewer import create_server, trial_payload

    node, chrome = shutil.which("node"), find_chrome()
    if not node or not chrome:
        pytest.skip("node or chrome not installed")

    root = Path(__file__).resolve().parent.parent
    c3d = root / "data" / "rec3d_20260826_121305_m.c3d"
    make_test_clip(tmp_path / "clip.mp4", seconds=3.0, fps=30, size="320x240")
    trial = load_trial(c3d)

    # Synthetic camera looking at the capture volume; Python is the oracle.
    K = np.array([[900.0, 0, 160], [0, 900.0, 120], [0, 0, 1]])
    R = np.array([[1.0, 0, 0], [0, 0, -1.0], [0, 1.0, 0]])
    centre = np.nanmean(trial.xyz[60], axis=0) + np.array([0.0, -6.0, 0.0])
    P = K @ np.hstack([R, (-R @ centre)[:, None]])
    L = dlt3d_from_projection_matrix(P)
    uv = dlt3d_project(L, trial.xyz[60])
    expect = {
        "frame": 60,
        "dlt": [float(v) for v in L],
        "uv": [None if not np.isfinite(p).all() else [float(p[0]), float(p[1])] for p in uv],
    }
    expect_path = tmp_path / "expect.json"
    expect_path.write_text(json.dumps(expect), encoding="utf-8")

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        cdp_port = s.getsockname()[1]
    proc = subprocess.Popen(
        [chrome, *chrome_headless_args(tmp_path / "chrome", cdp_port), "about:blank"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    server, url = create_server(
        0, initial_payload=trial_payload(trial, c3d.name), source_dir=tmp_path
    )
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
            [node, str(root / "tests" / "superpose_smoke.mjs"), url, str(expect_path)],
            env=dict(os.environ, CDP_PORT=str(cdp_port)),
            capture_output=True,
            text=True,
            timeout=180,
        )
        print(res.stdout)
        assert res.returncode == 0, f"superposition smoke failed:\n{res.stderr}\n{res.stdout}"
        exported = tmp_path / "clip_superposed.mp4"
        assert exported.is_file()
        info = probe_video(exported)
        assert info["fps"] == pytest.approx(30.0)
        assert (info["width"], info["height"]) == (320, 240)
        # Exported with difference blend at offset 0 and identity alignment: ~black.
        assert _frame_rgb(exported, 30, (320, 240)).mean() < 6.0
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


@needs_ffmpeg
def test_register_videos_and_export_endpoint_validation(tmp_path: Path):
    import json
    from http.client import HTTPConnection
    from threading import Thread

    from openbiomech.project_io import read_vaila_project, vaila_project_bytes
    from openbiomech.viewer import create_server

    clip = make_test_clip(tmp_path / "Cam 1.MP4", seconds=0.5, fps=25, size="160x120")
    (tmp_path / "notes.txt").write_text("x")
    server, url = create_server(0)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    conn = HTTPConnection("127.0.0.1", server.server_port, timeout=30)
    headers = {"Authorization": f"Bearer {url.split('#')[1]}", "Content-Type": "application/json"}
    try:
        paths = [str(clip), str(tmp_path / "gone.mp4"), str(tmp_path / "notes.txt")]
        conn.request("POST", "/api/register_videos", json.dumps({"paths": paths}), headers)
        reply = conn.getresponse()
        assert reply.status == 200
        data = json.loads(reply.read())
        assert [v["name"] for v in data["videos"]] == ["Cam 1.MP4"]
        assert data["videos"][0]["fps"] == pytest.approx(25.0)
        assert data["videos"][0]["url"].startswith("/api/video?name=Cam%201.MP4&v=")
        assert data["missing"] == paths[1:]

        bad = {"a_name": "Cam 1.MP4", "b_name": "nope.mp4"}
        conn.request("POST", "/api/export_superposition", json.dumps(bad), headers)
        reply = conn.getresponse()
        assert reply.status == 400
        assert "loaded" in json.loads(reply.read())["error"]

        ok = {"a_name": "Cam 1.MP4", "b_name": "Cam 1.MP4", "blend": "screen", "opacity": 0.4}
        conn.request("POST", "/api/export_superposition", json.dumps(ok), headers)
        reply = conn.getresponse()
        body = json.loads(reply.read())
        assert reply.status == 200, body
        assert body["name"] == "Cam 1_superposed.mp4"
        assert (tmp_path / "Cam 1_superposed.mp4").is_file()

        conn.request("POST", "/api/register_videos", json.dumps({"paths": [str(clip)]}))
        assert conn.getresponse().status == 403  # token required
    finally:
        conn.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)

    # The reference-video block rides in viewer-state.json untouched.
    state = {"referenceVideo": {"sources": [{"name": "Cam 1.MP4", "path": str(clip), "fps": 25}]}}
    trial = {"name": "t.c3d", "labels": [], "xyz": [], "rate_hz": 100}
    project = read_vaila_project(vaila_project_bytes(trial, state, {}))
    assert project.viewer_state["referenceVideo"]["sources"][0]["path"] == str(clip)


@pytest.mark.browser
@needs_ffmpeg
def test_superposition_live_in_firefox(tmp_path: Path):
    """Same check in Firefox over its native WebDriver BiDi endpoint (no geckodriver)."""
    import os
    import socket
    import tempfile
    import time
    from threading import Thread

    from browser_support import find_firefox

    from openbiomech.trial_io import load_trial
    from openbiomech.viewer import create_server, trial_payload

    node, firefox = shutil.which("node"), find_firefox()
    if not node or not firefox:
        pytest.skip("node or firefox not installed")

    root = Path(__file__).resolve().parent.parent
    c3d = root / "data" / "rec3d_20260826_121305_m.c3d"
    media = tmp_path / "media"
    media.mkdir()
    make_test_clip(media / "clip.mp4", seconds=3.0, fps=30, size="320x240")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        bidi_port = s.getsockname()[1]
    # Snap Firefox (Ubuntu) has a private /tmp: keep its profile in the workspace.
    profile = Path(tempfile.mkdtemp(prefix=".browser-ff-", dir=root))
    (profile / "user.js").write_text(
        'user_pref("media.autoplay.default", 0);\n'
        'user_pref("browser.shell.checkDefaultBrowser", false);\n'
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);\n',
        encoding="utf-8",
    )
    proc = subprocess.Popen(
        [
            firefox,
            "-headless",
            "-no-remote",
            "-profile",
            str(profile),
            f"--remote-debugging-port={bidi_port}",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    trial = load_trial(c3d)
    server, url = create_server(0, initial_payload=trial_payload(trial, c3d.name), source_dir=media)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for _ in range(150):
            try:
                with socket.create_connection(("127.0.0.1", bidi_port), timeout=0.5):
                    break
            except OSError:
                time.sleep(0.1)
        else:
            pytest.fail("Firefox BiDi endpoint did not open in time")
        res = subprocess.run(
            [node, str(root / "tests" / "superpose_firefox_bidi.mjs"), str(bidi_port), url],
            env=dict(os.environ),
            capture_output=True,
            text=True,
            timeout=180,
        )
        print(res.stdout)
        assert res.returncode == 0, (
            f"Firefox superposition smoke failed:\n{res.stderr}\n{res.stdout}"
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(profile, ignore_errors=True)
