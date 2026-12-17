"""Render two reference videos superposed (A + aligned B) into one H.264 MP4.

The browser composites the same state live on a ``<canvas>`` (see the
"Video superposition" section of ``viewer.js``); this module bakes it into a
file with ffmpeg so the comparison can be replayed later as a single video.

Geometry: ``matrix = [a, b, c, d, e, f]`` is the 2D affine map from B's pixels
to A's pixels, in the canvas ``setTransform`` convention::

    x_A = a * x_B + c * y_B + e
    y_A = b * x_B + d * y_B + f

The viewer only produces similarities (uniform scale, rotation, optional
horizontal mirror, translation), which ffmpeg reproduces with
``scale`` -> ``hflip`` -> ``rotate`` -> ``overlay`` about B's centre.

Time: B's frame shown with A's time ``t`` is B's frame at ``t + b_offset_s``.

Blend modes match the canvas ``globalCompositeOperation`` used live:
``normal`` (alpha over), ``difference``, ``screen``, and ``wipe`` (A on the
left of a vertical line at ``wipe`` x the frame width, B over A on the right).
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

from .video_compat import encode_timeout, probe_video, run_ffmpeg_to, which_ffmpeg

BLEND_MODES = ("normal", "difference", "screen", "wipe")


@dataclass(frozen=True)
class Superposition:
    matrix: tuple[float, float, float, float, float, float] = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    b_offset_s: float = 0.0
    opacity: float = 0.5
    blend: str = "normal"
    wipe: float = 0.5

    @classmethod
    def from_json(cls, body: dict) -> Superposition:
        raw = body.get("matrix", [1, 0, 0, 1, 0, 0])
        if not isinstance(raw, (list, tuple)) or len(raw) != 6:
            raise ValueError("matrix must list 6 numbers [a, b, c, d, e, f]")
        a, b, c, d, e, f = (float(v) for v in raw)
        matrix = (a, b, c, d, e, f)
        if not all(math.isfinite(v) for v in matrix):
            raise ValueError("matrix must be finite")
        blend = str(body.get("blend", "normal"))
        if blend not in BLEND_MODES:
            raise ValueError(f"blend must be one of {', '.join(BLEND_MODES)}")
        opacity = float(body.get("opacity", 0.5))
        wipe = float(body.get("wipe", 0.5))
        offset = float(body.get("b_offset_s", 0.0))
        if not (math.isfinite(opacity) and math.isfinite(wipe) and math.isfinite(offset)):
            raise ValueError("opacity, wipe and b_offset_s must be finite")
        return cls(
            matrix=matrix,
            b_offset_s=offset,
            opacity=min(1.0, max(0.0, opacity)),
            blend=blend,
            wipe=min(1.0, max(0.0, wipe)),
        )


def decompose_similarity(
    matrix: tuple[float, float, float, float, float, float],
) -> tuple[float, float, bool]:
    """``(scale, angle_rad, mirrored)`` of a similarity in canvas convention."""
    a, b, c, d, _e, _f = matrix
    scale = math.hypot(c, d)
    if scale <= 0:
        raise ValueError("matrix scale must be positive")
    angle = math.atan2(-c, d)
    mirrored = (a * d - b * c) < 0
    # Reject shears/anisotropic scales the live canvas could draw but ffmpeg cannot.
    if abs(math.hypot(a, b) - scale) > 1e-6 * max(1.0, scale):
        raise ValueError("matrix must be a similarity (uniform scale)")
    return scale, angle, mirrored


def _num(value: float) -> str:
    return f"{value:.6f}".rstrip("0").rstrip(".") if value else "0"


def superposition_filtergraph(
    spec: Superposition,
    a_size: tuple[int, int],
    b_size: tuple[int, int],
    fps_a: float,
) -> str:
    """ffmpeg ``-filter_complex`` for inputs ``[0:v]`` = A, ``[1:v]`` = B -> ``[out]``."""
    a_w, a_h = a_size
    b_w, b_h = b_size
    scale, angle, mirrored = decompose_similarity(spec.matrix)
    a, b, c, d, e, f = spec.matrix
    cx = a * (b_w / 2) + c * (b_h / 2) + e  # where B's centre lands in A
    cy = b * (b_w / 2) + d * (b_h / 2) + f
    sw = max(2, round(b_w * scale))
    sh = max(2, round(b_h * scale))

    if spec.b_offset_s >= 0:
        shift = f"trim=start={_num(spec.b_offset_s)},setpts=PTS-STARTPTS"
    else:
        shift = f"setpts=PTS-STARTPTS+{_num(-spec.b_offset_s)}/TB"

    b_chain = [shift, "format=rgba", f"scale={sw}:{sh}"]
    if mirrored:
        b_chain.append("hflip")
    if abs(angle) > 1e-9:
        ang = _num(angle)
        b_chain.append(f"rotate={ang}:ow=rotw({ang}):oh=roth({ang}):c=none")
    if spec.blend in ("normal", "wipe") and spec.opacity < 1.0:
        b_chain.append(f"colorchannelmixer=aa={_num(spec.opacity)}")

    rate = _num(fps_a)
    parts = [
        "[0:v]setpts=PTS-STARTPTS,format=rgba,split=2[a0][a1]",
        f"[1:v]{','.join(b_chain)}[b]",
        f"color=c=black@0.0:s={a_w}x{a_h}:r={rate},format=rgba[canvas]",
        # eof_action=pass: once B ends (or before it starts) the canvas stays clear.
        f"[canvas][b]overlay=x={_num(cx)}-overlay_w/2:y={_num(cy)}-overlay_h/2"
        ":eof_action=pass:format=auto[bplaced]",
    ]
    if spec.blend in ("difference", "screen"):
        parts += [
            "[bplaced]format=gbrp[bp]",
            "[a0]format=gbrp[ap]",
            f"[ap][bp]blend=all_mode={spec.blend}:all_opacity={_num(spec.opacity)}"
            ":shortest=1,format=yuv420p[out]",
            "[a1]nullsink",
        ]
    else:
        mix = "[a0][bplaced]overlay=shortest=1:format=auto"
        if spec.blend == "wipe":
            wipe_w = max(0, min(a_w, round(spec.wipe * a_w)))
            if wipe_w >= 2:
                parts += [
                    f"{mix}[mixed]",
                    f"[a1]crop={wipe_w}:{a_h}:0:0[aleft]",
                    "[mixed][aleft]overlay=0:0,format=yuv420p[out]",
                ]
                return ";".join(parts)
        parts += [f"{mix},format=yuv420p[out]", "[a1]nullsink"]
    return ";".join(parts)


def default_output_path(a_path: Path, b_path: Path) -> Path:
    b_stem = b_path.stem.removesuffix("_compress")
    a_stem = a_path.stem.removesuffix("_compress")
    if b_stem == a_stem:
        return a_path.with_name(f"{a_stem}_superposed.mp4")
    return a_path.with_name(f"{a_stem}__{b_stem}_superposed.mp4")


def export_superposition(
    a_path: Path,
    b_path: Path,
    spec: Superposition,
    output: Path,
    *,
    a_size: tuple[int, int] | None = None,
    b_size: tuple[int, int] | None = None,
) -> Path:
    """Write the superposed video (H.264, yuv420p, faststart, A's frame rate)."""
    ffmpeg = which_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH; install ffmpeg to export superposition")
    info_a, info_b = probe_video(a_path), probe_video(b_path)
    fps_a = info_a.get("fps")
    if not isinstance(fps_a, float):
        raise RuntimeError(f"could not read the frame rate of {a_path.name}")

    def size(given: tuple[int, int] | None, info: dict, name: str) -> tuple[int, int]:
        if given is not None:
            return int(given[0]), int(given[1])
        w, h = info.get("width"), info.get("height")
        if not isinstance(w, int) or not isinstance(h, int):
            raise RuntimeError(f"could not read the frame size of {name}")
        return w, h

    graph = superposition_filtergraph(
        spec,
        size(a_size, info_a, a_path.name),
        size(b_size, info_b, b_path.name),
        fps_a,
    )

    def build(part: Path, legacy_vsync: bool) -> list[str]:
        timing = ["-vsync", "passthrough"] if legacy_vsync else ["-fps_mode", "passthrough"]
        return [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-nostats",
            "-i",
            str(a_path),
            "-i",
            str(b_path),
            "-filter_complex",
            graph,
            "-map",
            "[out]",
            *timing,
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "-an",
            str(part),
        ]

    duration = info_a.get("duration")
    timeout = encode_timeout(duration if isinstance(duration, float) else None)
    return run_ffmpeg_to(output, build, timeout=timeout)
