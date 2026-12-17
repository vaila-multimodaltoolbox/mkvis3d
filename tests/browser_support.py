"""Locate host browsers/tools for the browser and Blender integration tests.

Linux installs land on PATH or under /opt; macOS keeps app bundles in
/Applications (or ~/Applications) and never puts them on PATH, so a plain
``shutil.which`` silently skips these tests on a Mac.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

_HOME_APPS = Path.home() / "Applications"


def _first_existing(candidates: list[str | Path]) -> str | None:
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return str(candidate)
    return None


def find_chrome() -> str | None:
    """Google Chrome (or Chromium) executable, or None."""
    on_path = (
        shutil.which("google-chrome")
        or shutil.which("google-chrome-stable")
        or shutil.which("chromium")
        or shutil.which("chromium-browser")
    )
    if on_path:
        return on_path
    return _first_existing(
        [
            "/opt/google/chrome/chrome",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            _HOME_APPS / "Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ]
    )


def find_firefox() -> str | None:
    on_path = shutil.which("firefox")
    if on_path:
        return on_path
    return _first_existing(
        [
            "/Applications/Firefox.app/Contents/MacOS/firefox",
            _HOME_APPS / "Firefox.app/Contents/MacOS/firefox",
            r"C:\Program Files\Mozilla Firefox\firefox.exe",
        ]
    )


def find_blender() -> str | None:
    on_path = shutil.which("blender")
    if on_path:
        return on_path
    return _first_existing(
        [
            "/Applications/Blender.app/Contents/MacOS/Blender",
            _HOME_APPS / "Blender.app/Contents/MacOS/Blender",
        ]
    )


def chrome_headless_args(
    user_data_dir: Path, cdp_port: int, *, autoplay: bool = False
) -> list[str]:
    """Headless Chrome flags for the CDP smoke tests; Ozone flags are Linux-only."""
    args = [
        "--headless",
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        f"--user-data-dir={user_data_dir}",
        f"--remote-debugging-port={cdp_port}",
        "--noerrdialogs",
        "--window-size=1440,1050",
        "--use-angle=swiftshader-webgl",
    ]
    if sys.platform.startswith("linux"):
        args += ["--ozone-platform=headless", "--ozone-override-screen-size=1440,1050"]
    if autoplay:
        args.append("--autoplay-policy=no-user-gesture-required")
    return args


def make_test_clip(
    path: Path, *, seconds: float = 2.0, fps: int = 30, size: str = "320x240"
) -> Path:
    """Small H.264 ``testsrc2`` clip (moving pattern, frame counter) via ffmpeg."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise RuntimeError("ffmpeg not available")
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size={size}:rate={fps}:duration={seconds}",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-g",
            "1",
            "-movflags",
            "+faststart",
            str(path),
        ],
        check=True,
        capture_output=True,
        timeout=120,
    )
    return path
