from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator


CONTAINER_TO_FFMPEG_FORMAT = {
    "mp4": "mp4",
    "ts": "mpegts",
    "flv": "flv",
    "mkv": "matroska",
    "mp3": "mp3",
    "m4a": "ipod",
}

SRT_TIME_RE = re.compile(
    r"^\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})"
)


class AssetBusyError(RuntimeError):
    """Raised when attempting a destructive operation on a locked asset."""


class AssetNotFoundError(LookupError):
    """Raised when the requested asset_id does not exist."""


def _hidden_subprocess_kwargs() -> dict[str, Any]:
    kwargs: dict[str, Any] = {}
    if sys.platform.startswith("win"):
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startupinfo.wShowWindow = 0
        kwargs["startupinfo"] = startupinfo
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return kwargs


def _parse_srt_timestamp(h: str, m: str, s: str, ms: str) -> float:
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0


def _sanitize_filename(value: str, fallback: str = "clip") -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", (value or "").strip()).strip(". ")
    return (cleaned[:80] or fallback)


@dataclass
class MediaAsset:
    id: str
    room_id: str
    platform: str
    anchor_name: str
    title: str
    file_path: str
    raw_path: str = ""
    thumb_path: str = ""
    has_thumb: bool = False
    subtitle_path: str = ""
    has_subtitles: bool = False
    container: str = "mp4"
    codec: str = ""
    width: int = 0
    height: int = 0
    duration_sec: float = 0.0
    size_bytes: int = 0
    status: str = "ready"
    post_progress: int = 0
    post_error: str = ""
    starred: bool = False
    tags: list[str] = field(default_factory=list)
    note: str = ""
    parent_asset_id: str = ""
    clip_range: list[float] | None = None
    created_at: float = 0.0
    updated_at: float = 0.0

    def to_public_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["thumb_url"] = f"/api/recorder/thumb/{self.id}" if self.has_thumb else ""
        data["media_url"] = f"/api/recorder/media/{self.id}" if self.status == "ready" else ""
        data["file_exists"] = bool(self.file_path and Path(self.file_path).is_file())
        return data


class AssetStore:
    """Atomic media asset repository and FFmpeg post-processing engine."""

    def __init__(
        self,
        data_dir: Path,
        ffmpeg_finder: Callable[[], str],
        ffprobe_finder: Callable[[], str],
    ) -> None:
        self._lock = threading.RLock()
        self._ffmpeg_finder = ffmpeg_finder
        self._ffprobe_finder = ffprobe_finder
        self._data_dir = data_dir
        self._recorder_dir = data_dir / "recorder"
        self._assets_file = self._recorder_dir / "assets.json"
        self._thumbs_dir = self._recorder_dir / "thumbs"
        self._assets: dict[str, MediaAsset] = {}
        self._ref_counts: dict[str, int] = {}
        self._load_locked()

    def rebind(self, data_dir: Path) -> None:
        with self._lock:
            self._data_dir = data_dir
            self._recorder_dir = data_dir / "recorder"
            self._assets_file = self._recorder_dir / "assets.json"
            self._thumbs_dir = self._recorder_dir / "thumbs"
            self._assets = {}
            self._ref_counts = {}
            self._load_locked()

    def _load_locked(self) -> None:
        if not self._assets_file.is_file():
            return
        try:
            raw = json.loads(self._assets_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, list):
            return
        loaded: dict[str, MediaAsset] = {}
        for item in raw:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            asset = MediaAsset(
                id=str(item["id"]),
                room_id=str(item.get("room_id", "")),
                platform=str(item.get("platform", "")),
                anchor_name=str(item.get("anchor_name", "")),
                title=str(item.get("title", "")),
                file_path=str(item.get("file_path", "")),
                raw_path=str(item.get("raw_path", "")),
                thumb_path=str(item.get("thumb_path", "")),
                has_thumb=bool(item.get("has_thumb", False)),
                subtitle_path=str(item.get("subtitle_path", "")),
                has_subtitles=bool(item.get("has_subtitles", False)),
                container=str(item.get("container", "mp4")),
                codec=str(item.get("codec", "")),
                width=int(item.get("width", 0) or 0),
                height=int(item.get("height", 0) or 0),
                duration_sec=float(item.get("duration_sec", 0.0) or 0.0),
                size_bytes=int(item.get("size_bytes", 0) or 0),
                status=str(item.get("status", "ready")),
                post_progress=int(item.get("post_progress", 0) or 0),
                post_error=str(item.get("post_error", "")),
                starred=bool(item.get("starred", False)),
                tags=[str(tag) for tag in item.get("tags", []) if isinstance(tag, str) and tag.strip()],
                note=str(item.get("note", "")),
                parent_asset_id=str(item.get("parent_asset_id", "")),
                clip_range=item.get("clip_range") if isinstance(item.get("clip_range"), list) else None,
                created_at=float(item.get("created_at", 0.0) or 0.0),
                updated_at=float(item.get("updated_at", 0.0) or 0.0),
            )
            loaded[asset.id] = asset
        self._assets = loaded

    def _save_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._assets_file.with_suffix(".json.tmp")
        ordered = sorted(self._assets.values(), key=lambda item: item.created_at, reverse=True)
        payload = json.dumps([asdict(item) for item in ordered], ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._assets_file)

    @contextmanager
    def _hold_ref(self, asset_ids: str | list[str]) -> Iterator[None]:
        ids = sorted(set([asset_ids] if isinstance(asset_ids, str) else asset_ids))
        with self._lock:
            for asset_id in ids:
                if asset_id not in self._assets:
                    raise AssetNotFoundError(f"找不到素材：{asset_id}")
            for asset_id in ids:
                self._ref_counts[asset_id] = self._ref_counts.get(asset_id, 0) + 1
        try:
            yield
        finally:
            with self._lock:
                for asset_id in ids:
                    next_count = self._ref_counts.get(asset_id, 0) - 1
                    if next_count <= 0:
                        self._ref_counts.pop(asset_id, None)
                    else:
                        self._ref_counts[asset_id] = next_count

    def is_busy(self, asset_id: str) -> bool:
        with self._lock:
            if self._ref_counts.get(asset_id, 0) > 0:
                return True
            asset = self._assets.get(asset_id)
            return bool(asset and asset.status in {"writing", "processing"})

    def active_processing_count(self) -> int:
        with self._lock:
            return sum(1 for item in self._assets.values() if item.status == "processing")

    def count(self) -> int:
        with self._lock:
            return len(self._assets)

    def probe_media(self, file_path: Path) -> dict[str, Any]:
        if not file_path.is_file() or file_path.stat().st_size <= 0:
            raise RuntimeError("媒体文件为空或不存在。")
        ffprobe = self._ffprobe_finder()
        command = [
            ffprobe,
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(file_path),
        ]
        result = subprocess.run(
            command,
            capture_output=True,
            timeout=15,
            **_hidden_subprocess_kwargs(),
        )
        if result.returncode != 0:
            stderr = result.stderr.decode("utf-8", errors="ignore").strip()
            raise RuntimeError(stderr or "ffprobe 无法识别该媒体文件。")
        try:
            payload = json.loads(result.stdout.decode("utf-8", errors="ignore") or "{}")
        except ValueError as exc:
            raise RuntimeError("ffprobe 返回了无效的 JSON。") from exc
        streams = payload.get("streams") or []
        if not streams:
            raise RuntimeError("媒体文件不包含有效的音视频流。")
        fmt = payload.get("format") or {}
        video_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
        audio_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
        codec = str((video_stream or audio_stream or {}).get("codec_name") or "").lower()
        duration = float(fmt.get("duration") or 0.0)
        if duration <= 0 and video_stream and video_stream.get("duration"):
            duration = float(video_stream.get("duration") or 0.0)
        return {
            "duration_sec": max(0.0, round(duration, 2)),
            "width": int((video_stream or {}).get("width") or 0),
            "height": int((video_stream or {}).get("height") or 0),
            "codec": codec,
            "has_video": video_stream is not None,
            "has_audio": audio_stream is not None,
            "size_bytes": file_path.stat().st_size,
        }

    def extract_thumbnail(self, file_path: Path, asset_id: str) -> Path | None:
        if not file_path.is_file() or file_path.stat().st_size <= 0:
            return None
        self._thumbs_dir.mkdir(parents=True, exist_ok=True)
        target = self._thumbs_dir / f"{asset_id}.jpg"
        part = self._thumbs_dir / f"{asset_id}.jpg.part"
        ffmpeg = self._ffmpeg_finder()
        for seek_sec in ("1", "0"):
            command = [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                seek_sec,
                "-i",
                str(file_path),
                "-frames:v",
                "1",
                "-vf",
                "scale=480:-2",
                "-q:v",
                "6",
                "-f",
                "image2",
                str(part),
            ]
            try:
                proc = subprocess.run(
                    command,
                    capture_output=True,
                    timeout=12,
                    **_hidden_subprocess_kwargs(),
                )
            except (OSError, subprocess.SubprocessError):
                proc = None
            if proc and proc.returncode == 0 and part.is_file() and part.stat().st_size > 0:
                os.replace(part, target)
                return target
            part.unlink(missing_ok=True)
        return None

    def purge_part_files(self, scan_dirs: list[Path] | None = None) -> int:
        """Delete orphaned .part and .concat.txt temp files across known asset directories."""
        cleaned_parts = 0
        dirs_to_scan: set[Path] = {self._thumbs_dir}
        if scan_dirs:
            dirs_to_scan.update(d for d in scan_dirs if d)
        with self._lock:
            for asset in self._assets.values():
                for raw in (asset.file_path, asset.raw_path):
                    if raw:
                        dirs_to_scan.add(Path(raw).parent)

        for directory in dirs_to_scan:
            if not directory.is_dir():
                continue
            for root_dir, _subdirs, files in os.walk(directory):
                for filename in files:
                    if filename.endswith(".part") or filename.endswith(".concat.txt"):
                        try:
                            Path(root_dir, filename).unlink(missing_ok=True)
                            cleaned_parts += 1
                        except OSError:
                            pass
        return cleaned_parts

    def reconcile_on_startup(self, scan_dirs: list[Path] | None = None) -> int:
        """Delete orphan .part files and recover interrupted writing/processing assets."""
        cleaned_parts = self.purge_part_files(scan_dirs)

        with self._lock:
            changed = False
            remove_ids: list[str] = []
            for asset_id, asset in self._assets.items():
                if asset.status not in {"writing", "processing"}:
                    continue
                candidate = self._pick_intact_candidate(asset)
                if candidate is not None:
                    asset.file_path = str(candidate)
                    asset.container = candidate.suffix.lstrip(".").lower() or asset.container
                    asset.post_progress = 0
                    asset.updated_at = time.time()
                    try:
                        meta = self.probe_media(candidate)
                        asset.status = "ready"
                        asset.duration_sec = meta["duration_sec"]
                        asset.width = meta["width"]
                        asset.height = meta["height"]
                        asset.codec = meta["codec"] or asset.codec
                        asset.size_bytes = meta["size_bytes"]
                        if meta["has_video"] and not asset.has_thumb:
                            thumb = self.extract_thumbnail(candidate, asset.id)
                            if thumb:
                                asset.thumb_path = str(thumb)
                                asset.has_thumb = True
                    except Exception:
                        asset.status = "corrupted"
                        asset.size_bytes = candidate.stat().st_size if candidate.exists() else 0
                    changed = True
                else:
                    existing_zero = any(
                        Path(p).is_file() for p in (asset.file_path, asset.raw_path) if p
                    )
                    if existing_zero:
                        asset.status = "corrupted"
                        asset.post_progress = 0
                        asset.updated_at = time.time()
                        changed = True
                    else:
                        remove_ids.append(asset_id)
                        changed = True
            for asset_id in remove_ids:
                self._assets.pop(asset_id, None)
            if changed:
                self._save_locked()
        return cleaned_parts

    @staticmethod
    def _pick_intact_candidate(asset: MediaAsset) -> Path | None:
        for raw in (asset.file_path, asset.raw_path):
            if raw:
                path = Path(raw)
                if path.is_file() and path.stat().st_size > 0:
                    return path
        return None

    def begin_writing_asset(
        self,
        *,
        room_id: str,
        platform: str,
        anchor_name: str,
        title: str,
        file_path: Path,
        container: str,
        subtitle_path: Path | None = None,
    ) -> MediaAsset:
        now = time.time()
        asset = MediaAsset(
            id=uuid.uuid4().hex[:12],
            room_id=room_id,
            platform=platform,
            anchor_name=anchor_name,
            title=title,
            file_path=str(file_path),
            raw_path=str(file_path),
            subtitle_path=str(subtitle_path) if subtitle_path else "",
            has_subtitles=False,
            container=container.lower(),
            status="writing",
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            self._assets[asset.id] = asset
            self._ref_counts[asset.id] = self._ref_counts.get(asset.id, 0) + 1
            self._save_locked()
        return asset

    def finish_writing_asset(
        self,
        primary_asset_id: str,
        produced_files: list[Path],
    ) -> list[MediaAsset]:
        valid_files = [path for path in produced_files if path.is_file() and path.stat().st_size > 0]
        with self._lock:
            primary = self._assets.get(primary_asset_id)
            next_ref = self._ref_counts.get(primary_asset_id, 0) - 1
            if next_ref <= 0:
                self._ref_counts.pop(primary_asset_id, None)
            else:
                self._ref_counts[primary_asset_id] = next_ref
            if primary is None:
                return []
            if not valid_files:
                self._assets.pop(primary_asset_id, None)
                self._save_locked()
                return []

        published: list[MediaAsset] = []
        now = time.time()
        for index, file_path in enumerate(valid_files):
            container = file_path.suffix.lstrip(".").lower() or "ts"
            srt_candidate = file_path.with_suffix(".srt")
            has_srt = srt_candidate.is_file() and srt_candidate.stat().st_size > 0
            try:
                meta = self.probe_media(file_path)
                status = "ready"
            except Exception:
                meta = {
                    "duration_sec": 0.0,
                    "width": 0,
                    "height": 0,
                    "codec": "",
                    "has_video": container not in {"mp3", "m4a"},
                    "has_audio": True,
                    "size_bytes": file_path.stat().st_size,
                }
                status = "corrupted"

            target_id = primary_asset_id if index == 0 else uuid.uuid4().hex[:12]
            thumb_path = self.extract_thumbnail(file_path, target_id) if (status == "ready" and meta["has_video"]) else None

            with self._lock:
                if index == 0:
                    asset = self._assets[primary_asset_id]
                else:
                    asset = MediaAsset(
                        id=target_id,
                        room_id=primary.room_id,
                        platform=primary.platform,
                        anchor_name=primary.anchor_name,
                        title=primary.title,
                        file_path=str(file_path),
                        raw_path=str(file_path),
                        created_at=now + index * 0.01,
                        updated_at=now,
                    )
                    self._assets[target_id] = asset
                asset.file_path = str(file_path)
                asset.raw_path = str(file_path)
                asset.container = container
                asset.codec = meta["codec"]
                asset.width = meta["width"]
                asset.height = meta["height"]
                asset.duration_sec = meta["duration_sec"]
                asset.size_bytes = meta["size_bytes"]
                asset.status = status
                asset.has_subtitles = has_srt
                asset.subtitle_path = str(srt_candidate) if has_srt else ""
                asset.has_thumb = thumb_path is not None
                asset.thumb_path = str(thumb_path) if thumb_path else ""
                asset.updated_at = time.time()
                published.append(asset)
            with self._lock:
                self._save_locked()
        return published

    def remux_asset_to_mp4(
        self,
        asset_id: str,
        *,
        reencode_h264: bool = False,
        delete_raw: bool = True,
    ) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._ref_counts.get(asset_id, 0) > 0 or asset.status in {"writing", "processing"}:
                raise AssetBusyError("素材当前正在占用中，无法转封装。")
            src_path = Path(asset.raw_path or asset.file_path)
            if not src_path.is_file() or src_path.stat().st_size <= 0:
                raise RuntimeError("原始录制文件不存在或为空。")
            if reencode_h264 and src_path.suffix.lower() == ".mp4":
                target_path = src_path.with_name(f"{src_path.stem}_h264.mp4")
            elif src_path.suffix.lower() != ".mp4":
                target_path = src_path.with_suffix(".mp4")
            else:
                target_path = src_path.with_name(f"{src_path.stem}_remux.mp4")
            part_path = target_path.with_name(f"{target_path.name}.part")
            duration_hint = asset.duration_sec

        with self._hold_ref(asset_id):
            with self._lock:
                current = self._assets[asset_id]
                current.status = "processing"
                current.post_progress = 0
                current.post_error = ""
                current.updated_at = time.time()
                self._save_locked()

            ffmpeg = self._ffmpeg_finder()
            command = [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-progress",
                "pipe:1",
                "-nostats",
                "-i",
                str(src_path),
                "-map",
                "0:v?",
                "-map",
                "0:a?",
            ]
            if reencode_h264:
                command.extend([
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "23",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "192k",
                ])
            else:
                command.extend(["-c", "copy"])
            command.extend(["-movflags", "+faststart", "-f", "mp4", str(part_path)])

            try:
                proc = subprocess.Popen(
                    command,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="ignore",
                    **_hidden_subprocess_kwargs(),
                )
                assert proc.stdout is not None
                for raw_line in proc.stdout:
                    if raw_line.startswith("out_time_us=") and duration_hint > 0:
                        try:
                            out_us = int(raw_line.split("=", 1)[1].strip())
                            pct = min(99, max(1, int((out_us / 1_000_000.0) / duration_hint * 100)))
                            with self._lock:
                                if asset_id in self._assets:
                                    self._assets[asset_id].post_progress = pct
                        except ValueError:
                            pass
                stderr_text = proc.stderr.read() if proc.stderr else ""
                for pipe in (proc.stdout, proc.stderr):
                    if pipe is not None:
                        try:
                            pipe.close()
                        except (OSError, ValueError):
                            pass
                returncode = proc.wait()
                if returncode != 0:
                    raise RuntimeError(stderr_text.strip() or f"FFmpeg 转封装失败 (exit {returncode})")
                if not part_path.is_file() or part_path.stat().st_size <= 0:
                    raise RuntimeError("生成的临时 MP4 文件为空。")

                meta = self.probe_media(part_path)
                os.replace(part_path, target_path)
                thumb = self.extract_thumbnail(target_path, asset_id) if meta["has_video"] else None

                with self._lock:
                    published = self._assets[asset_id]
                    published.file_path = str(target_path)
                    published.container = "mp4"
                    published.codec = meta["codec"] or published.codec
                    published.width = meta["width"]
                    published.height = meta["height"]
                    published.duration_sec = meta["duration_sec"]
                    published.size_bytes = meta["size_bytes"]
                    published.status = "ready"
                    published.post_progress = 100
                    published.post_error = ""
                    if thumb:
                        published.thumb_path = str(thumb)
                        published.has_thumb = True
                    published.updated_at = time.time()
                    self._save_locked()

                if delete_raw and src_path != target_path and src_path.is_file():
                    try:
                        src_path.unlink()
                        with self._lock:
                            if asset_id in self._assets:
                                self._assets[asset_id].raw_path = ""
                                self._save_locked()
                    except OSError:
                        pass

                with self._lock:
                    return self._assets[asset_id].to_public_dict()
            except Exception as exc:
                part_path.unlink(missing_ok=True)
                with self._lock:
                    if asset_id in self._assets:
                        rollback = self._assets[asset_id]
                        rollback.status = "ready"
                        rollback.post_progress = 0
                        rollback.post_error = str(exc)
                        rollback.updated_at = time.time()
                        self._save_locked()
                raise

    def trim_asset(
        self,
        asset_id: str,
        start_sec: float,
        end_sec: float,
        *,
        title: str = "",
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        if start_sec < 0 or end_sec <= start_sec:
            raise ValueError("截取时间范围无效，结束时间必须大于开始时间。")
        with self._lock:
            source = self._assets.get(asset_id)
            if source is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if source.status != "ready":
                raise AssetBusyError("仅可截取已就绪状态的素材。")
            src_path = Path(source.file_path)
            if not src_path.is_file():
                raise RuntimeError("源素材文件不存在。")
            ext = src_path.suffix.lstrip(".").lower() or source.container or "mp4"
            fmt = CONTAINER_TO_FFMPEG_FORMAT.get(ext)
            if not fmt:
                raise RuntimeError(f"暂不支持对 {ext} 容器进行无损截取。")
            clip_id = uuid.uuid4().hex[:12]
            safe_stem = _sanitize_filename(title or f"{src_path.stem}_clip_{int(start_sec)}-{int(end_sec)}")
            out_path = src_path.with_name(f"{safe_stem}_{clip_id[:6]}.{ext}")
            part_path = out_path.with_name(f"{out_path.name}.part")

        with self._hold_ref(asset_id):
            ffmpeg = self._ffmpeg_finder()
            command = [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{start_sec:.3f}",
                "-to",
                f"{end_sec:.3f}",
                "-i",
                str(src_path),
                "-map",
                "0:v?",
                "-map",
                "0:a?",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
            ]
            if fmt == "mp4":
                command.extend(["-movflags", "+faststart"])
            command.extend(["-f", fmt, str(part_path)])

            try:
                proc = subprocess.run(
                    command,
                    capture_output=True,
                    timeout=180,
                    **_hidden_subprocess_kwargs(),
                )
                if proc.returncode != 0:
                    stderr = proc.stderr.decode("utf-8", errors="ignore").strip()
                    raise RuntimeError(stderr or f"FFmpeg 截取失败 (exit {proc.returncode})")
                if not part_path.is_file() or part_path.stat().st_size <= 0:
                    raise RuntimeError("截取产物为空，请扩大截取区间后重试。")
                meta = self.probe_media(part_path)
                os.replace(part_path, out_path)
                thumb = self.extract_thumbnail(out_path, clip_id) if meta["has_video"] else None
                now = time.time()
                clip = MediaAsset(
                    id=clip_id,
                    room_id=source.room_id,
                    platform=source.platform,
                    anchor_name=source.anchor_name,
                    title=title.strip() or f"{source.title or source.anchor_name} (片段)",
                    file_path=str(out_path),
                    thumb_path=str(thumb) if thumb else "",
                    has_thumb=thumb is not None,
                    container=ext,
                    codec=meta["codec"] or source.codec,
                    width=meta["width"],
                    height=meta["height"],
                    duration_sec=meta["duration_sec"],
                    size_bytes=meta["size_bytes"],
                    status="ready",
                    tags=[str(t).strip() for t in (tags or []) if str(t).strip()],
                    parent_asset_id=source.id,
                    clip_range=[round(start_sec, 2), round(end_sec, 2)],
                    created_at=now,
                    updated_at=now,
                )
                with self._lock:
                    self._assets[clip.id] = clip
                    self._save_locked()
                    return clip.to_public_dict()
            except Exception:
                part_path.unlink(missing_ok=True)
                raise

    def concat_assets(self, asset_ids: list[str], title: str = "") -> dict[str, Any]:
        ordered_ids: list[str] = []
        for aid in asset_ids:
            if isinstance(aid, str) and aid and aid not in ordered_ids:
                ordered_ids.append(aid)
        if len(ordered_ids) < 2:
            raise ValueError("至少需要选择 2 个素材才能合并。")

        with self._lock:
            sources: list[MediaAsset] = []
            for aid in ordered_ids:
                item = self._assets.get(aid)
                if item is None:
                    raise AssetNotFoundError(f"找不到素材：{aid}")
                if item.status != "ready":
                    raise AssetBusyError("选中的素材正在处理中，暂无法合并。")
                if not Path(item.file_path).is_file():
                    raise RuntimeError(f"素材文件不存在：{item.file_path}")
                sources.append(item)
            containers = {item.container.lower() for item in sources}
            if len(containers) != 1:
                raise ValueError("无损合并要求选中素材具有相同容器格式，请先统一转为 MP4。")
            ext = next(iter(containers))
            fmt = CONTAINER_TO_FFMPEG_FORMAT.get(ext)
            if not fmt:
                raise ValueError(f"暂不支持合并 {ext} 容器。")
            first = sources[0]
            first_path = Path(first.file_path)
            merged_id = uuid.uuid4().hex[:12]
            safe_stem = _sanitize_filename(title or f"{first.anchor_name}_merged")
            out_path = first_path.with_name(f"{safe_stem}_{merged_id[:6]}.{ext}")
            part_path = out_path.with_name(f"{out_path.name}.part")
            list_path = out_path.with_name(f"{out_path.name}.concat.txt")

        with self._hold_ref(ordered_ids):
            try:
                lines = []
                for src in sources:
                    resolved = str(Path(src.file_path).resolve()).replace("\\", "/").replace("'", "'\\''")
                    lines.append(f"file '{resolved}'")
                list_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

                ffmpeg = self._ffmpeg_finder()
                command = [
                    ffmpeg,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "concat",
                    "-safe",
                    "0",
                    "-i",
                    str(list_path),
                    "-map",
                    "0:v?",
                    "-map",
                    "0:a?",
                    "-c",
                    "copy",
                ]
                if fmt == "mp4":
                    command.extend(["-movflags", "+faststart"])
                command.extend(["-f", fmt, str(part_path)])

                proc = subprocess.run(
                    command,
                    capture_output=True,
                    timeout=300,
                    **_hidden_subprocess_kwargs(),
                )
                if proc.returncode != 0:
                    stderr = proc.stderr.decode("utf-8", errors="ignore").strip()
                    raise RuntimeError(stderr or f"FFmpeg 合并失败 (exit {proc.returncode})")
                if not part_path.is_file() or part_path.stat().st_size <= 0:
                    raise RuntimeError("合并产物为空。")

                meta = self.probe_media(part_path)
                os.replace(part_path, out_path)
                thumb = self.extract_thumbnail(out_path, merged_id) if meta["has_video"] else None
                now = time.time()
                merged = MediaAsset(
                    id=merged_id,
                    room_id=first.room_id,
                    platform=first.platform,
                    anchor_name=first.anchor_name,
                    title=title.strip() or f"{first.anchor_name} 合并 ({len(sources)} 段)",
                    file_path=str(out_path),
                    thumb_path=str(thumb) if thumb else "",
                    has_thumb=thumb is not None,
                    container=ext,
                    codec=meta["codec"] or first.codec,
                    width=meta["width"],
                    height=meta["height"],
                    duration_sec=meta["duration_sec"],
                    size_bytes=meta["size_bytes"],
                    status="ready",
                    created_at=now,
                    updated_at=now,
                )
                with self._lock:
                    self._assets[merged.id] = merged
                    self._save_locked()
                    return merged.to_public_dict()
            except Exception:
                part_path.unlink(missing_ok=True)
                raise
            finally:
                list_path.unlink(missing_ok=True)

    def update_asset(
        self,
        asset_id: str,
        *,
        title: str | None = None,
        starred: bool | None = None,
        tags: list[str] | None = None,
        note: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if title is not None:
                asset.title = str(title).strip()
            if starred is not None:
                asset.starred = bool(starred)
            if tags is not None:
                seen: list[str] = []
                for raw in tags:
                    tag = str(raw).strip()
                    if tag and tag not in seen:
                        seen.append(tag)
                asset.tags = seen
            if note is not None:
                asset.note = str(note)
            asset.updated_at = time.time()
            self._save_locked()
            return asset.to_public_dict()

    def batch_update(
        self,
        asset_ids: list[str],
        *,
        starred: bool | None = None,
        add_tags: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        updated: list[dict[str, Any]] = []
        with self._lock:
            for aid in asset_ids:
                asset = self._assets.get(aid)
                if asset is None:
                    continue
                if starred is not None:
                    asset.starred = bool(starred)
                if add_tags:
                    for raw in add_tags:
                        tag = str(raw).strip()
                        if tag and tag not in asset.tags:
                            asset.tags.append(tag)
                asset.updated_at = time.time()
                updated.append(asset.to_public_dict())
            if updated:
                self._save_locked()
        return updated

    def delete_asset(self, asset_id: str, permanent: bool = False) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._ref_counts.get(asset_id, 0) > 0 or asset.status in {"writing", "processing"}:
                raise AssetBusyError("该素材正在录制或后处理中，暂时无法删除。")

            file_paths: list[str] = []
            for candidate in (asset.file_path, asset.raw_path, asset.subtitle_path):
                if candidate and candidate not in file_paths and Path(candidate).is_file():
                    file_paths.append(candidate)

            thumb = Path(asset.thumb_path) if asset.thumb_path else self._thumbs_dir / f"{asset_id}.jpg"
            self._assets.pop(asset_id, None)
            self._save_locked()

        if thumb.is_file():
            thumb.unlink(missing_ok=True)
        if permanent:
            for file_path in file_paths:
                try:
                    Path(file_path).unlink(missing_ok=True)
                except OSError:
                    pass
        return {"ok": True, "id": asset_id, "file_paths": file_paths}

    def list_assets(
        self,
        *,
        room_id: str = "",
        platform: str = "",
        container: str = "",
        starred: bool | None = None,
        tag: str = "",
        q: str = "",
    ) -> list[dict[str, Any]]:
        room_filter = room_id.strip()
        platform_filter = platform.strip()
        container_filter = container.strip().lower()
        tag_filter = tag.strip().lower()
        query = q.strip().lower()

        with self._lock:
            items = sorted(self._assets.values(), key=lambda item: item.created_at, reverse=True)
            results: list[dict[str, Any]] = []
            for item in items:
                if room_filter and item.room_id != room_filter:
                    continue
                if platform_filter and item.platform != platform_filter:
                    continue
                if container_filter and item.container.lower() != container_filter:
                    continue
                if starred is not None and item.starred is not starred:
                    continue
                if tag_filter and not any(t.lower() == tag_filter for t in item.tags):
                    continue
                if query:
                    haystack = " ".join([
                        item.anchor_name,
                        item.title,
                        item.platform,
                        item.note,
                        *item.tags,
                    ]).lower()
                    if query not in haystack:
                        continue
                results.append(item.to_public_dict())
            return results

    def get_asset(self, asset_id: str) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            return asset.to_public_dict()

    def resolve_media_path(self, asset_id: str) -> Path:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None or not asset.file_path:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            path = Path(asset.file_path)
            if not path.is_file():
                raise AssetNotFoundError(f"素材文件不存在：{asset_id}")
            return path

    def resolve_thumb_path(self, asset_id: str) -> Path:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            path = Path(asset.thumb_path) if asset.thumb_path else self._thumbs_dir / f"{asset_id}.jpg"
            if not path.is_file():
                raise AssetNotFoundError(f"缩略图不存在：{asset_id}")
            return path

    def parse_subtitles(self, asset_id: str) -> list[dict[str, Any]]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            srt_path = Path(asset.subtitle_path) if asset.subtitle_path else None
            if not srt_path or not srt_path.is_file():
                return []
        text = srt_path.read_text(encoding="utf-8", errors="ignore")
        cues: list[dict[str, Any]] = []
        blocks = re.split(r"\r?\n\s*\r?\n", text.strip())
        for block in blocks:
            lines = [line.strip() for line in block.splitlines() if line.strip()]
            if len(lines) < 2:
                continue
            time_idx = 1 if SRT_TIME_RE.match(lines[1]) else (0 if SRT_TIME_RE.match(lines[0]) else -1)
            if time_idx < 0:
                continue
            match = SRT_TIME_RE.match(lines[time_idx])
            if not match:
                continue
            start_sec = _parse_srt_timestamp(*match.groups()[:4])
            end_sec = _parse_srt_timestamp(*match.groups()[4:])
            body = " ".join(lines[time_idx + 1 :])
            idx_num = len(cues) + 1
            if time_idx == 1 and lines[0].isdigit():
                idx_num = int(lines[0])
            cues.append({
                "index": idx_num,
                "start_sec": round(start_sec, 3),
                "end_sec": round(end_sec, 3),
                "text": body,
            })
        return cues
