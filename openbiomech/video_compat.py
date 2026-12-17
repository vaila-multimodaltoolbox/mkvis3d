"""Browser-safe video helpers: probe codecs and re-encode to H.264 via ffmpeg.

Chromium/Firefox reject MPEG-4 Part 2 (`mpeg4` / `mp4v`) in HTML5 <video>.
H.264 (`h264` / `avc1`), VP8/VP9, and AV1 are accepted. When a reference
video is not browser-safe, re-encode once to a sibling cache file.
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import sys
from collections.abc import Callable
from fractions import Fraction
from pathlib import Path

# Codecs HTML5 video can typically play without plugins (Chrome/Firefox/Edge).
BROWSER_SAFE_CODECS = frozenset({"h264", "avc1", "vp8", "vp9", "av1", "theora"})
# Containers Chrome *and* Firefox play in <video>. H.264 inside .avi/.mkv/.mov is
# remuxed (stream copy, no re-encode) into MP4 first.
BROWSER_SAFE_CONTAINERS = frozenset({".mp4", ".m4v", ".webm", ".ogv"})

CACHE_DIRNAME = ".openbiomech_h264"  # legacy; new outputs use *_compress.mp4 beside source

# A macOS .app opened from Finder/Dock inherits launchd's PATH
# (/usr/bin:/bin:/usr/sbin:/sbin), which misses Homebrew/MacPorts installs.
_EXTRA_TOOL_DIRS = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
    str(Path.home() / ".local" / "bin"),
)


def _which_tool(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    extra = os.pathsep.join(d for d in _EXTRA_TOOL_DIRS if Path(d).is_dir())
    return shutil.which(name, path=extra) if extra else None


def which_ffmpeg() -> str | None:
    return _which_tool("ffmpeg")


def which_ffprobe() -> str | None:
    return _which_tool("ffprobe")


def _parse_rate(value: object) -> float | None:
    """ffprobe ``num/den`` frame rate -> float, or None when absent/zero."""
    if not isinstance(value, str) or not value or value in {"0/0", "N/A"}:
        return None
    try:
        rate = float(Fraction(value))
    except (ValueError, ZeroDivisionError):
        return None
    return rate if rate > 0 else None


def _parse_float(value: object) -> float | None:
    if not isinstance(value, (str, int, float)):
        return None
    try:
        number = float(value)
    except ValueError:
        return None
    return number if number == number and number >= 0 else None


def probe_video(path: Path) -> dict[str, object]:
    """First video stream: codec, container, fps, size and duration (None if unknown)."""
    info: dict[str, object] = {
        "codec_name": None,
        "codec_tag_string": None,
        "format_name": None,
        "fps": None,
        "width": None,
        "height": None,
        "duration": None,
    }
    ffprobe = which_ffprobe()
    if not ffprobe or not path.is_file():
        return info
    cmd = [
        ffprobe,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,codec_tag_string,avg_frame_rate,r_frame_rate,width,height,duration"
        ":format=format_name,duration",
        "-of",
        "json",
        str(path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError):
        return info
    if proc.returncode != 0:
        return info
    try:
        data = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        return info
    fmt = data.get("format") or {}
    info["format_name"] = fmt.get("format_name")
    streams = data.get("streams") or []
    if not streams:
        return info
    stream = streams[0]
    info["codec_name"] = stream.get("codec_name")
    info["codec_tag_string"] = stream.get("codec_tag_string")
    info["fps"] = _parse_rate(stream.get("avg_frame_rate")) or _parse_rate(
        stream.get("r_frame_rate")
    )
    info["width"] = stream.get("width")
    info["height"] = stream.get("height")
    info["duration"] = _parse_float(stream.get("duration")) or _parse_float(fmt.get("duration"))
    return info


def probe_video_codec(path: Path) -> dict[str, str | None]:
    """Return first video stream codec_name / codec_tag_string, or unknowns."""
    info = probe_video(path)
    name, tag = info.get("codec_name"), info.get("codec_tag_string")
    return {
        "codec_name": name if isinstance(name, str) else None,
        "codec_tag_string": tag if isinstance(tag, str) else None,
    }


def is_browser_safe_codec(codec_name: str | None, codec_tag: str | None = None) -> bool:
    names = {((codec_name or "").strip().lower()), ((codec_tag or "").strip().lower())}
    names.discard("")
    return bool(names & BROWSER_SAFE_CODECS)


def encode_timeout(duration_s: float | None) -> float:
    """Generous ffmpeg wall-clock limit: 10 min, or 20x the clip length if longer."""
    if duration_s is None or duration_s <= 0:
        return 3600.0
    return max(600.0, 20.0 * duration_s)


def run_ffmpeg_to(
    output: Path,
    build_cmd: Callable[[Path, bool], list[str]],
    *,
    timeout: float,
) -> Path:
    """Run ffmpeg into ``output`` atomically.

    ``build_cmd(part_path, legacy_vsync)`` returns the argv; it writes to a
    sibling ``*.part.mp4`` that is renamed to *output* only on success and
    removed on any failure (including timeouts), so a half-written file is
    never mistaken for a valid cache. ffmpeg < 5.1 lacks ``-fps_mode``; on
    "Unrecognized option" the command is rebuilt once with ``legacy_vsync``.
    """
    output.parent.mkdir(parents=True, exist_ok=True)
    part = output.with_name(f"{output.stem}.part{output.suffix}")
    try:
        proc = None
        for legacy in (False, True):
            proc = subprocess.run(
                build_cmd(part, legacy),
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
            stderr = proc.stderr or ""
            if proc.returncode != 0 and not legacy and "Unrecognized option" in stderr:
                continue
            break
        assert proc is not None
        if proc.returncode != 0 or not part.is_file() or part.stat().st_size <= 0:
            detail = (proc.stderr or proc.stdout or "").strip()[-800:]
            raise RuntimeError(f"ffmpeg failed (exit {proc.returncode}): {detail}")
        os.replace(part, output)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"ffmpeg timed out after {timeout:.0f} s") from exc
    except OSError as exc:
        raise RuntimeError(f"ffmpeg could not run: {exc}") from exc
    finally:
        part.unlink(missing_ok=True)
    return output


def _nvenc_available(ffmpeg: str) -> bool:
    try:
        probe = subprocess.run(
            ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if probe.returncode != 0 or not probe.stdout.strip():
            return False
        test = subprocess.run(
            [
                ffmpeg,
                "-hide_banner",
                "-nostats",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=1280x720:rate=30",
                "-pix_fmt",
                "yuv420p",
                "-t",
                "0.2",
                "-c:v",
                "h264_nvenc",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        return test.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def cache_path_for(source: Path, *, output_dir: Path | None = None) -> Path:
    """Sibling ``*_compress.mp4`` in the source directory (or *output_dir*)."""
    stem = source.stem
    # Avoid stem_compress_compress if re-ensuring an already-compressed file.
    out_stem = stem if stem.endswith("_compress") else f"{stem}_compress"
    return (output_dir or source.parent) / f"{out_stem}.mp4"


def _cache_fresh(source: Path, cache: Path) -> bool:
    if not cache.is_file():
        return False
    try:
        return cache.stat().st_mtime_ns >= source.stat().st_mtime_ns and cache.stat().st_size > 0
    except OSError:
        return False


def transcode_to_h264(source: Path, output: Path, *, use_gpu: bool | None = None) -> Path:
    """Encode *source* to browser-safe H.264 MP4 at *output*. Returns *output*."""
    ffmpeg = which_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH; install ffmpeg to re-encode reference video")
    if not source.is_file():
        raise FileNotFoundError(f"video not found: {source}")

    if use_gpu is None:
        use_gpu = _nvenc_available(ffmpeg)

    # Prefer GPU when available (same idea as vailá compress_videos_h264).
    if use_gpu:
        video_args = [
            "-c:v",
            "h264_nvenc",
            "-preset",
            "p5",
            "-tune",
            "hq",
            "-rc",
            "vbr",
            "-cq",
            "23",
        ]
    else:
        video_args = ["-c:v", "libx264", "-preset", "medium", "-crf", "23"]

    def build(part: Path, legacy_vsync: bool) -> list[str]:
        timing = ["-vsync", "passthrough"] if legacy_vsync else ["-fps_mode", "passthrough"]
        return [
            ffmpeg,
            "-y",
            "-i",
            str(source),
            *timing,
            *video_args,
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "-an",
            "-hide_banner",
            "-nostats",
            str(part),
        ]

    duration = probe_video(source).get("duration")
    return run_ffmpeg_to(
        output, build, timeout=encode_timeout(duration if isinstance(duration, float) else None)
    )


def remux_to_mp4(source: Path, output: Path) -> Path:
    """Copy the first video stream into an MP4 container (no re-encode)."""
    ffmpeg = which_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH; install ffmpeg to remux reference video")

    def build(part: Path, _legacy_vsync: bool) -> list[str]:
        return [
            ffmpeg,
            "-y",
            "-i",
            str(source),
            "-map",
            "0:v:0",
            "-c:v",
            "copy",
            "-movflags",
            "+faststart",
            "-an",
            "-hide_banner",
            "-nostats",
            str(part),
        ]

    return run_ffmpeg_to(output, build, timeout=600.0)


def ensure_browser_video(source: Path, *, output_dir: Path | None = None) -> tuple[Path, dict]:
    """Return a browser-playable path for *source*, remuxing/re-encoding when needed.

    A browser-safe codec in a browser-safe container is served as-is. A safe
    codec in another container (.avi/.mkv/.mov) is remuxed by stream copy; any
    other codec is re-encoded to H.264. Either way the result is written once as
    ``{stem}_compress.mp4`` beside the source (or in *output_dir*). Returns
    ``(path, info)``; ``info`` carries codec, ``fps``, size and duration.
    """
    source = source.resolve()
    probe = probe_video(source)
    codec_name = probe.get("codec_name")
    codec_tag = probe.get("codec_tag_string")
    info: dict = {
        "source": str(source),
        "codec_name": codec_name,
        "codec_tag_string": codec_tag,
        "fps": probe.get("fps"),
        "width": probe.get("width"),
        "height": probe.get("height"),
        "duration": probe.get("duration"),
        "transcoded": False,
        "remuxed": False,
        "ffmpeg": which_ffmpeg(),
        "ffprobe": which_ffprobe(),
    }
    safe_codec = is_browser_safe_codec(
        codec_name if isinstance(codec_name, str) else None,
        codec_tag if isinstance(codec_tag, str) else None,
    )
    safe_container = source.suffix.lower() in BROWSER_SAFE_CONTAINERS

    if safe_codec and safe_container:
        info["path"] = str(source)
        return source, info

    # Unknown codec (no ffprobe): try serving as-is; caller may still fail in browser.
    if codec_name is None and codec_tag is None and which_ffprobe() is None:
        info["path"] = str(source)
        info["warning"] = (
            "ffprobe unavailable; could not verify codec (install ffmpeg, e.g. brew install ffmpeg)"
        )
        return source, info

    cache = cache_path_for(source, output_dir=output_dir)
    info["transcoded"] = True
    if _cache_fresh(source, cache):
        info["cached"] = True
        info["path"] = str(cache)
        return cache, info

    info["cached"] = False
    if safe_codec:
        try:
            remux_to_mp4(source, cache)
            info["remuxed"] = True
        except RuntimeError:
            transcode_to_h264(source, cache)
    else:
        transcode_to_h264(source, cache)
    info["path"] = str(cache)
    return cache, info


def ffmpeg_suggestion(source_name: str = "input.mp4") -> str:
    stem = Path(source_name).stem
    out = f"{stem}_compress.mp4" if not stem.endswith("_compress") else f"{stem}.mp4"
    return (
        f'ffmpeg -y -i "{source_name}" -c:v libx264 -pix_fmt yuv420p '
        f'-movflags +faststart -an "{out}"'
    )


def _ps_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _windows_file_dialog(
    *,
    save: bool,
    title: str,
    file_filter: str,
    initial: Path | None = None,
) -> tuple[bool, Path | None]:
    """WinForms dialog via Windows PowerShell. ``(available, path)``.

    ``available`` is false only when PowerShell itself is missing, so the caller
    can fall through to zenity/kdialog. A cancel or a failed dialog does not.
    """
    exe = shutil.which("powershell") or shutil.which("pwsh")
    if exe is None:
        return False, None

    initial_dir = ""
    file_name = ""
    if initial is not None:
        initial = Path(initial).expanduser()
        if initial.is_dir():
            initial_dir = str(initial)
        else:
            file_name = initial.name
            initial_dir = str(initial.parent)

    dialog = "SaveFileDialog" if save else "OpenFileDialog"
    lines = [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -AssemblyName System.Windows.Forms",
        "Add-Type -AssemblyName System.Drawing",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "$owner = New-Object System.Windows.Forms.Form",
        "$owner.TopMost = $true",
        "$owner.StartPosition = 'CenterScreen'",
        "$owner.FormBorderStyle = 'FixedToolWindow'",
        "$owner.ShowInTaskbar = $false",
        "$owner.Opacity = 0.01",
        "$owner.Size = New-Object System.Drawing.Size(200, 200)",
        "$owner.Text = 'OpenBiomech'",
        "$owner.Show()",
        "$owner.Activate()",
        f"$d = New-Object System.Windows.Forms.{dialog}",
        f"$d.Title = {_ps_literal(title)}",
        f"$d.Filter = {_ps_literal(file_filter)}",
        "$d.RestoreDirectory = $true",
    ]
    if initial_dir:
        lines.append(f"$d.InitialDirectory = {_ps_literal(initial_dir)}")
    if file_name:
        lines.append(f"$d.FileName = {_ps_literal(file_name)}")
    if save:
        lines.append("$d.OverwritePrompt = $true")
        lines.append("$d.AddExtension = $true")
    lines.extend(
        [
            "$result = $d.ShowDialog($owner)",
            "$owner.Close()",
            "$owner.Dispose()",
            "if ($result -eq [System.Windows.Forms.DialogResult]::OK) {",
            "  [Console]::Out.WriteLine($d.FileName)",
            "}",
        ]
    )
    encoded = base64.b64encode("\n".join(lines).encode("utf-16le")).decode("ascii")
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(
            [exe, "-STA", "-NoProfile", "-EncodedCommand", encoded],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=600,
            check=False,
            creationflags=creationflags,
        )
    except (OSError, subprocess.TimeoutExpired):
        return True, None

    stdout = (proc.stdout or "").strip()
    if proc.returncode != 0 or not stdout:
        return True, None
    path = Path(stdout.splitlines()[-1].strip().strip('"'))
    if save:
        if path.name in {"", ".", ".."}:
            return True, None
        return True, path
    if path.is_file():
        return True, path.resolve()
    return True, None


class NativeDialogError(RuntimeError):
    """The host file dialog failed for a reason other than the user cancelling."""


def _applescript_literal(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _macos_file_dialog(
    *,
    save: bool,
    title: str,
    extensions: tuple[str, ...] = (),
    initial: Path | None = None,
) -> tuple[bool, Path | None]:
    """Native macOS dialog via ``osascript``. ``(available, path)``; cancel -> (True, None)."""
    exe = shutil.which("osascript")
    if exe is None:
        return False, None
    initial_dir: Path | None = None
    file_name = ""
    if initial is not None:
        initial = Path(initial).expanduser()
        if initial.is_dir():
            initial_dir = initial
        else:
            file_name = initial.name
            initial_dir = initial.parent if initial.parent.is_dir() else None
    opts = f"with prompt {_applescript_literal(title)}"
    if save:
        verb = "choose file name"
        if file_name:
            opts += f" default name {_applescript_literal(file_name)}"
    else:
        verb = "choose file"
        if extensions:
            types = ", ".join(_applescript_literal(e.lstrip(".")) for e in extensions)
            opts += f" of type {{{types}}}"
    if initial_dir is not None:
        opts += f" default location (POSIX file {_applescript_literal(str(initial_dir))})"
    script = f"POSIX path of ({verb} {opts})"
    try:
        # Plain ``activate`` raises osascript's own dialog to the front without
        # sending Apple Events to another app (no Automation/TCC prompt).
        proc = subprocess.run(
            [exe, "-e", "activate", "-e", script],
            capture_output=True,
            text=True,
            timeout=600,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return True, None
    out = (proc.stdout or "").strip()
    if proc.returncode != 0:
        err = (proc.stderr or "").strip()
        if "-128" in err:  # userCanceledErr
            return True, None
        if "-1743" in err or "not authorized" in err.lower():
            raise NativeDialogError(
                "macOS blocked the file dialog. Allow your terminal (or mkvis3d) under "
                "System Settings > Privacy & Security > Automation, then try again."
            )
        raise NativeDialogError(f"macOS file dialog failed: {err[-300:] or proc.returncode}")
    if not out:
        return True, None
    path = Path(out.splitlines()[-1])
    if save:
        return (True, path) if path.name not in {"", ".", ".."} else (True, None)
    return (True, path.resolve()) if path.is_file() else (True, None)


def pick_local_video_path(start_dir: Path | None = None) -> Path | None:
    """Native file dialog on the server machine. Loopback GUI only."""
    if sys.platform == "win32":
        available, chosen = _windows_file_dialog(
            save=False,
            title="Load Reference Video",
            file_filter=(
                "Video files (*.mp4;*.mov;*.mkv;*.avi;*.webm;*.m4v)|"
                "*.mp4;*.mov;*.mkv;*.avi;*.webm;*.m4v;"
                "*.MP4;*.MOV;*.MKV;*.AVI;*.WEBM;*.M4V"
            ),
            initial=start_dir,
        )
        if available:
            return chosen
    if sys.platform == "darwin":
        available, chosen = _macos_file_dialog(
            save=False,
            title="Load Reference Video",
            extensions=("mp4", "mov", "mkv", "avi", "webm", "m4v"),
            initial=start_dir,
        )
        if available:
            return chosen
    filters_zenity = (
        "Video files | *.mp4 *.MP4 *.mov *.MOV *.mkv *.MKV *.avi *.AVI *.webm *.WEBM *.m4v *.M4V"
    )
    candidates = [
        [
            "zenity",
            "--file-selection",
            "--title=Load Reference Video",
            f"--file-filter={filters_zenity}",
        ],
        [
            "kdialog",
            "--getopenfilename",
            str(Path.home()),
            "Video files (*.mp4 *.mov *.mkv *.avi *.webm *.m4v)",
        ],
    ]
    for cmd in candidates:
        if not shutil.which(cmd[0]):
            continue
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600, check=False)
        except (OSError, subprocess.TimeoutExpired):
            continue
        if proc.returncode != 0:
            continue
        chosen = (proc.stdout or "").strip().splitlines()
        if not chosen:
            continue
        path = Path(chosen[0].strip())
        if path.is_file():
            return path.resolve()
    return None


def pick_save_path(default_path: Path, *, title: str = "Save As") -> Path | None:
    """Native save dialog on the server machine. Loopback GUI only.

    Returns the chosen path, or None when the user cancels or no dialog tool exists.
    A cancel does not fall through to a second dialog.
    """
    default_path = default_path.expanduser()
    if sys.platform == "win32":
        available, chosen = _windows_file_dialog(
            save=True,
            title=title,
            file_filter=(
                "Supported Motion Files (*.c3d;*.csv;*.3d;*.vaila)|"
                "*.c3d;*.csv;*.3d;*.vaila;*.C3D;*.CSV;*.3D;*.VAILA"
            ),
            initial=default_path,
        )
        if available:
            if chosen is None or not chosen.parent.is_dir():
                return None
            return chosen
    if sys.platform == "darwin":
        available, chosen = _macos_file_dialog(save=True, title=title, initial=default_path)
        if available:
            if chosen is None or not chosen.parent.is_dir():
                return None
            return chosen
    candidates = [
        [
            "zenity",
            "--file-selection",
            "--save",
            "--confirm-overwrite",
            f"--title={title}",
            f"--filename={default_path}",
            "--file-filter=Supported Motion Files | *.c3d *.csv *.3d *.vaila *.C3D *.CSV *.3D *.VAILA",
        ],
        [
            "kdialog",
            "--getsavefilename",
            str(default_path),
            "Supported motion files (*.c3d *.csv *.3d *.vaila)",
            "--title",
            title,
        ],
    ]
    for cmd in candidates:
        if not shutil.which(cmd[0]):
            continue
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600, check=False)
        except (OSError, subprocess.TimeoutExpired):
            return None
        if proc.returncode != 0:
            return None
        chosen = (proc.stdout or "").strip().splitlines()
        if not chosen:
            return None
        path = Path(chosen[0].strip()).expanduser()
        if path.name in {"", ".", ".."} or not path.parent.is_dir():
            return None
        return path
    return None
