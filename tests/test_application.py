"""Application tests: physical units, file commands and the local upload path."""

import json
import re
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread

import ezc3d
import numpy as np
import pandas as pd
import pytest
from numpy.testing import assert_allclose

from openbiomech.c3d_io import write_c3d
from openbiomech.cli import main
from openbiomech.marker_trial import MarkerTrial
from openbiomech.project_io import read_vaila_project
from openbiomech.trial_io import load_trial
from openbiomech.video_compat import pick_local_video_path, pick_save_path
from openbiomech.viewer import create_server, render_viewer, trial_payload


@pytest.mark.parametrize("units,scale", [("mm", 0.001), ("cm", 0.01), ("m", 1.0)])
def test_c3d_public_loader_normalizes_units(tmp_path, units, scale):
    c = ezc3d.c3d()
    c.add_parameter("POINT", "RATE", [100.0])
    c.add_parameter("POINT", "LABELS", ["p1", "p2"])
    c.add_parameter("POINT", "UNITS", [units])
    xyz = np.array(
        [[[0.0, 0.0, 0.0], [100.0, 200.0, 300.0]], [[1.0, 2.0, 3.0], [99.0, 198.0, 297.0]]]
    )
    c["data"]["points"] = np.concatenate([xyz.transpose(2, 1, 0), np.ones((1, 2, 2))])
    path = tmp_path / "units.c3d"
    c.write(str(path))
    assert_allclose(load_trial(path).xyz, xyz * scale)


def test_csv_units_rate_and_missing_columns(tmp_path, capsys):
    path = tmp_path / "markers.csv"
    path.write_text("frame,p1_x,p1_y,p1_z,p2_x,p2_y,p2_z\n0,0,0,0,300,400,0\n")
    trial = load_trial(path, rate_hz=240, units="mm")
    assert trial.rate_hz == 240
    assert_allclose(trial.xyz[0, 1], [0.3, 0.4, 0])
    assert main(["segment", str(path), "p1", "p2", "--rate", "240", "--units", "mm"]) == 0
    assert "0.5000 m" in capsys.readouterr().out
    path.write_text("frame,p1_x\n0,1\n")
    assert main(["info", str(path)]) == 1
    assert "missing coordinate columns" in capsys.readouterr().err
    with pytest.raises(ValueError, match="positive"):
        load_trial(path, rate_hz=0)


def test_dynamics_cli_round_trip_and_static_expected_loads(tmp_path):
    demo, output = tmp_path / "trial.json", tmp_path / "loads.csv"
    assert main(["demo", "--output", str(demo)]) == 0
    assert main(["dynamics", str(demo), "--output", str(output)]) == 0
    table = pd.read_csv(output)
    assert len(table) == 40
    for name, mass_below in [("foot", 1), ("shank", 4), ("thigh", 11), ("pelvis", 20)]:
        rows = table[table.segment == name]
        assert len(rows) == 10
        assert_allclose(rows.Fz_N, (mass_below - 20) * 9.80665, atol=1e-12)
        assert_allclose(rows[["Fx_N", "Fy_N", "Mx_Nm", "My_Nm", "Mz_Nm"]], 0, atol=1e-12)
        assert_allclose(rows.time_s, np.arange(10) / 100)


def test_invalid_dynamics_does_not_create_output_or_overwrite_input(tmp_path, capsys):
    path, output = tmp_path / "bad.json", tmp_path / "out.csv"
    path.write_text('{"schema_version": 1, "units": "mm"}')
    original = path.read_bytes()
    assert main(["dynamics", str(path), "-o", str(output)]) == 1
    assert "units='SI'" in capsys.readouterr().err
    assert not output.exists()
    assert main(["dynamics", str(path), "-o", str(path)]) == 1
    assert path.read_bytes() == original


def test_viewer_preserves_gaps_and_escapes_user_labels():
    label = "</script><script>throw new Error('injected')</script>"
    trial = MarkerTrial(
        (label,), 100, np.array([[[0, 1, 2]], [[np.nan, np.nan, np.nan]]]), np.zeros((2, 1))
    )
    payload = trial_payload(trial, label)
    html = render_viewer(payload)
    data = re.search(r'<script type="application/json" id="trial-data">(.*?)</script>', html, re.S)
    assert data is not None
    assert label not in data[1]
    recovered = json.loads(data[1])
    assert recovered["trial"]["labels"] == [label]
    assert recovered["trial"]["xyz"][1][0] == [None, None, None]
    assert "__VIEWER_SCRIPT__" not in html


def test_viewer_header_shows_package_version():
    from openbiomech import __version__

    html = render_viewer()
    assert "__APP_VERSION__" not in html
    assert 'id="app-version"' in html
    assert f">v{__version__}<" in html
    assert f"<title>mkvis3d v{__version__}" in html
    assert __version__ == "0.0.5"


def test_gui_rejects_client_local_path_and_unauthed_example(tmp_path):
    """Hardening: no host-path uploads; sample/example GETs need the session token."""
    server, url = create_server(0)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    token = url.split("#")[1]
    try:
        connection.request("GET", "/api/example?name=pilot0102_squat03.c3d")
        denied = connection.getresponse()
        assert denied.status == 403
        denied.read()

        connection.request(
            "GET",
            "/api/example?name=pilot0102_squat03.c3d",
            headers={"Authorization": f"Bearer {token}"},
        )
        ok = connection.getresponse()
        assert ok.status == 200
        assert json.loads(ok.read())["name"] == "pilot0102_squat03.c3d"

        fake = tmp_path / "clip.mp4"
        fake.write_bytes(b"not-a-real-video")
        connection.request(
            "POST",
            f"/api/transcode_upload?name=clip.mp4&local_path={fake}",
            body=b"not-a-real-video",
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/octet-stream",
            },
        )
        blocked = connection.getresponse()
        assert blocked.status == 400
        assert "local_path" in json.loads(blocked.read())["error"]
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_view_cli_exports_golden_trial(tmp_path):
    fixture = Path(__file__).parent.parent / "data/rec3d_20260826_121305_m.c3d"
    output = tmp_path / "motion.html"
    assert main(["view", str(fixture), "--output", str(output)]) == 0
    data = re.search(r'id="trial-data">(.*?)</script>', output.read_text(), re.S)
    assert data is not None
    payload = json.loads(data[1])
    assert not payload["server"]
    assert len(payload["trial"]["xyz"]) == 631
    assert len(payload["trial"]["labels"]) == 70


def test_local_gui_upload_matches_cli_and_rejects_missing_token(tmp_path):
    server, url = create_server()
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    body = b"frame,p1_x,p1_y,p1_z\n0,1000,2000,3000\n"
    try:
        connection.request("GET", "/")
        response = connection.getresponse()
        assert response.status == 200
        assert b"mkvis3d" in response.read()
        connection.request("POST", "/api/trial?name=trial.csv", body=body)
        response = connection.getresponse()
        assert response.status == 403
        response.read()
        connection.request(
            "POST",
            "/api/trial?name=trial.csv&units=mm&rate=240",
            body=body,
            headers={"Authorization": f"Bearer {url.split('#')[1]}"},
        )
        response = connection.getresponse()
        assert response.status == 200
        payload = json.loads(response.read())
        path = tmp_path / "trial.csv"
        path.write_bytes(body)
        assert payload == trial_payload(load_trial(path, rate_hz=240, units="mm"), "trial.csv")
        connection.request(
            "POST",
            "/api/trial?name=bad.c3d",
            body=b"broken",
            headers={"Authorization": f"Bearer {url.split('#')[1]}"},
        )
        response = connection.getresponse()
        assert response.status == 400
        assert "error" in json.loads(response.read())

        # Test favicon.ico
        connection.request("GET", "/favicon.ico")
        response = connection.getresponse()
        assert response.status == 200
        assert b"PNG" in response.read() or len(response.read()) > 0

        # Test /api/current_trial (requires session Bearer)
        connection.request("GET", "/api/current_trial")
        response = connection.getresponse()
        assert response.status == 403
        response.read()
        connection.request(
            "GET",
            "/api/current_trial",
            headers={"Authorization": f"Bearer {url.split('#')[1]}"},
        )
        response = connection.getresponse()
        assert response.status == 200
        current_data = json.loads(response.read())
        assert current_data["name"] == "trial.csv"

        # Export the browser-edited state as C3D, including the modified FPS.
        current_data["rate_hz"] = 120.0
        current_data["xyz"][0][0] = [1.25, 2.5, 3.75]
        edited_body = json.dumps(current_data).encode()
        connection.request(
            "POST",
            "/api/export/c3d",
            body=edited_body,
            headers={
                "Authorization": f"Bearer {url.split('#')[1]}",
                "Content-Type": "application/json",
            },
        )
        response = connection.getresponse()
        assert response.status == 200
        edited_path = tmp_path / "edited.c3d"
        edited_path.write_bytes(response.read())
        edited_trial = load_trial(edited_path)
        assert edited_trial.rate_hz == 120.0
        assert_allclose(edited_trial.xyz[0, 0], [1.25, 2.5, 3.75])

        # Test /api/skeleton_templates
        connection.request("GET", "/api/skeleton_templates")
        response = connection.getresponse()
        assert response.status == 200
        templates_data = json.loads(response.read())
        assert "templates" in templates_data
        template_ids = [t["id"] for t in templates_data["templates"]]
        assert "sam3dinov3_mhr70" in template_ids

        # Test /api/skeleton_template?name=sam3dinov3_mhr70
        connection.request("GET", "/api/skeleton_template?name=sam3dinov3_mhr70")
        response = connection.getresponse()
        assert response.status == 200
        sam_data = json.loads(response.read())
        assert sam_data["num_keypoints"] == 70
        assert len(sam_data["connections"]) == 88

        # Test GET / retains active trial on reload/reflash
        connection.request("GET", "/")
        response = connection.getresponse()
        assert response.status == 200
        html_content = response.read().decode("utf-8")
        assert "trial.csv" in html_content
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_gui_shutdown_requires_session_token_and_stops_server():
    server, url = create_server()
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    try:
        connection.request("POST", "/api/shutdown")
        response = connection.getresponse()
        assert response.status == 403
        response.read()

        connection.request(
            "POST",
            "/api/shutdown",
            headers={"Authorization": f"Bearer {url.split('#')[1]}"},
        )
        response = connection.getresponse()
        assert response.status == 200
        assert json.loads(response.read()) == {"status": "shutting down"}
        thread.join(timeout=5)
        assert not thread.is_alive()
    finally:
        connection.close()
        server.server_close()


def test_shutdown_action_is_hidden_in_standalone_viewer():
    standalone_html = render_viewer()
    server_html = render_viewer(server=True)

    assert 'id="action-shutdown" hidden' in standalone_html
    assert '"server": false' in standalone_html
    assert '"server": true' in server_html
    assert 'if (boot.server && $("action-shutdown"))' in server_html


def test_gui_vaila_project_round_trip_and_analog_c3d_export(tmp_path):
    trial = MarkerTrial(
        labels=("p1",),
        rate_hz=100.0,
        xyz=np.array([[[0.0, 0.0, 0.0]], [[1.0, 2.0, 3.0]]], dtype=np.float64),
        residuals=np.zeros((2, 1), dtype=np.float64),
        analog_labels=("EMG",),
        analog_units=("V",),
        analog_rate_hz=200.0,
        analog=np.array([[[0.1], [0.2]], [[0.3], [0.4]]], dtype=np.float64),
    )
    payload = trial_payload(trial, "source.c3d")
    source_bytes = write_c3d(trial, tmp_path / "source.c3d").read_bytes()
    server, url = create_server(
        initial_payload=payload,
        initial_source_name="source.c3d",
        initial_source_bytes=source_bytes,
    )
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    token = url.split("#")[1]
    project_request = {
        "trial": payload,
        "viewer_state": {
            "currentLCS": {"ap": "+X", "axial": "+Z"},
            "activeFilterConfig": {"smooth": "butterworth", "cutoff": 6.0},
        },
        "analyses": {
            "distance": {"values": [1.0, 2.0]},
            "orientations": {
                "quaternions": [[1.0, 0.0, 0.0, 0.0]],
                "euler": {"xyz": [[0.0, 0.0, 0.0]], "zyx": [[0.0, 0.0, 0.0]]},
            },
            "inverse_dynamics": {"units": "SI", "forces": [[0.0, 0.0, 100.0]]},
        },
    }
    try:
        body = json.dumps(project_request).encode()
        connection.request(
            "POST",
            "/api/export/vaila",
            body=body,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        assert response.status == 200
        archive_bytes = response.read()
        project = read_vaila_project(archive_bytes)
        assert project.trial == payload
        assert project.viewer_state == project_request["viewer_state"]
        assert project.analyses == project_request["analyses"]
        assert project.source_bytes == source_bytes

        connection.request(
            "POST",
            "/api/trial?name=work.vaila",
            body=archive_bytes,
            headers={"Authorization": f"Bearer {token}"},
        )
        response = connection.getresponse()
        assert response.status == 200
        reopened = json.loads(response.read())["project"]
        assert reopened == {
            "trial": payload,
            "viewer_state": project_request["viewer_state"],
            "analyses": project_request["analyses"],
        }

        connection.request(
            "POST",
            "/api/export/c3d",
            body=json.dumps(reopened["trial"]).encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        assert response.status == 200
        c3d_path = tmp_path / "edited-with-analog.c3d"
        c3d_path.write_bytes(response.read())
        recovered = load_trial(c3d_path)
        assert recovered.analog_labels == ("EMG",)
        assert recovered.analog_units == ("V",)
        assert recovered.analog_rate_hz == 200.0
        assert_allclose(recovered.analog, trial.analog)
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_gui_inverse_dynamics_analysis_endpoint(tmp_path):
    from openbiomech.analysis_io import write_demo

    input_path = tmp_path / "dynamics.json"
    write_demo(input_path)
    server, url = create_server()
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    try:
        connection.request(
            "POST",
            "/api/analyze/dynamics",
            body=input_path.read_bytes(),
            headers={
                "Authorization": f"Bearer {url.split('#')[1]}",
                "Content-Type": "application/json",
            },
        )
        response = connection.getresponse()
        assert response.status == 200
        result = json.loads(response.read())
        assert result["row_count"] == 40
        assert result["csv"].startswith("frame,time_s,segment,Fx_N")
        assert "pelvis" in result["csv"]
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_gui_export_c3d_save_as_and_convert_monocular(tmp_path):
    trial = MarkerTrial(
        labels=("M1", "M2"),
        rate_hz=100.0,
        xyz=np.array([[[1.0, 2.0, -0.5], [1.1, 2.1, -0.4]]], dtype=np.float64),
        residuals=np.zeros((1, 2), dtype=np.float64),
    )
    payload = trial_payload(trial, "original.c3d")
    source_bytes = write_c3d(trial, tmp_path / "original.c3d").read_bytes()
    server, url = create_server(
        initial_payload=payload,
        initial_source_name="original.c3d",
        initial_source_bytes=source_bytes,
        source_dir=tmp_path,
    )
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    token = url.split("#")[1]
    try:
        # Test Save As C3D (payload with trial & filename)
        save_as_body = json.dumps({"trial": payload, "filename": "trial_save_as.c3d"}).encode()
        connection.request(
            "POST",
            "/api/export/c3d",
            body=save_as_body,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        resp = connection.getresponse()
        assert resp.status == 200
        saved_c3d_bytes = resp.read()
        assert len(saved_c3d_bytes) > 0

        # Verify disk write to source_dir
        saved_on_disk = tmp_path / "trial_save_as.c3d"
        assert saved_on_disk.is_file()
        assert saved_on_disk.read_bytes() == saved_c3d_bytes
        loaded = load_trial(saved_on_disk)
        assert loaded.labels == ("M1", "M2")
        assert_allclose(loaded.xyz, trial.xyz)

        # Test /api/analyze/convert_monocular
        convert_body = json.dumps(
            {"trial": payload, "auto_floor_z": True, "auto_center_xy": True}
        ).encode()
        connection.request(
            "POST",
            "/api/analyze/convert_monocular",
            body=convert_body,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        resp_conv = connection.getresponse()
        assert resp_conv.status == 200
        conv_res = json.loads(resp_conv.read())
        assert "xyz" in conv_res
        assert "R" in conv_res
        assert "translation" in conv_res
        # Verify min Z was floored to 0.0
        xyz_arr = np.array(conv_res["xyz"])
        assert_allclose(np.min(xyz_arr[..., 2]), 0.0, atol=1e-6)
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_gui_save_as_writes_c3d_and_csv_in_chosen_directory(tmp_path, monkeypatch):
    source_dir = tmp_path / "source"
    chosen_dir = tmp_path / "chosen"
    source_dir.mkdir()
    chosen_dir.mkdir()
    trial = MarkerTrial(
        labels=("M1", "M2"),
        rate_hz=50.0,
        xyz=np.array(
            [[[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]], [[1.5, 2.5, 3.5], [4.5, 5.5, 6.5]]],
            dtype=np.float64,
        ),
        residuals=np.zeros((2, 2), dtype=np.float64),
    )
    payload = trial_payload(trial, "original.c3d")
    server, url = create_server(
        initial_payload=payload,
        source_dir=source_dir,
    )
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    token = url.split("#")[1]
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    try:
        # Client-supplied absolute directories are rejected (dialog-only saves).
        connection.request(
            "POST",
            "/api/export/save_as",
            body=json.dumps(
                {
                    "trial": payload,
                    "directory": str(chosen_dir),
                    "filename": "../../outside.c3d",
                }
            ).encode(),
            headers=headers,
        )
        rejected = connection.getresponse()
        assert rejected.status == 400
        assert "directory" in json.loads(rejected.read())["error"].lower()

        picks = iter(
            [
                chosen_dir / "outside.c3d",
                chosen_dir / "markers_only" / "original.csv",
                chosen_dir / "from_dialog.c3d",
            ]
        )

        def fake_pick(default_path, *, title):
            return next(picks)

        monkeypatch.setattr("openbiomech.viewer.pick_save_path", fake_pick)
        connection.request(
            "POST",
            "/api/export/save_as",
            body=json.dumps({"trial": payload, "filename": "../../outside.c3d"}).encode(),
            headers=headers,
        )
        response = connection.getresponse()
        assert response.status == 200
        written = json.loads(response.read())
        c3d_path = chosen_dir / "outside.c3d"
        csv_path = chosen_dir / "outside.csv"
        assert written["directory"] == str(chosen_dir.resolve())
        assert Path(written["c3d"]) == c3d_path.resolve()
        assert Path(written["csv"]) == csv_path.resolve()
        assert c3d_path.is_file() and csv_path.is_file()
        assert not (source_dir / "outside.c3d").exists()
        assert not (tmp_path / "outside.c3d").exists()
        loaded_c3d = load_trial(c3d_path)
        loaded_csv = load_trial(csv_path)
        assert loaded_c3d.labels == ("M1", "M2")
        assert loaded_csv.labels == ("M1", "M2")
        assert loaded_csv.rate_hz == pytest.approx(50.0)
        assert_allclose(loaded_c3d.xyz, trial.xyz)
        assert_allclose(loaded_csv.xyz, trial.xyz)

        csv_only = chosen_dir / "markers_only"
        csv_only.mkdir()
        connection.request(
            "POST",
            "/api/export/save_as",
            body=json.dumps({"trial": payload, "formats": ["csv"]}).encode(),
            headers=headers,
        )
        csv_response = connection.getresponse()
        assert csv_response.status == 200
        csv_written = json.loads(csv_response.read())
        assert "c3d" not in csv_written
        assert (csv_only / "original.csv").is_file()
        assert not (csv_only / "original.c3d").exists()

        connection.request(
            "POST",
            "/api/export/save_as",
            body=json.dumps({"trial": payload}).encode(),
            headers=headers,
        )
        dialog_response = connection.getresponse()
        assert dialog_response.status == 200
        dialog_written = json.loads(dialog_response.read())
        assert Path(dialog_written["c3d"]) == (chosen_dir / "from_dialog.c3d").resolve()
        assert (chosen_dir / "from_dialog.csv").is_file()

        monkeypatch.setattr("openbiomech.viewer.pick_save_path", lambda *args, **kwargs: None)
        connection.request(
            "POST",
            "/api/export/save_as",
            body=json.dumps({"trial": payload, "formats": ["csv"]}).encode(),
            headers=headers,
        )
        cancelled = connection.getresponse()
        assert cancelled.status == 400
        assert "cancelled" in json.loads(cancelled.read())["error"].lower()
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_pick_save_path_uses_native_dialog_once(tmp_path, monkeypatch):
    calls = []

    class Proc:
        def __init__(self, returncode, stdout):
            self.returncode = returncode
            self.stdout = stdout

    def fake_which(name):
        return "/usr/bin/zenity" if name == "zenity" else None

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return Proc(0, f"{tmp_path / 'kept.c3d'}\n")

    monkeypatch.setattr("openbiomech.video_compat.shutil.which", fake_which)
    monkeypatch.setattr("openbiomech.video_compat.subprocess.run", fake_run)
    chosen = pick_save_path(tmp_path / "trial.c3d", title="Save As — C3D and CSV")
    assert chosen == tmp_path / "kept.c3d"
    assert len(calls) == 1
    assert calls[0][0] == "zenity"
    assert "--save" in calls[0]
    assert "--confirm-overwrite" in calls[0]

    def cancel(cmd, **kwargs):
        calls.append(cmd)
        return Proc(1, "")

    monkeypatch.setattr("openbiomech.video_compat.subprocess.run", cancel)
    assert pick_save_path(tmp_path / "trial.c3d") is None
    assert len(calls) == 2


def test_pick_local_video_path_uses_windows_dialog(tmp_path, monkeypatch):
    import base64

    video = tmp_path / "cam.mp4"
    video.write_bytes(b"x")
    calls = []

    class Proc:
        def __init__(self, returncode, stdout, stderr=""):
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_which(name):
        if name in {"powershell", "pwsh"}:
            return r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.EXE"
        return None

    def fake_run(cmd, **kwargs):
        calls.append((cmd, kwargs))
        return Proc(0, f"{video}\n")

    monkeypatch.setattr("openbiomech.video_compat.sys.platform", "win32")
    monkeypatch.setattr("openbiomech.video_compat.shutil.which", fake_which)
    monkeypatch.setattr("openbiomech.video_compat.subprocess.run", fake_run)
    chosen = pick_local_video_path(tmp_path)
    assert chosen == video.resolve()
    cmd, kwargs = calls[0]
    assert cmd[0].lower().endswith("powershell.exe")
    assert cmd[1:3] == ["-STA", "-NoProfile"]
    assert "-EncodedCommand" in cmd
    script = base64.b64decode(cmd[-1]).decode("utf-16le")
    assert "OpenFileDialog" in script
    assert "Load Reference Video" in script
    assert str(tmp_path) in script
    assert kwargs["creationflags"] == getattr(__import__("subprocess"), "CREATE_NO_WINDOW", 0)

    def cancel(cmd, **kwargs):
        calls.append((cmd, kwargs))
        return Proc(0, "")

    monkeypatch.setattr("openbiomech.video_compat.subprocess.run", cancel)
    assert pick_local_video_path() is None
    assert len(calls) == 2
    assert all(item[0][0].lower().endswith("powershell.exe") for item in calls)


def test_cli_defaults_to_gui_when_no_args(monkeypatch):
    called = []

    def mock_serve_viewer(**kwargs):
        called.append(kwargs)

    monkeypatch.setattr("openbiomech.viewer.serve_viewer", mock_serve_viewer)
    assert main(["gui", "--no-browser"]) == 0
    assert len(called) == 1
    assert called[0]["initial_trial"] is None


def test_browser_smoke_automated(tmp_path):
    import os
    import shutil
    import socket
    import subprocess
    import time
    import urllib.request

    from browser_support import chrome_headless_args, find_chrome

    node = shutil.which("node")
    chrome = find_chrome()
    if not node or not chrome:
        pytest.skip("node or chrome not installed")

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        cdp_port = s.getsockname()[1]

    proc = subprocess.Popen(
        [chrome, *chrome_headless_args(tmp_path / "chrome", cdp_port), "about:blank"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    server, url = create_server(0)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for _ in range(50):
            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{cdp_port}/json/list", timeout=1
                ) as resp:
                    if resp.status == 200:
                        break
            except Exception:
                time.sleep(0.1)
        else:
            pytest.fail("Chrome CDP did not become ready in time")

        root = Path(__file__).resolve().parent.parent
        # Always exercise the current template and JavaScript, never a stale export.
        output = tmp_path / "artifacts" / "rec3d_viewer.html"
        output.parent.mkdir(exist_ok=True)
        output.write_text(
            render_viewer(
                trial_payload(load_trial(root / "data/rec3d_20260826_121305_m.c3d"), "rec3d")
            ),
            encoding="utf-8",
        )
        env = dict(os.environ, CDP_PORT=str(cdp_port), SMOKE_OUTPUT_DIR=str(output.parent))
        res = subprocess.run(
            ["node", str(root / "tests/browser_smoke.mjs"), str(root), url],
            env=env,
            capture_output=True,
            text=True,
        )
        assert res.returncode == 0, f"browser smoke failed: {res.stderr}\n{res.stdout}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def test_pick_local_video_path_uses_macos_dialog(tmp_path, monkeypatch):
    from openbiomech.video_compat import NativeDialogError

    video = tmp_path / "cam one.MP4"
    video.write_bytes(b"x")
    calls = []

    class Proc:
        def __init__(self, returncode, stdout, stderr=""):
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_which(name, path=None):
        return "/usr/bin/osascript" if name == "osascript" else None

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return Proc(0, f"{video}\n")

    monkeypatch.setattr("openbiomech.video_compat.sys.platform", "darwin")
    monkeypatch.setattr("openbiomech.video_compat.shutil.which", fake_which)
    monkeypatch.setattr("openbiomech.video_compat.subprocess.run", fake_run)
    assert pick_local_video_path(tmp_path) == video.resolve()
    cmd = calls[0]
    assert cmd[:3] == ["/usr/bin/osascript", "-e", "activate"]
    script = cmd[-1]
    assert script.startswith("POSIX path of (choose file ")
    assert 'with prompt "Load Reference Video"' in script
    assert 'of type {"mp4", "mov", "mkv", "avi", "webm", "m4v"}' in script
    assert f'default location (POSIX file "{tmp_path}")' in script

    # User cancel (-128) is a quiet None; a TCC denial (-1743) is a real error.
    monkeypatch.setattr(
        "openbiomech.video_compat.subprocess.run",
        lambda cmd, **kw: Proc(1, "", "execution error: User canceled. (-128)"),
    )
    assert pick_local_video_path(tmp_path) is None
    monkeypatch.setattr(
        "openbiomech.video_compat.subprocess.run",
        lambda cmd, **kw: Proc(1, "", "Not authorized to send Apple events. (-1743)"),
    )
    with pytest.raises(NativeDialogError, match="Automation"):
        pick_local_video_path(tmp_path)


def test_pick_save_path_uses_macos_dialog_and_escapes(tmp_path, monkeypatch):
    calls = []

    class Proc:
        returncode = 0
        stderr = ""

        def __init__(self, stdout):
            self.stdout = stdout

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return Proc(f"{tmp_path / 'out.c3d'}\n")

    monkeypatch.setattr("openbiomech.video_compat.sys.platform", "darwin")
    monkeypatch.setattr(
        "openbiomech.video_compat.shutil.which",
        lambda name, path=None: "/usr/bin/osascript" if name == "osascript" else None,
    )
    monkeypatch.setattr("openbiomech.video_compat.subprocess.run", fake_run)
    chosen = pick_save_path(tmp_path / 'say "hi".c3d', title="Save As — C3D")
    assert chosen == tmp_path / "out.c3d"
    script = calls[0][-1]
    assert script.startswith("POSIX path of (choose file name ")
    assert 'default name "say \\"hi\\".c3d"' in script


def test_parse_byte_range_variants():
    from openbiomech.viewer import parse_byte_range

    assert parse_byte_range(None, 1000) is None
    assert parse_byte_range("bytes=0-1", 1000) == (0, 1)
    assert parse_byte_range("bytes=10-", 1000) == (10, 999)
    assert parse_byte_range("bytes=990-5000", 1000) == (990, 999)
    assert parse_byte_range("bytes=-100", 1000) == (900, 999)  # suffix range
    assert parse_byte_range("bytes=-5000", 1000) == (0, 999)
    assert parse_byte_range("bytes=0-1,5-9", 1000) is None  # multi-range -> 200
    assert parse_byte_range("bytes=abc", 1000) is None
    assert parse_byte_range("bytes=1000-", 1000) == "unsatisfiable"
    assert parse_byte_range("bytes=5-2", 1000) == "unsatisfiable"
    assert parse_byte_range("bytes=-0", 1000) == "unsatisfiable"


def test_companion_videos_match_uppercase_suffix_and_serve_suffix_range(tmp_path):
    (tmp_path / "SUB01.MP4").write_bytes(b"0123456789")
    (tmp_path / "notes.txt").write_text("x")
    server, url = create_server(0, source_dir=tmp_path)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    connection = HTTPConnection("127.0.0.1", server.server_port, timeout=10)
    try:
        auth = {"Authorization": f"Bearer {url.split('#')[1]}"}
        connection.request("GET", "/api/companion_videos", headers=auth)
        listed = json.loads(connection.getresponse().read())["videos"]
        assert [v["name"] for v in listed] == ["SUB01.MP4"]

        connection.request("GET", "/api/video?name=SUB01.MP4", headers={"Range": "bytes=-3"})
        response = connection.getresponse()
        assert response.status == 206
        assert response.getheader("Content-Range") == "bytes 7-9/10"
        assert response.getheader("Content-Type") == "video/mp4"
        assert response.read() == b"789"

        connection.request("GET", "/api/video?name=SUB01.MP4", headers={"Range": "bytes=50-"})
        response = connection.getresponse()
        assert response.status == 416
        response.read()
    finally:
        connection.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
