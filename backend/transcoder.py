"""FFmpeg transcoding & thumbnail generation."""
import asyncio
import json
import logging
import os
import re
from pathlib import Path
from typing import Awaitable, Callable, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

RESOLUTIONS: Dict[str, Tuple[int, int]] = {
    "360p": (640, 360),
    "720p": (1280, 720),
    "1080p": (1920, 1080),
    "2048p": (2048, 1152),  # approx 2k
    "4096p": (4096, 2160),  # 4k UHD
}


async def probe_video(path: str) -> Dict:
    """Returns {duration, width, height, subtitle_streams} via ffprobe.

    Both ffprobe calls are hard-capped at 30s so corrupted containers can't
    hang the processing pipeline. Any failure returns a zero-dict so the
    caller can decide whether to continue.
    """
    PROBE_TIMEOUT = 30.0

    async def _probe(args: List[str]) -> bytes:
        p = await asyncio.create_subprocess_exec(
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, _ = await asyncio.wait_for(p.communicate(), timeout=PROBE_TIMEOUT)
            return out or b""
        except asyncio.TimeoutError:
            logger.warning("ffprobe TIMEOUT (%ss) on %s — killing", PROBE_TIMEOUT, Path(path).name)
            try: p.kill()
            except Exception: pass
            try: await p.wait()
            except Exception: pass
            return b""

    stdout = await _probe([
        "ffprobe",
        "-v", "error",
        "-show_entries", "stream=index,codec_type,codec_name:stream_tags=language,title:format=duration",
        "-of", "json",
        path,
    ])
    try:
        info = json.loads(stdout.decode()) if stdout else {}
        streams = info.get("streams", [])
        fmt = info.get("format", {})
        out2 = await _probe([
            "ffprobe",
            "-v", "error",
            "-select_streams", "v",
            "-show_entries", "stream=index,width,height,disposition",
            "-of", "json",
            path,
        ])
        try:
            vstreams = json.loads(out2.decode()).get("streams", []) or []
        except Exception:
            vstreams = []
        def _pixels(s: Dict) -> int:
            try:
                return int(s.get("width", 0) or 0) * int(s.get("height", 0) or 0)
            except Exception:
                return 0
        real_streams = [
            s for s in vstreams
            if not (s.get("disposition") or {}).get("attached_pic")
        ]
        pool = real_streams or vstreams
        video_stream: Dict = max(pool, key=_pixels, default={})
        if _pixels(video_stream) == 0 and vstreams:
            video_stream = max(vstreams, key=_pixels, default={})
        logger.info(
            "probe_video: %s → %d video stream(s), chose index=%s %dx%d",
            Path(path).name, len(vstreams), video_stream.get("index"),
            int(video_stream.get("width", 0) or 0),
            int(video_stream.get("height", 0) or 0),
        )
        sub_streams: List[Dict] = []
        for s in streams:
            if s.get("codec_type") != "subtitle":
                continue
            tags = s.get("tags") or {}
            sub_streams.append({
                "index": int(s.get("index", 0)),
                "codec_name": s.get("codec_name") or "",
                "language": (tags.get("language") or "").strip().lower(),
                "title": (tags.get("title") or "").strip(),
            })
        return {
            "width": int(video_stream.get("width", 0) or 0),
            "height": int(video_stream.get("height", 0) or 0),
            "duration": float(fmt.get("duration", 0) or 0),
            "subtitle_streams": sub_streams,
        }
    except Exception:
        return {"width": 0, "height": 0, "duration": 0.0, "subtitle_streams": []}


# Map ffmpeg subtitle codec names to the way they should be extracted.
# Text codecs that WebVTT mux can usually convert directly:
_TEXT_SUB_CODECS = {
    "subrip", "srt", "ass", "ssa", "webvtt", "mov_text",
    "text", "subviewer", "subviewer1", "microdvd", "jacosub",
    "stl", "tx3g", "vplayer", "realtext", "sami", "smi", "mpl2",
    "arib_caption", "eia_608", "eia_708",
    "hdmv_text_subtitle",  # rare but exists
}

# Bitmap codecs (PGS/DVB/DVD-VOBSUB) — WebVTT cannot represent these without
# OCR.  We surface their existence in the result for the admin UI so the user
# knows a track was found but couldn't be auto-extracted.
_BITMAP_SUB_CODECS = {
    "hdmv_pgs_subtitle", "pgssub", "pgs",
    "dvd_subtitle", "vobsub",
    "dvb_subtitle", "dvb_teletext",
    "kate",  # Ogg bitmap — uncommon
}


async def extract_embedded_subtitles(
    src_path: str, out_dir: str, video_id: str,
) -> List[Dict]:
    """Extract every TEXT subtitle stream from `src_path` and convert it to
    WebVTT.  Returns a list of dicts the caller can persist directly to
    ``Video.subtitles``::

        {
            "rel_path": "<absolute path to the .vtt file>",
            "language": "ro" | "ja" | ... | "",
            "label":    "Romanian" | "Japanese" | ... | "Track 2",
        }

    Three-tier extraction strategy (each stream is tried with all three until
    one succeeds — this is the key reliability win):

      Tier-1: ``-c:s webvtt`` directly — fastest path, works for srt / mov_text.
      Tier-2: extract to NATIVE first (``-c:s copy`` to .srt / .ass), then
              convert that intermediate file to WebVTT.  Recovers many ASS
              subtitles whose styles make Tier-1 choke.
      Tier-3: re-encode through ``-c:s srt`` then to WebVTT.  Strips ASS
              styling but salvages the text content.

    Bitmap codecs (PGS/DVD/DVB) are NOT extracted (they would need OCR) but
    they ARE listed in the result so the EditVideo UI can show them as
    ``source="embedded-bitmap"`` placeholders.
    """
    import logging as _log
    L = _log.getLogger("transcoder.subs")

    info = await probe_video(src_path)
    out: List[Dict] = []
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    streams = info.get("subtitle_streams") or []
    L.info("extract_embedded: %s — %d subtitle stream(s) found", Path(src_path).name, len(streams))

    for s in streams:
        codec = (s.get("codec_name") or "").lower()
        idx = int(s.get("index", 0))
        lang = (s.get("language") or "").strip().lower() or "und"
        label = s.get("title") or _LANG_LABELS.get(lang, lang.upper() if lang != "und" else f"Track {idx}")
        safe_lang = re.sub(r"[^a-z0-9]+", "", lang) or "und"

        if codec in _BITMAP_SUB_CODECS:
            L.info("  - stream #%d codec=%s lang=%s → SKIP (bitmap)", idx, codec, lang)
            continue

        # Default-include unknown codecs as text — many obscure muxer names
        # exist and ffmpeg can usually decode them.  Worst case we'll fail
        # the three-tier extraction below and skip with a log message.
        if codec and codec not in _TEXT_SUB_CODECS:
            L.info("  - stream #%d codec=%s lang=%s → unknown codec, attempting extraction anyway", idx, codec, lang)

        out_name = f"{video_id}_emb_{idx}_{safe_lang}.vtt"
        out_path = Path(out_dir) / out_name

        success_tier = None
        last_err = ""

        # ---------- Tier-1: direct WebVTT mux -----------------------------
        last_err = await _ffmpeg_extract_subtitle(src_path, idx, out_path, codec_args=["-c:s", "webvtt"])
        if _file_nonempty(out_path):
            success_tier = 1
        else:
            L.info("  - stream #%d tier-1 (direct webvtt) failed: %s", idx, last_err[:200] if last_err else "(no stderr)")

        # ---------- Tier-2: native copy → webvtt --------------------------
        if not success_tier:
            inter_ext = ".srt" if codec in {"subrip", "srt"} else ".ass" if codec in {"ass", "ssa"} else ".srt"
            inter_path = out_path.with_suffix(inter_ext)
            err1 = await _ffmpeg_extract_subtitle(src_path, idx, inter_path, codec_args=["-c:s", "copy"])
            if _file_nonempty(inter_path):
                # Convert the standalone subtitle file to WebVTT (small local
                # input but still timeout-guard it for consistency).
                proc = await asyncio.create_subprocess_exec(
                    "ffmpeg", "-y", "-nostdin", "-i", str(inter_path), "-c:s", "webvtt", str(out_path),
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
                )
                try:
                    _stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=60.0)
                except asyncio.TimeoutError:
                    try: proc.kill()
                    except Exception: pass
                    try: await proc.wait()
                    except Exception: pass
                    stderr = b"TIMEOUT"
                try:
                    inter_path.unlink()
                except Exception:
                    pass
                if _file_nonempty(out_path):
                    success_tier = 2
                else:
                    last_err = stderr.decode(errors="replace") if stderr else ""
                    L.info("  - stream #%d tier-2 (native→webvtt) failed: %s", idx, last_err[:200])
            else:
                last_err = err1
                L.info("  - stream #%d tier-2 native copy failed: %s", idx, last_err[:200])

        # ---------- Tier-3: transcode through srt -------------------------
        if not success_tier:
            tmp_srt = out_path.with_suffix(".srt")
            err2 = await _ffmpeg_extract_subtitle(src_path, idx, tmp_srt, codec_args=["-c:s", "srt"])
            if _file_nonempty(tmp_srt):
                proc = await asyncio.create_subprocess_exec(
                    "ffmpeg", "-y", "-nostdin", "-i", str(tmp_srt), "-c:s", "webvtt", str(out_path),
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
                )
                try:
                    _stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=60.0)
                except asyncio.TimeoutError:
                    try: proc.kill()
                    except Exception: pass
                    try: await proc.wait()
                    except Exception: pass
                    stderr = b"TIMEOUT"
                try:
                    tmp_srt.unlink()
                except Exception:
                    pass
                if _file_nonempty(out_path):
                    success_tier = 3
                else:
                    last_err = stderr.decode(errors="replace") if stderr else ""
            else:
                last_err = err2

        if not success_tier:
            L.warning("  - stream #%d FAILED all 3 tiers (codec=%s lang=%s).  Last err: %s",
                      idx, codec, lang, last_err[:300] if last_err else "(none)")
            # Clean any partial output
            try:
                if out_path.exists():
                    out_path.unlink()
            except Exception:
                pass
            continue

        L.info("  - stream #%d codec=%s lang=%s label=%s → EXTRACTED (tier-%d, %d bytes)",
               idx, codec, lang, label, success_tier, out_path.stat().st_size)
        out.append({
            "rel_path": str(out_path),
            "language": lang if lang != "und" else "",
            "label": label,
        })
    return out


def _file_nonempty(p: Path) -> bool:
    try:
        return p.exists() and p.stat().st_size > 0
    except Exception:
        return False


async def _ffmpeg_extract_subtitle(src: str, stream_index: int, out: Path, codec_args: List[str]) -> str:
    """Run a single ffmpeg extraction.  Returns the (possibly truncated)
    stderr output for logging.  Tries both ``-map 0:<idx>`` and ``-map 0:s:0``
    selectors because some unusual MKVs only accept the latter.
    """
    # Remove any stale output
    try:
        if out.exists():
            out.unlink()
    except Exception:
        pass
    cmd = [
        "ffmpeg", "-y", "-nostdin",
        "-fflags", "+genpts",
        "-err_detect", "ignore_err",
        "-i", src,
        "-map", f"0:{stream_index}",
        *codec_args,
        str(out),
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
    )
    try:
        _stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=120.0)
    except asyncio.TimeoutError:
        logger.warning("subtitle extract TIMEOUT on %s stream %d — killing", Path(src).name, stream_index)
        try: proc.kill()
        except Exception: pass
        try: await proc.wait()
        except Exception: pass
        return "TIMEOUT"
    return (stderr or b"").decode(errors="replace")


# ISO 639-1/2 → human label.  Kept minimal — covers the common cases the
# auto-extractor will produce; unknown codes fall back to UPPERCASE.
_LANG_LABELS: Dict[str, str] = {
    "en": "English",
    "ro": "Romanian",
    "ja": "Japanese",
    "jpn": "Japanese",
    "zh": "Chinese",
    "ko": "Korean",
    "es": "Spanish",
    "fr": "French",
    "de": "German",
    "it": "Italian",
    "pt": "Portuguese",
    "ru": "Russian",
    "ar": "Arabic",
    "hi": "Hindi",
    "tr": "Turkish",
    "pl": "Polish",
    "nl": "Dutch",
    "sv": "Swedish",
    "no": "Norwegian",
    "fi": "Finnish",
    "da": "Danish",
    "hu": "Hungarian",
    "cs": "Czech",
    "el": "Greek",
}


async def generate_thumbnails(
    video_path: str, out_dir: str, video_id: str, duration_sec: float, count: int = 10
) -> List[str]:
    """Generates `count` thumbnails evenly across the video."""
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    paths: List[str] = []
    if duration_sec <= 0:
        duration_sec = 10.0
    for i in range(count):
        t = duration_sec * (i + 1) / (count + 1)
        out = os.path.join(out_dir, f"{video_id}_thumb_{i}.jpg")
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-y", "-nostdin",
            "-ss", f"{t:.2f}",
            "-i", video_path,
            "-frames:v", "1",
            "-vf", "scale=640:-2",
            "-q:v", "3",
            out,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            await asyncio.wait_for(proc.wait(), timeout=30.0)
        except asyncio.TimeoutError:
            logger.warning("thumbnail %d/%d TIMEOUT on %s — killing", i + 1, count, Path(video_path).name)
            try: proc.kill()
            except Exception: pass
            try: await proc.wait()
            except Exception: pass
            continue
        if os.path.exists(out):
            paths.append(out)
    return paths


# crf + max video bitrate (kbps) per output height + audio bitrate + x264 preset
# `preset` controls encoding SPEED vs compression:
#   veryfast  — ~5-8x real-time (fast like it used to be before compression profiles)
#   fast      — ~3-5x real-time
#   medium    — ~1-2x real-time (ffmpeg default)
#   slow      — ~0.5x real-time (best compression)
ENCODE_PROFILES: Dict[str, dict] = {
    "default":  {"crf": 23, "preset": "veryfast", "caps": {360: 1000, 720: 3500, 1080: 7000, 1152: 8000, 2160: 18000}, "audio": "128k"},
    "original": {"crf": 20, "preset": "slow",     "caps": {360: 1200, 720: 4000, 1080: 8000, 1152: 9000, 2160: 20000}, "audio": "160k"},
    "balanced": {"crf": 23, "preset": "slow",     "caps": {360: 900,  720: 2800, 1080: 5000, 1152: 6000, 2160: 14000}, "audio": "128k"},
    "strong":   {"crf": 25, "preset": "slow",     "caps": {360: 700,  720: 2000, 1080: 3500, 1152: 4200, 2160: 10000}, "audio": "128k"},
    "max":      {"crf": 27, "preset": "slow",     "caps": {360: 500,  720: 1400, 1080: 2500, 1152: 3000, 2160: 7000},  "audio": "96k"},
}
DEFAULT_ENCODE_PROFILE = "default"


async def transcode_to_resolution(
    input_path: str,
    output_path: str,
    target_resolution: str,
    profile: str = DEFAULT_ENCODE_PROFILE,
) -> bool:
    """Transcodes input video to a specific resolution in mp4 (H.264 + AAC).
    Returns True on success.
    """
    if target_resolution not in RESOLUTIONS:
        return False
    w, h = RESOLUTIONS[target_resolution]
    prof = ENCODE_PROFILES.get(profile) or ENCODE_PROFILES[DEFAULT_ENCODE_PROFILE]
    cap = prof["caps"].get(h, 5000)
    preset = prof.get("preset", "slow")
    logger.info(
        "transcode_to_resolution: → %s (%dx%d) profile=%s preset=%s crf=%d maxrate=%dk",
        target_resolution, w, h, profile, preset, prof["crf"], cap,
    )
    vf = f"scale='if(gt(a,{w}/{h}),{w},-2)':'if(gt(a,{w}/{h}),-2,{h})'"
    Path(os.path.dirname(output_path)).mkdir(parents=True, exist_ok=True)
    import tempfile
    tmp_fd, tmp_name = tempfile.mkstemp(
        suffix=f"_{target_resolution}.mp4", prefix=f"rend_",
    )
    os.close(tmp_fd)
    try:
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-y", "-nostdin",
            "-v", "error",
            "-nostats",
            "-i", input_path,
            "-vf", vf,
            "-c:v", "libx264",
            "-preset", preset,
            "-crf", str(prof["crf"]),
            "-maxrate", f"{cap}k",
            "-bufsize", f"{cap * 2}k",
            "-profile:v", "high",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-b:a", prof["audio"],
            "-movflags", "+faststart",
            tmp_name,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        # Hard cap so a hanging ffmpeg can't lock the FFmpeg semaphore forever.
        # Allow 20× realtime (very generous — a slow encode of a 1h episode on
        # a loaded pod rarely exceeds 15× realtime). Minimum 10 minutes so very
        # short videos don't get killed by overhead.
        src_dur = 0.0
        try:
            p = await asyncio.create_subprocess_exec(
                "ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1", input_path,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                out, _ = await asyncio.wait_for(p.communicate(), timeout=15)
                src_dur = float((out or b"0").decode().strip() or 0)
            except asyncio.TimeoutError:
                logger.warning("duration-probe TIMEOUT on %s — killing ffprobe", Path(input_path).name)
                try: p.kill()
                except Exception: pass
                try: await p.wait()
                except Exception: pass
        except Exception:
            src_dur = 0.0
        TRANSCODE_TIMEOUT = max(600.0, src_dur * 20.0)
        try:
            _, err = await asyncio.wait_for(proc.communicate(), timeout=TRANSCODE_TIMEOUT)
        except asyncio.TimeoutError:
            logger.warning(
                "ffmpeg TIMEOUT after %.0fs for %s → %s (src_dur=%.1fs). Killing.",
                TRANSCODE_TIMEOUT, target_resolution, output_path, src_dur,
            )
            try: proc.kill()
            except Exception: pass
            try: await proc.wait()
            except Exception: pass
            try: os.remove(tmp_name)
            except Exception: pass
            return False
        if proc.returncode != 0 or not os.path.exists(tmp_name) or os.path.getsize(tmp_name) == 0:
            tail = (err or b"").decode("utf-8", errors="ignore")[-2000:]
            logger.warning(
                "ffmpeg failed for %s → %s (rc=%s). stderr tail:\n%s",
                target_resolution, output_path, proc.returncode, tail,
            )
            try: os.remove(tmp_name)
            except Exception: pass
            return False
        import shutil as _shutil
        _shutil.move(tmp_name, output_path)
        return os.path.exists(output_path)
    except Exception as e:  # noqa: BLE001
        logger.exception("transcode_to_resolution crashed: %s", e)
        try: os.remove(tmp_name)
        except Exception: pass
        return False


def filter_resolutions_for_source(
    source_height: int, enabled: List[str]
) -> List[str]:
    """Return a single-element list containing the one rendition that best
    matches the source height.

    Policy (per operator request): encode EXACTLY ONE rendition per video —
    the smallest enabled resolution whose height is ≥ `source_height`. If the
    source is taller than every enabled option, we fall back to the tallest
    enabled resolution (no further upscale beyond what's allowed).

    Examples (with all five enabled):
        source 360   → ["360p"]
        source 480   → ["720p"]   (closest-equal-or-greater)
        source 720   → ["720p"]
        source 1080  → ["1080p"]
        source 1152  → ["2048p"]
        source 2160  → ["4096p"]
        source 2500  → ["4096p"]  (tallest enabled)
    """
    valid = [r for r in enabled if r in RESOLUTIONS]
    if not valid:
        return []
    sorted_valid = sorted(valid, key=lambda r: RESOLUTIONS[r][1])  # ascending by height
    tol = 20
    for r in sorted_valid:
        _, h = RESOLUTIONS[r]
        if h + tol >= source_height:
            return [r]
    return [sorted_valid[-1]]


def filter_resolutions_all(
    source_height: int, enabled: List[str]
) -> List[str]:
    """Legacy "encode every enabled resolution ≤ source" filter — kept so a
    specific upload can request the full ladder by setting
    `encode_all_resolutions=True` on the video doc.
    """
    out: List[str] = []
    for r in enabled:
        if r not in RESOLUTIONS:
            continue
        _, h = RESOLUTIONS[r]
        if h <= source_height + 50:
            out.append(r)
    if not out and enabled:
        sorted_enabled = sorted(
            [r for r in enabled if r in RESOLUTIONS],
            key=lambda r: RESOLUTIONS[r][1],
        )
        if sorted_enabled:
            out = [sorted_enabled[0]]
    return out




# ============ 15s / 30s PREVIEW CLIPS ============
# For non-paying users on PRO/VIP videos: we serve a short free preview and
# then show an upsell overlay. The preview is encoded ONCE at upload with
# `-c copy` for speed; if the keyframe layout prevents a clean copy we fall
# back to a tiny re-encode. Max output ~5-20 MB regardless of source size.
async def extract_preview_clip(src_path: str, out_path: str, duration_sec: int = 30) -> bool:
    """Extract the first `duration_sec` seconds of the source into `out_path`.

    Fast path: `-c copy` (no re-encode). Fallback path: libx264 at CRF 24.
    Both paths are wrapped in a hard timeout (90 s) — some corrupted or
    oddly-muxed inputs can make ffmpeg hang forever, which previously
    deadlocked the FFmpeg semaphore and froze the whole encoding queue.
    """
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    PREVIEW_TIMEOUT = 90.0  # seconds

    async def _run_ffmpeg(args: List[str]) -> Tuple[int, bytes]:
        """Spawn ffmpeg + kill it hard if it doesn't exit within PREVIEW_TIMEOUT."""
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, err = await asyncio.wait_for(proc.communicate(), timeout=PREVIEW_TIMEOUT)
            return proc.returncode or 0, err or b""
        except asyncio.TimeoutError:
            logger.warning("preview ffmpeg TIMEOUT after %.0fs → killing (%s)",
                           PREVIEW_TIMEOUT, Path(out_path).name)
            try: proc.kill()
            except Exception: pass
            try: await proc.wait()
            except Exception: pass
            return -1, b"TIMEOUT"
    # ---- Fast path: stream-copy VIDEO, re-encode AUDIO to AAC ------
    # Audio must be re-encoded even in the fast path: many sources use codecs
    # MP4 cannot carry (AC3, DTS, Opus in MKV, FLAC, PCM, etc.) and `-c:a copy`
    # into .mp4 silently drops them → the preview ends up muted. AAC @ 128k is
    # universally compatible and still fast because video is still copied.
    try:
        rc, err = await _run_ffmpeg([
            "ffmpeg", "-y", "-nostdin",
            "-ss", "0",
            "-i", src_path,
            "-t", str(duration_sec),
            "-map", "0:v:0",
            "-map", "0:a:0?",
            "-c:v", "copy",
            "-c:a", "aac",
            "-b:a", "128k",
            "-ac", "2",
            "-movflags", "+faststart",
            str(out),
        ])
        if rc == 0 and out.exists() and out.stat().st_size > 1024:
            logger.info("preview copy OK: %s (%.1f MB)", out.name, out.stat().st_size / 1024 / 1024)
            return True
        logger.info("preview copy failed (rc=%s), falling back to re-encode: %s",
                    rc, err[-200:].decode(errors='replace'))
    except Exception as e:  # noqa: BLE001
        logger.warning("preview copy exception, falling back: %s", e)
    # ---- Fallback: re-encode (always succeeds, hard-capped by timeout) --
    try:
        rc, err = await _run_ffmpeg([
            "ffmpeg", "-y", "-nostdin",
            "-ss", "0",
            "-i", src_path,
            "-t", str(duration_sec),
            "-vf", "scale='min(1280,iw)':-2",
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "24",
            "-c:a", "aac",
            "-b:a", "128k",
            "-movflags", "+faststart",
            str(out),
        ])
        if rc == 0 and out.exists() and out.stat().st_size > 1024:
            logger.info("preview re-encode OK: %s (%.1f MB)", out.name, out.stat().st_size / 1024 / 1024)
            return True
        logger.warning("preview re-encode FAILED rc=%s: %s", rc, err[-400:].decode(errors='replace'))
    except Exception as e:  # noqa: BLE001
        logger.warning("preview re-encode exception: %s", e)
    return False


def plan_trailer_segments(total_sec: float, target_sec: int) -> List[Dict]:
    """Pick 5 (15s) / 6 (30s) random chronological segments spread across the video."""
    import random
    n = 5 if target_sec <= 15 else 6
    seg = round(target_sec / n, 2)
    lo, hi = total_sec * 0.05, total_sec * 0.92
    bucket = (hi - lo) / n
    out = []
    for i in range(n):
        b0 = lo + i * bucket
        start = b0 + random.uniform(0, max(0.0, bucket - seg))
        out.append({"start": round(start, 2), "dur": seg})
    return out


async def extract_trailer_clip(src_path: str, out_path: str, total_sec: float, target_sec: int) -> Optional[List[Dict]]:
    """Build a trailer from random segments. Returns the segment map, or None on failure.
    Falls back to the first `target_sec` seconds when the video is too short."""
    if not total_sec or total_sec < target_sec * 3:
        ok = await extract_preview_clip(src_path, out_path, target_sec)
        return [{"start": 0, "dur": target_sec}] if ok else None
    segs = plan_trailer_segments(total_sec, target_sec)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    async def _run(with_audio: bool) -> bool:
        args = ["ffmpeg", "-y", "-nostdin"]
        for s in segs:
            args += ["-ss", str(s["start"]), "-t", str(s["dur"]), "-i", src_path]
        parts, labels = [], ""
        for i in range(len(segs)):
            parts.append(f"[{i}:v:0]scale='min(1280,iw)':-2,setsar=1,fps=30,format=yuv420p[v{i}]")
            labels += f"[v{i}]"
            if with_audio:
                parts.append(f"[{i}:a:0]aformat=sample_rates=44100:channel_layouts=stereo[a{i}]")
                labels += f"[a{i}]"
        a = 1 if with_audio else 0
        parts.append(f"{labels}concat=n={len(segs)}:v=1:a={a}[v]" + ("[a]" if with_audio else ""))
        args += ["-filter_complex", ";".join(parts), "-map", "[v]"]
        if with_audio:
            args += ["-map", "[a]", "-c:a", "aac", "-b:a", "128k"]
        args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-movflags", "+faststart", str(out)]
        proc = await asyncio.create_subprocess_exec(
            *args, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, err = await asyncio.wait_for(proc.communicate(), timeout=240)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            logger.warning("trailer ffmpeg TIMEOUT: %s", out.name)
            return False
        if proc.returncode == 0 and out.exists() and out.stat().st_size > 1024:
            return True
        logger.info("trailer ffmpeg failed (audio=%s): %s", with_audio, (err or b"")[-300:].decode(errors="replace"))
        return False

    if await _run(True) or await _run(False):
        logger.info("trailer OK: %s (%d segments)", out.name, len(segs))
        return segs
    ok = await extract_preview_clip(src_path, out_path, target_sec)
    return [{"start": 0, "dur": target_sec}] if ok else None
