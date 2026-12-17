"""Tests for browser-safe video probe / H.264 re-encode helpers."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

from openbiomech.video_compat import (
    ensure_browser_video,
    is_browser_safe_codec,
    probe_video_codec,
    transcode_to_h264,
)


def _have_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


pytestmark = pytest.mark.skipif(not _have_ffmpeg(), reason="ffmpeg/ffprobe required")


def _make_mpeg4_part2(path: Path) -> None:
    """Tiny MPEG-4 Part 2 (mp4v) clip — rejected by Chromium HTML5 video."""
    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=10",
        "-t",
        "0.5",
        "-c:v",
        "mpeg4",
        "-q:v",
        "5",
        "-an",
        "-hide_banner",
        "-nostats",
        str(path),
    ]
    subprocess.run(cmd, check=True, capture_output=True, text=True)


def test_mpeg4_part2_is_not_browser_safe(tmp_path: Path) -> None:
    src = tmp_path / "overlay_mp4v.mp4"
    _make_mpeg4_part2(src)
    probe = probe_video_codec(src)
    assert probe["codec_name"] == "mpeg4"
    assert not is_browser_safe_codec(probe["codec_name"], probe["codec_tag_string"])


def test_ensure_browser_video_reencodes_mpeg4(tmp_path: Path) -> None:
    src = tmp_path / "overlay_mp4v.mp4"
    _make_mpeg4_part2(src)
    playable, info = ensure_browser_video(src)
    assert info["transcoded"] is True
    assert playable != src
    assert playable.is_file()
    assert playable.name == "overlay_mp4v_compress.mp4"
    assert playable.parent == src.parent
    out = probe_video_codec(playable)
    assert out["codec_name"] == "h264"
    assert is_browser_safe_codec(out["codec_name"], out["codec_tag_string"])
    # Second call hits cache
    playable2, info2 = ensure_browser_video(src)
    assert playable2 == playable
    assert info2["transcoded"] is True
    assert info2.get("cached") is True


def test_transcode_to_h264_writes_output(tmp_path: Path) -> None:
    src = tmp_path / "in.mp4"
    out = tmp_path / "out_h264.mp4"
    _make_mpeg4_part2(src)
    transcode_to_h264(src, out, use_gpu=False)
    assert out.is_file() and out.stat().st_size > 0
    assert probe_video_codec(out)["codec_name"] == "h264"


def _make_h264(path: Path, seconds: float = 0.5) -> None:
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size=160x120:rate=25:duration={seconds}",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(path),
        ],
        check=True,
        capture_output=True,
    )


def test_probe_video_reports_fps_size_duration(tmp_path: Path) -> None:
    from openbiomech.video_compat import probe_video

    src = tmp_path / "clip.mp4"
    _make_h264(src, seconds=1.0)
    info = probe_video(src)
    assert info["codec_name"] == "h264"
    assert info["fps"] == pytest.approx(25.0)
    assert (info["width"], info["height"]) == (160, 120)
    assert info["duration"] == pytest.approx(1.0, abs=0.1)


def test_h264_in_mkv_is_remuxed_not_served_raw(tmp_path: Path) -> None:
    src = tmp_path / "cam.mkv"
    _make_h264(src)
    playable, info = ensure_browser_video(src)
    assert playable == tmp_path / "cam_compress.mp4"
    assert info["remuxed"] is True and info["transcoded"] is True
    assert probe_video_codec(playable)["codec_name"] == "h264"
    assert not (tmp_path / "cam_compress.part.mp4").exists()


def test_h264_in_mp4_is_served_as_is(tmp_path: Path) -> None:
    src = tmp_path / "cam.mp4"
    _make_h264(src)
    playable, info = ensure_browser_video(src)
    assert playable == src.resolve()
    assert info["transcoded"] is False


def test_run_ffmpeg_to_removes_partial_output_on_failure(tmp_path: Path) -> None:
    from openbiomech.video_compat import run_ffmpeg_to, which_ffmpeg

    out = tmp_path / "x_compress.mp4"

    def build(part: Path, legacy: bool) -> list[str]:
        part.write_bytes(b"half-written")  # simulate a partial file before the crash
        return [str(which_ffmpeg()), "-hide_banner", "-i", str(tmp_path / "missing.mp4"), str(part)]

    with pytest.raises(RuntimeError, match="ffmpeg failed"):
        run_ffmpeg_to(out, build, timeout=60)
    assert not out.exists()
    assert not (tmp_path / "x_compress.part.mp4").exists()


def test_run_ffmpeg_to_retries_with_legacy_vsync(tmp_path: Path) -> None:
    from openbiomech.video_compat import run_ffmpeg_to, which_ffmpeg

    src = tmp_path / "in.mp4"
    _make_h264(src)
    out = tmp_path / "out.mp4"
    seen: list[bool] = []

    def build(part: Path, legacy: bool) -> list[str]:
        seen.append(legacy)
        # ffmpeg 9 dropped -vsync too; the retry mechanism is what is under test.
        timing = [] if legacy else ["-not_an_option_xyz", "1"]
        return [str(which_ffmpeg()), "-y", "-i", str(src), *timing, "-c", "copy", str(part)]

    run_ffmpeg_to(out, build, timeout=60)
    assert seen == [False, True]
    assert out.is_file()


def test_which_tool_searches_homebrew_dirs(monkeypatch, tmp_path: Path) -> None:
    import openbiomech.video_compat as vc

    tool = tmp_path / "ffprobe"
    tool.write_text("#!/bin/sh\n")
    tool.chmod(0o755)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setattr(vc, "_EXTRA_TOOL_DIRS", (str(tmp_path),))
    assert vc.which_ffprobe() == str(tool)
