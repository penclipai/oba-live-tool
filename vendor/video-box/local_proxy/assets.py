from __future__ import annotations

import json
import os
import re
import shutil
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
    "mov": "mov",
    "webm": "webm",
    "mp3": "mp3",
    "m4a": "ipod",
}

SCAN_MEDIA_EXTENSIONS = {".mp4", ".ts", ".flv", ".mkv", ".mov", ".webm", ".mp3", ".m4a"}
IGNORED_DIR_NAMES = {"$recycle.bin", "system volume information", "__pycache__"}

SRT_TIME_RE = re.compile(
    r"^\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})"
)


class AssetBusyError(RuntimeError):
    """Raised when attempting a destructive operation on a locked asset."""


class AssetNotFoundError(LookupError):
    """Raised when the requested asset_id does not exist."""


def _canonical_path(raw: str | Path) -> Path:
    return Path(raw).expanduser().resolve(strict=False)


def _norm_key(path: str | Path) -> str:
    return os.path.normcase(os.path.normpath(str(_canonical_path(path))))


def _is_within_dir(target: Path, root: Path) -> bool:
    try:
        t_key = _norm_key(target)
        r_key = _norm_key(root)
        return os.path.commonpath([t_key, r_key]) == r_key
    except ValueError:
        return False


def _validate_folder_name(raw: str) -> str:
    name = (raw or "").strip().strip(". ")
    if not name or name in {".", ".."}:
        raise ValueError("文件夹名称不能为空。")
    if any(sep in name for sep in ("/", "\\")):
        raise ValueError("文件夹名称不能包含路径分隔符。")
    if re.search(r'[<>:"|?*\x00-\x1f]', name):
        raise ValueError("文件夹名称包含系统不支持的特殊字符。")
    return name[:80]


def _unique_target_path(target_dir: Path, filename: str) -> Path:
    candidate = target_dir / filename
    if not candidate.exists():
        return candidate
    stem = Path(filename).stem
    suffix = Path(filename).suffix
    idx = 1
    while True:
        alt = target_dir / f"{stem}_{idx}{suffix}"
        if not alt.exists():
            return alt
        idx += 1


def _atomic_copy_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    part = dst.with_name(f"{dst.name}.part")
    try:
        with src.open("rb") as rfp, part.open("wb") as wfp:
            shutil.copyfileobj(rfp, wfp, length=1024 * 1024)
            wfp.flush()
            os.fsync(wfp.fileno())
        os.replace(part, dst)
    except Exception:
        part.unlink(missing_ok=True)
        raise


def _atomic_move_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.replace(src, dst)
        return
    except OSError:
        _atomic_copy_file(src, dst)
        src.unlink()


@dataclass
class AssetDirectory:
    id: str
    name: str
    path: str
    is_default: bool = False
    created_at: float = 0.0
    last_scanned_at: float = 0.0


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
    file_mtime_ns: int = 0
    source: str = "recorded"
    created_at: float = 0.0
    updated_at: float = 0.0

    def to_public_dict(
        self,
        *,
        directory_id: str = "",
        relative_dir: str = "",
    ) -> dict[str, Any]:
        data = asdict(self)
        version = int(self.updated_at * 1000) if self.updated_at else 0
        data["thumb_url"] = f"/api/recorder/thumb/{self.id}?v={version}" if self.has_thumb else ""
        data["media_url"] = f"/api/recorder/media/{self.id}" if self.status == "ready" else ""
        file_obj = Path(self.file_path) if self.file_path else None
        data["file_exists"] = bool(file_obj and file_obj.is_file())
        data["directory_id"] = directory_id
        data["folder_path"] = str(file_obj.parent) if file_obj and self.file_path else ""
        data["relative_dir"] = relative_dir
        data["file_name"] = file_obj.name if file_obj and self.file_path else ""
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
        self._scan_lock = threading.Lock()
        self._ffmpeg_finder = ffmpeg_finder
        self._ffprobe_finder = ffprobe_finder
        self._data_dir = data_dir
        self._recorder_dir = data_dir / "recorder"
        self._assets_file = self._recorder_dir / "assets.json"
        self._directories_file = self._recorder_dir / "directories.json"
        self._thumbs_dir = self._recorder_dir / "thumbs"
        self._assets: dict[str, MediaAsset] = {}
        self._directories: dict[str, AssetDirectory] = {}
        self._default_dir = AssetDirectory(
            id="default",
            name="默认录制目录",
            path=str(_canonical_path(data_dir / "recordings")),
            is_default=True,
            created_at=0.0,
            last_scanned_at=0.0,
        )
        self._ref_counts: dict[str, int] = {}
        self._load_directories_locked()
        self._load_locked()

    def rebind(self, data_dir: Path) -> None:
        with self._lock:
            self._data_dir = data_dir
            self._recorder_dir = data_dir / "recorder"
            self._assets_file = self._recorder_dir / "assets.json"
            self._directories_file = self._recorder_dir / "directories.json"
            self._thumbs_dir = self._recorder_dir / "thumbs"
            self._assets = {}
            self._directories = {}
            self._default_dir = AssetDirectory(
                id="default",
                name="默认录制目录",
                path=str(_canonical_path(data_dir / "recordings")),
                is_default=True,
                created_at=0.0,
                last_scanned_at=0.0,
            )
            self._ref_counts = {}
            self._load_directories_locked()
            self._load_locked()

    def _load_directories_locked(self) -> None:
        if not self._directories_file.is_file():
            return
        try:
            raw = json.loads(self._directories_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, list):
            return
        loaded: dict[str, AssetDirectory] = {}
        for item in raw:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            dir_id = str(item["id"])
            if dir_id == "default" or item.get("is_default"):
                if str(item.get("name", "")).strip():
                    self._default_dir.name = str(item["name"]).strip()
                self._default_dir.last_scanned_at = float(item.get("last_scanned_at", 0.0) or 0.0)
                continue
            raw_path = str(item.get("path", "")).strip()
            if not raw_path:
                continue
            canonical = _canonical_path(raw_path)
            loaded[dir_id] = AssetDirectory(
                id=dir_id,
                name=str(item.get("name", "")).strip() or canonical.name or str(canonical),
                path=str(canonical),
                is_default=False,
                created_at=float(item.get("created_at", 0.0) or 0.0),
                last_scanned_at=float(item.get("last_scanned_at", 0.0) or 0.0),
            )
        self._directories = loaded

    def _save_directories_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._directories_file.with_suffix(".json.tmp")
        ordered = [self._default_dir] + sorted(
            self._directories.values(), key=lambda item: item.created_at
        )
        payload = json.dumps([asdict(item) for item in ordered], ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._directories_file)

    def set_default_directory(self, save_dir: Path) -> None:
        canonical = _canonical_path(save_dir)
        with self._lock:
            self._default_dir.path = str(canonical)
            colliding = [
                dir_id
                for dir_id, entry in self._directories.items()
                if _is_within_dir(Path(entry.path), canonical)
                or _is_within_dir(canonical, Path(entry.path))
            ]
            for dir_id in colliding:
                self._directories.pop(dir_id, None)
            if colliding:
                self._save_directories_locked()

    def all_directory_paths(self) -> list[Path]:
        with self._lock:
            return [Path(self._default_dir.path)] + [
                Path(entry.path) for entry in self._directories.values()
            ]

    def _all_roots_locked(self) -> list[AssetDirectory]:
        return [self._default_dir] + sorted(
            self._directories.values(), key=lambda item: item.created_at
        )

    def _resolve_owner_directory_locked(
        self, target_path: str | Path
    ) -> tuple[AssetDirectory | None, str]:
        if not target_path:
            return None, ""
        target = _canonical_path(target_path)
        best: AssetDirectory | None = None
        best_len = -1
        for entry in self._all_roots_locked():
            root = Path(entry.path)
            if _is_within_dir(target, root):
                key_len = len(_norm_key(root))
                if key_len > best_len:
                    best = entry
                    best_len = key_len
        if best is None:
            return None, ""
        try:
            rel = target.relative_to(Path(best.path))
            rel_str = "" if str(rel) == "." else rel.as_posix()
        except ValueError:
            rel_str = ""
        return best, rel_str

    def _serialize_asset_locked(self, asset: MediaAsset) -> dict[str, Any]:
        folder = Path(asset.file_path).parent if asset.file_path else None
        owner, rel_dir = (
            self._resolve_owner_directory_locked(folder)
            if folder is not None
            else (None, "")
        )
        return asset.to_public_dict(
            directory_id=owner.id if owner else "external",
            relative_dir=rel_dir,
        )

    def is_registered_directory_path(self, raw_path: str) -> bool:
        if not raw_path:
            return False
        target = _canonical_path(raw_path)
        with self._lock:
            return any(_is_within_dir(target, Path(entry.path)) for entry in self._all_roots_locked())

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
                file_mtime_ns=int(item.get("file_mtime_ns", 0) or 0),
                source=str(
                    item.get("source")
                    or ("clip" if item.get("parent_asset_id") else "recorded")
                ),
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

    def extract_thumbnail(
        self,
        file_path: Path,
        asset_id: str,
        *,
        seek_sec: float | None = None,
    ) -> Path | None:
        if not file_path.is_file() or file_path.stat().st_size <= 0:
            return None
        self._thumbs_dir.mkdir(parents=True, exist_ok=True)
        target = self._thumbs_dir / f"{asset_id}.jpg"
        part = self._thumbs_dir / f"{asset_id}.jpg.part"
        ffmpeg = self._ffmpeg_finder()
        seek_candidates = (
            [f"{max(0.0, seek_sec):.3f}", "1", "0"]
            if seek_sec is not None
            else ["1", "0"]
        )
        for seek_val in seek_candidates:
            command = [
                ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                seek_val,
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
            for root_dir in self.all_directory_paths():
                dirs_to_scan.add(root_dir)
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
                        try:
                            asset.file_mtime_ns = candidate.stat().st_mtime_ns
                        except OSError:
                            pass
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
                try:
                    asset.file_mtime_ns = file_path.stat().st_mtime_ns
                except OSError:
                    pass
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
                    try:
                        published.file_mtime_ns = target_path.stat().st_mtime_ns
                    except OSError:
                        pass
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
                    return self._serialize_asset_locked(self._assets[asset_id])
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
                try:
                    mtime_ns = out_path.stat().st_mtime_ns
                except OSError:
                    mtime_ns = 0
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
                    file_mtime_ns=mtime_ns,
                    source="clip",
                    created_at=now,
                    updated_at=now,
                )
                with self._lock:
                    self._assets[clip.id] = clip
                    self._save_locked()
                    return self._serialize_asset_locked(clip)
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
                try:
                    mtime_ns = out_path.stat().st_mtime_ns
                except OSError:
                    mtime_ns = 0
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
                    file_mtime_ns=mtime_ns,
                    source="merged",
                    created_at=now,
                    updated_at=now,
                )
                with self._lock:
                    self._assets[merged.id] = merged
                    self._save_locked()
                    return self._serialize_asset_locked(merged)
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
            return self._serialize_asset_locked(asset)

    def batch_update(
        self,
        asset_ids: list[str],
        *,
        starred: bool | None = None,
        add_tags: list[str] | None = None,
        remove_tags: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        updated: list[dict[str, Any]] = []
        remove_set = {str(t).strip().lower() for t in (remove_tags or []) if str(t).strip()}
        with self._lock:
            for aid in asset_ids:
                asset = self._assets.get(aid)
                if asset is None:
                    continue
                if starred is not None:
                    asset.starred = bool(starred)
                if remove_set:
                    asset.tags = [t for t in asset.tags if t.lower() not in remove_set]
                if add_tags:
                    for raw in add_tags:
                        tag = str(raw).strip()
                        if tag and tag not in asset.tags:
                            asset.tags.append(tag)
                asset.updated_at = time.time()
                updated.append(self._serialize_asset_locked(asset))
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

    def list_directories(self) -> list[dict[str, Any]]:
        with self._lock:
            roots = [
                AssetDirectory(
                    id=entry.id,
                    name=entry.name,
                    path=entry.path,
                    is_default=entry.is_default,
                    created_at=entry.created_at,
                    last_scanned_at=entry.last_scanned_at,
                )
                for entry in self._all_roots_locked()
            ]
            assets_snapshot = list(self._assets.values())

        assets_by_root: dict[str, list[tuple[MediaAsset, Path | None, str]]] = {
            r.id: [] for r in roots
        }
        for asset in assets_snapshot:
            file_obj = Path(asset.file_path) if asset.file_path else None
            parent = file_obj.parent if file_obj and asset.file_path else None
            best_root: AssetDirectory | None = None
            best_len = -1
            rel_str = ""
            if parent is not None:
                for root in roots:
                    root_path = Path(root.path)
                    if _is_within_dir(parent, root_path):
                        klen = len(_norm_key(root_path))
                        if klen > best_len:
                            best_root = root
                            best_len = klen
                if best_root is not None:
                    try:
                        rel = _canonical_path(parent).relative_to(_canonical_path(best_root.path))
                        rel_str = "" if str(rel) == "." else rel.as_posix()
                    except ValueError:
                        rel_str = ""
            if best_root is not None:
                assets_by_root[best_root.id].append((asset, parent, rel_str))

        results: list[dict[str, Any]] = []
        for root in roots:
            root_path = Path(root.path)
            accessible = root_path.is_dir()
            disk_dirs: list[tuple[str, str, int]] = []
            if accessible:
                for cur_dir, dirnames, _files in os.walk(root_path):
                    cur_path = Path(cur_dir)
                    try:
                        rel = cur_path.relative_to(root_path)
                        depth = 0 if str(rel) == "." else len(rel.parts)
                    except ValueError:
                        dirnames[:] = []
                        continue
                    if depth >= 6:
                        dirnames[:] = []
                        continue
                    filtered = [
                        d
                        for d in sorted(dirnames)
                        if not d.startswith(".") and d.lower() not in IGNORED_DIR_NAMES
                    ]
                    dirnames[:] = filtered
                    for sub_name in filtered:
                        sub_path = cur_path / sub_name
                        sub_rel = sub_path.relative_to(root_path).as_posix()
                        disk_dirs.append((sub_rel, str(sub_path), depth + 1))

            root_items = assets_by_root[root.id]
            missing_count = sum(
                1 for item, _p, _r in root_items if not item.file_path or not Path(item.file_path).is_file()
            )
            direct_root_count = sum(1 for _item, _p, rel in root_items if rel == "")
            total_bytes = sum(item.size_bytes for item, _p, _r in root_items)

            subfolder_nodes: list[dict[str, Any]] = []
            for sub_rel, sub_full, depth in sorted(disk_dirs, key=lambda x: x[0].lower()):
                prefix = f"{sub_rel}/"
                sub_direct = 0
                sub_total = 0
                sub_bytes = 0
                for item, _p, item_rel in root_items:
                    if item_rel == sub_rel:
                        sub_direct += 1
                        sub_total += 1
                        sub_bytes += item.size_bytes
                    elif item_rel.startswith(prefix):
                        sub_total += 1
                        sub_bytes += item.size_bytes
                subfolder_nodes.append({
                    "name": Path(sub_full).name,
                    "path": sub_full,
                    "relative_path": sub_rel,
                    "depth": depth,
                    "asset_count": sub_total,
                    "direct_count": sub_direct,
                    "total_bytes": sub_bytes,
                })

            results.append({
                "id": root.id,
                "name": root.name,
                "path": root.path,
                "is_default": root.is_default,
                "accessible": accessible,
                "asset_count": len(root_items),
                "direct_count": direct_root_count,
                "missing_count": missing_count,
                "total_bytes": total_bytes,
                "created_at": root.created_at,
                "last_scanned_at": root.last_scanned_at,
                "subfolders": subfolder_nodes,
            })
        return results

    def add_directory(
        self,
        raw_path: str,
        *,
        name: str = "",
        auto_scan: bool = True,
    ) -> dict[str, Any]:
        text = (raw_path or "").strip()
        if not text:
            raise ValueError("请选择有效的目录路径。")
        target = _canonical_path(text)
        if not target.is_dir():
            raise ValueError("所选路径不是有效文件夹或当前无法访问。")

        with self._lock:
            for existing in self._all_roots_locked():
                existing_path = Path(existing.path)
                if _norm_key(target) == _norm_key(existing_path):
                    raise ValueError(f"该目录已存在于「{existing.name}」中。")
                if _is_within_dir(target, existing_path):
                    raise ValueError(f"该文件夹已被现有目录「{existing.name}」包含，无需重复添加。")
                if _is_within_dir(existing_path, target):
                    raise ValueError(f"该目录包含现有目录「{existing.name}」，请选择更具体的文件夹。")

            dir_id = uuid.uuid4().hex[:10]
            display = (name or "").strip() or target.name or str(target)
            entry = AssetDirectory(
                id=dir_id,
                name=display[:80],
                path=str(target),
                is_default=False,
                created_at=time.time(),
                last_scanned_at=0.0,
            )
            self._directories[dir_id] = entry
            self._save_directories_locked()

        scan_summary = None
        if auto_scan:
            scan_summary = self.scan_directories(directory_id=dir_id)["scan"]
        dirs = self.list_directories()
        created = next((d for d in dirs if d["id"] == dir_id), None)
        return {"ok": True, "directory": created, "directories": dirs, "scan": scan_summary}

    def update_directory(self, dir_id: str, *, name: str) -> dict[str, Any]:
        cleaned = (name or "").strip()[:80]
        if not cleaned:
            raise ValueError("目录显示名称不能为空。")
        with self._lock:
            if dir_id == "default":
                target = self._default_dir
            else:
                target = self._directories.get(dir_id)
            if target is None:
                raise AssetNotFoundError(f"找不到素材目录：{dir_id}")
            target.name = cleaned
            self._save_directories_locked()
        dirs = self.list_directories()
        updated = next((d for d in dirs if d["id"] == dir_id), None)
        return {"ok": True, "directory": updated, "directories": dirs}

    def remove_directory(self, dir_id: str) -> dict[str, Any]:
        if dir_id == "default":
            raise ValueError("默认录制目录不可移出，可在录制设置中修改保存路径。")
        with self._lock:
            target = self._directories.get(dir_id)
            if target is None:
                raise AssetNotFoundError(f"找不到素材目录：{dir_id}")
            owned_ids: list[str] = []
            for aid, asset in self._assets.items():
                parent = Path(asset.file_path).parent if asset.file_path else None
                if parent is None:
                    continue
                owner, _ = self._resolve_owner_directory_locked(parent)
                if owner and owner.id == dir_id:
                    if self._ref_counts.get(aid, 0) > 0 or asset.status in {"writing", "processing"}:
                        raise AssetBusyError("该目录中有正在录制或后处理的素材，暂无法移出。")
                    owned_ids.append(aid)

            thumbs_to_clean: list[Path] = []
            for aid in owned_ids:
                removed = self._assets.pop(aid, None)
                if removed:
                    thumb = Path(removed.thumb_path) if removed.thumb_path else self._thumbs_dir / f"{aid}.jpg"
                    thumbs_to_clean.append(thumb)
            self._directories.pop(dir_id, None)
            self._save_directories_locked()
            if owned_ids:
                self._save_locked()

        for thumb in thumbs_to_clean:
            if thumb.is_file():
                thumb.unlink(missing_ok=True)
        return {
            "ok": True,
            "id": dir_id,
            "removed_assets": len(owned_ids),
            "directories": self.list_directories(),
        }

    def _infer_asset_metadata(
        self,
        file_path: Path,
        root: AssetDirectory,
    ) -> tuple[str, str, str]:
        try:
            rel = file_path.parent.relative_to(Path(root.path))
            parts = [p for p in rel.parts if p and p != "."]
        except ValueError:
            parts = []
        platform = parts[0] if len(parts) >= 2 else (parts[0] if len(parts) == 1 and root.is_default else "")
        anchor = parts[1] if len(parts) >= 2 else (parts[0] if parts and not root.is_default else file_path.stem)
        return platform, anchor, file_path.stem

    def scan_directories(
        self,
        *,
        directory_id: str = "",
        folder_path: str = "",
        prune_missing: bool = True,
    ) -> dict[str, Any]:
        with self._scan_lock:
            scope_root: AssetDirectory | None = None
            scope_folder: Path | None = None
            with self._lock:
                if folder_path:
                    target_folder = _canonical_path(folder_path)
                    owner, _ = self._resolve_owner_directory_locked(target_folder)
                    if owner is None:
                        raise ValueError("所选文件夹不属于任何已纳管的素材目录。")
                    scope_root = owner
                    scope_folder = target_folder
                    roots = [owner]
                elif directory_id:
                    if directory_id == "default":
                        target_entry = self._default_dir
                    else:
                        target_entry = self._directories.get(directory_id)
                    if target_entry is None:
                        raise AssetNotFoundError(f"找不到素材目录：{directory_id}")
                    roots = [target_entry]
                else:
                    roots = self._all_roots_locked()

                roots_copy = [
                    AssetDirectory(
                        id=r.id,
                        name=r.name,
                        path=r.path,
                        is_default=r.is_default,
                        created_at=r.created_at,
                        last_scanned_at=r.last_scanned_at,
                    )
                    for r in roots
                ]
                by_path: dict[str, MediaAsset] = {}
                for asset in self._assets.values():
                    if asset.file_path:
                        by_path[_norm_key(asset.file_path)] = asset
                    if asset.raw_path:
                        by_path.setdefault(_norm_key(asset.raw_path), asset)

            summary = {
                "added": 0,
                "updated": 0,
                "removed": 0,
                "unchanged": 0,
                "corrupted": 0,
                "offline_directories": 0,
                "scanned_directories": 0,
            }
            seen_keys: set[str] = set()
            accessible_scopes: list[Path] = []
            scanned_root_ids: list[str] = []

            to_probe_new: list[tuple[Path, AssetDirectory, int, int]] = []
            to_probe_update: list[tuple[str, Path, int, int]] = []

            for root in roots_copy:
                scan_base = scope_folder if scope_folder is not None else Path(root.path)
                if not Path(root.path).is_dir() or not scan_base.is_dir():
                    summary["offline_directories"] += 1
                    continue
                summary["scanned_directories"] += 1
                accessible_scopes.append(scan_base)
                scanned_root_ids.append(root.id)
                root_path = Path(root.path)

                for cur_dir, dirnames, files in os.walk(scan_base):
                    cur_path = Path(cur_dir)
                    try:
                        rel = cur_path.relative_to(root_path)
                        depth = 0 if str(rel) == "." else len(rel.parts)
                    except ValueError:
                        dirnames[:] = []
                        continue
                    if depth > 6:
                        dirnames[:] = []
                        continue
                    dirnames[:] = [
                        d
                        for d in sorted(dirnames)
                        if not d.startswith(".") and d.lower() not in IGNORED_DIR_NAMES
                    ]
                    for filename in sorted(files):
                        ext = Path(filename).suffix.lower()
                        if ext not in SCAN_MEDIA_EXTENSIONS:
                            continue
                        file_path = cur_path / filename
                        try:
                            st = file_path.stat()
                        except OSError:
                            continue
                        if st.st_size <= 0:
                            continue
                        norm = _norm_key(file_path)
                        seen_keys.add(norm)
                        existing = by_path.get(norm)
                        if existing is not None:
                            if existing.status in {"writing", "processing"}:
                                summary["unchanged"] += 1
                                continue
                            is_audio = ext in {".mp3", ".m4a"}
                            if (
                                existing.status == "ready"
                                and existing.size_bytes == st.st_size
                                and existing.file_mtime_ns == st.st_mtime_ns
                                and (existing.has_thumb or is_audio)
                            ):
                                summary["unchanged"] += 1
                                continue
                            to_probe_update.append((existing.id, file_path, st.st_size, st.st_mtime_ns))
                        else:
                            to_probe_new.append((file_path, root, st.st_size, st.st_mtime_ns))

            probed_updates: list[tuple[str, Path, int, int, dict[str, Any] | None, Path | None, bool]] = []
            for asset_id, file_path, size_bytes, mtime_ns in to_probe_update:
                try:
                    meta = self.probe_media(file_path)
                    thumb = self.extract_thumbnail(file_path, asset_id) if meta["has_video"] else None
                    ok = True
                except Exception:
                    meta = None
                    thumb = None
                    ok = False
                probed_updates.append((asset_id, file_path, size_bytes, mtime_ns, meta, thumb, ok))

            probed_new: list[tuple[str, Path, AssetDirectory, int, int, dict[str, Any] | None, Path | None, bool]] = []
            for file_path, root, size_bytes, mtime_ns in to_probe_new:
                new_id = uuid.uuid4().hex[:12]
                try:
                    meta = self.probe_media(file_path)
                    thumb = self.extract_thumbnail(file_path, new_id) if meta["has_video"] else None
                    ok = True
                except Exception:
                    meta = None
                    thumb = None
                    ok = False
                probed_new.append((new_id, file_path, root, size_bytes, mtime_ns, meta, thumb, ok))

            thumbs_to_clean: list[Path] = []
            with self._lock:
                assets_changed = False
                now = time.time()
                current_keys = {
                    _norm_key(a.file_path): a.id for a in self._assets.values() if a.file_path
                }
                for a in self._assets.values():
                    if a.raw_path:
                        current_keys.setdefault(_norm_key(a.raw_path), a.id)

                for asset_id, file_path, size_bytes, mtime_ns, meta, thumb, ok in probed_updates:
                    asset = self._assets.get(asset_id)
                    if asset is None or self._ref_counts.get(asset_id, 0) > 0 or asset.status in {"writing", "processing"}:
                        if thumb and thumb.is_file():
                            thumb.unlink(missing_ok=True)
                        continue
                    srt_candidate = file_path.with_suffix(".srt")
                    has_srt = srt_candidate.is_file() and srt_candidate.stat().st_size > 0
                    asset.file_path = str(file_path)
                    asset.container = file_path.suffix.lstrip(".").lower() or asset.container
                    asset.file_mtime_ns = mtime_ns
                    asset.has_subtitles = has_srt
                    asset.subtitle_path = str(srt_candidate) if has_srt else ""
                    if ok and meta is not None:
                        asset.status = "ready"
                        asset.duration_sec = meta["duration_sec"]
                        asset.width = meta["width"]
                        asset.height = meta["height"]
                        asset.codec = meta["codec"] or asset.codec
                        asset.size_bytes = meta["size_bytes"]
                        if thumb:
                            asset.thumb_path = str(thumb)
                            asset.has_thumb = True
                        summary["updated"] += 1
                    else:
                        asset.status = "corrupted"
                        asset.size_bytes = size_bytes
                        summary["corrupted"] += 1
                    asset.updated_at = now
                    assets_changed = True

                for new_id, file_path, root, size_bytes, mtime_ns, meta, thumb, ok in probed_new:
                    norm = _norm_key(file_path)
                    if norm in current_keys:
                        if thumb and thumb.is_file():
                            thumb.unlink(missing_ok=True)
                        continue
                    platform, anchor, title = self._infer_asset_metadata(file_path, root)
                    ext = file_path.suffix.lstrip(".").lower() or "mp4"
                    srt_candidate = file_path.with_suffix(".srt")
                    has_srt = srt_candidate.is_file() and srt_candidate.stat().st_size > 0
                    created_ts = (mtime_ns / 1_000_000_000.0) if mtime_ns > 0 else now
                    asset = MediaAsset(
                        id=new_id,
                        room_id="",
                        platform=platform,
                        anchor_name=anchor,
                        title=title,
                        file_path=str(file_path),
                        thumb_path=str(thumb) if thumb else "",
                        has_thumb=thumb is not None,
                        subtitle_path=str(srt_candidate) if has_srt else "",
                        has_subtitles=has_srt,
                        container=ext,
                        codec=meta["codec"] if meta else "",
                        width=meta["width"] if meta else 0,
                        height=meta["height"] if meta else 0,
                        duration_sec=meta["duration_sec"] if meta else 0.0,
                        size_bytes=meta["size_bytes"] if meta else size_bytes,
                        status="ready" if ok else "corrupted",
                        file_mtime_ns=mtime_ns,
                        source="imported",
                        created_at=created_ts,
                        updated_at=now,
                    )
                    self._assets[asset.id] = asset
                    current_keys[norm] = asset.id
                    assets_changed = True
                    if ok:
                        summary["added"] += 1
                    else:
                        summary["corrupted"] += 1

                if prune_missing and accessible_scopes:
                    remove_ids: list[str] = []
                    for aid, asset in self._assets.items():
                        if self._ref_counts.get(aid, 0) > 0 or asset.status in {"writing", "processing"}:
                            continue
                        if not asset.file_path:
                            continue
                        asset_path = Path(asset.file_path)
                        in_scope = any(_is_within_dir(asset_path.parent, scope) for scope in accessible_scopes)
                        if not in_scope:
                            continue
                        if _norm_key(asset_path) not in seen_keys and not asset_path.is_file():
                            remove_ids.append(aid)
                    for aid in remove_ids:
                        removed = self._assets.pop(aid, None)
                        if removed:
                            thumbs_to_clean.append(
                                Path(removed.thumb_path) if removed.thumb_path else self._thumbs_dir / f"{aid}.jpg"
                            )
                            summary["removed"] += 1
                            assets_changed = True

                for rid in scanned_root_ids:
                    if rid == "default":
                        self._default_dir.last_scanned_at = now
                    elif rid in self._directories:
                        self._directories[rid].last_scanned_at = now
                if scanned_root_ids:
                    self._save_directories_locked()
                if assets_changed:
                    self._save_locked()

            for thumb in thumbs_to_clean:
                if thumb.is_file():
                    thumb.unlink(missing_ok=True)

            return {"ok": True, "scan": summary, "directories": self.list_directories()}

    def _resolve_registered_subfolder_locked(
        self, folder_path: str, *, allow_root: bool
    ) -> tuple[AssetDirectory, Path]:
        target = _canonical_path(folder_path)
        owner, _ = self._resolve_owner_directory_locked(target)
        if owner is None:
            raise ValueError("所选路径不属于任何已纳管的素材目录。")
        if not allow_root and _norm_key(target) == _norm_key(owner.path):
            raise ValueError("根目录不支持此操作，请通过目录管理进行操作。")
        return owner, target

    def create_subfolder(self, parent_path: str, name: str) -> dict[str, Any]:
        folder_name = _validate_folder_name(name)
        with self._lock:
            _owner, parent = self._resolve_registered_subfolder_locked(parent_path, allow_root=True)
        if not parent.is_dir():
            raise ValueError("父目录不存在或当前无法访问。")
        target = parent / folder_name
        if target.exists():
            raise ValueError(f"文件夹「{folder_name}」已存在。")
        target.mkdir(parents=False, exist_ok=False)
        return {
            "ok": True,
            "folder_path": str(target),
            "directories": self.list_directories(),
        }

    def rename_subfolder(self, folder_path: str, new_name: str) -> dict[str, Any]:
        cleaned = _validate_folder_name(new_name)
        with self._lock:
            _owner, old_dir = self._resolve_registered_subfolder_locked(folder_path, allow_root=False)
            if not old_dir.is_dir():
                raise ValueError("要重命名的文件夹不存在。")
            new_dir = old_dir.parent / cleaned
            if _norm_key(new_dir) != _norm_key(old_dir) and new_dir.exists():
                raise ValueError(f"目标名称「{cleaned}」已存在。")
            affected_ids: list[str] = []
            for aid, asset in self._assets.items():
                if asset.file_path and _is_within_dir(Path(asset.file_path).parent, old_dir):
                    if self._ref_counts.get(aid, 0) > 0 or asset.status in {"writing", "processing"}:
                        raise AssetBusyError("文件夹内有正在录制或处理的素材，暂无法重命名。")
                    affected_ids.append(aid)

        def rewrite_prefix(raw: str) -> str:
            if not raw:
                return raw
            p = _canonical_path(raw)
            if _is_within_dir(p, old_dir):
                rel = p.relative_to(old_dir)
                return str(new_dir / rel)
            return raw

        with self._hold_ref(affected_ids):
            os.rename(old_dir, new_dir)
            now = time.time()
            with self._lock:
                for aid in affected_ids:
                    asset = self._assets.get(aid)
                    if asset is None:
                        continue
                    asset.file_path = rewrite_prefix(asset.file_path)
                    asset.raw_path = rewrite_prefix(asset.raw_path)
                    asset.subtitle_path = rewrite_prefix(asset.subtitle_path)
                    asset.updated_at = now
                if affected_ids:
                    self._save_locked()
        return {
            "ok": True,
            "old_path": str(old_dir),
            "new_path": str(new_dir),
            "updated_assets": len(affected_ids),
            "directories": self.list_directories(),
        }

    def delete_subfolder(
        self,
        folder_path: str,
        *,
        dry_run: bool = False,
        permanent: bool = False,
    ) -> dict[str, Any]:
        with self._lock:
            _owner, target = self._resolve_registered_subfolder_locked(folder_path, allow_root=False)
            if dry_run and not target.is_dir():
                raise ValueError("要删除的文件夹不存在。")
            affected_ids: list[str] = []
            for aid, asset in self._assets.items():
                if asset.file_path and _is_within_dir(Path(asset.file_path).parent, target):
                    if self._ref_counts.get(aid, 0) > 0 or asset.status in {"writing", "processing"}:
                        raise AssetBusyError("文件夹内有正在录制或后处理的素材，暂无法删除。")
                    affected_ids.append(aid)
            if dry_run:
                return {
                    "ok": True,
                    "folder_path": str(target),
                    "affected_count": len(affected_ids),
                }

            thumbs_to_clean: list[Path] = []
            for aid in affected_ids:
                removed = self._assets.pop(aid, None)
                if removed:
                    thumbs_to_clean.append(
                        Path(removed.thumb_path) if removed.thumb_path else self._thumbs_dir / f"{aid}.jpg"
                    )
            if affected_ids:
                self._save_locked()

        for thumb in thumbs_to_clean:
            if thumb.is_file():
                thumb.unlink(missing_ok=True)
        if permanent and target.is_dir():
            shutil.rmtree(target)
        return {
            "ok": True,
            "folder_path": str(target),
            "removed_assets": len(affected_ids),
            "directories": self.list_directories(),
        }

    def rename_asset(
        self,
        asset_id: str,
        new_name: str,
        *,
        sync_title: bool = True,
    ) -> dict[str, Any]:
        cleaned_input = (new_name or "").strip()
        if not cleaned_input:
            raise ValueError("文件名不能为空。")
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._ref_counts.get(asset_id, 0) > 0 or asset.status in {"writing", "processing"}:
                raise AssetBusyError("素材正在录制或处理中，暂无法重命名。")
            src_path = Path(asset.file_path)
            if not src_path.is_file():
                raise RuntimeError("素材文件在磁盘上不存在，无法重命名。")
            ext = src_path.suffix or (f".{asset.container}" if asset.container else ".mp4")
            stem_input = cleaned_input
            if ext and stem_input.lower().endswith(ext.lower()):
                stem_input = stem_input[: -len(ext)]
            safe_stem = _sanitize_filename(stem_input, fallback="")
            if not safe_stem:
                raise ValueError("请输入有效的文件名称。")
            dst_path = src_path.with_name(f"{safe_stem}{ext}")
            if _norm_key(dst_path) != _norm_key(src_path) and dst_path.exists():
                raise ValueError(f"同名文件「{dst_path.name}」已存在。")

        with self._hold_ref(asset_id):
            old_srt = src_path.with_suffix(".srt")
            os.rename(src_path, dst_path)
            new_srt = dst_path.with_suffix(".srt")
            renamed_srt = False
            if old_srt.is_file() and (
                not new_srt.exists() or _norm_key(old_srt) == _norm_key(new_srt)
            ):
                os.rename(old_srt, new_srt)
                renamed_srt = True
            try:
                mtime_ns = dst_path.stat().st_mtime_ns
            except OSError:
                mtime_ns = 0
            with self._lock:
                cur = self._assets[asset_id]
                old_file_str = cur.file_path
                cur.file_path = str(dst_path)
                if cur.raw_path and _norm_key(cur.raw_path) == _norm_key(old_file_str):
                    cur.raw_path = str(dst_path)
                if renamed_srt and cur.subtitle_path:
                    cur.subtitle_path = str(new_srt)
                if sync_title:
                    cur.title = safe_stem
                cur.file_mtime_ns = mtime_ns
                cur.updated_at = time.time()
                self._save_locked()
                return self._serialize_asset_locked(cur)

    def move_assets(self, asset_ids: list[str], target_dir: str) -> dict[str, Any]:
        ordered_ids: list[str] = []
        for aid in asset_ids:
            if isinstance(aid, str) and aid and aid not in ordered_ids:
                ordered_ids.append(aid)
        if not ordered_ids:
            raise ValueError("请选择要移动的素材。")

        with self._lock:
            _owner, dst_dir = self._resolve_registered_subfolder_locked(target_dir, allow_root=True)
        if not dst_dir.is_dir():
            raise ValueError("目标文件夹不存在或无法访问。")

        moved: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []
        dst_key = _norm_key(dst_dir)

        for aid in ordered_ids:
            with self._lock:
                asset = self._assets.get(aid)
                if asset is None:
                    if len(ordered_ids) == 1:
                        raise AssetNotFoundError(f"找不到素材：{aid}")
                    skipped.append({"id": aid, "reason": "找不到素材"})
                    continue
                if self._ref_counts.get(aid, 0) > 0 or asset.status in {"writing", "processing"}:
                    if len(ordered_ids) == 1:
                        raise AssetBusyError("该素材正在录制或后处理中，暂无法移动。")
                    skipped.append({"id": aid, "reason": "素材正在占用中"})
                    continue
                src_path = Path(asset.file_path)
                if not src_path.is_file():
                    if len(ordered_ids) == 1:
                        raise RuntimeError("源文件在磁盘上不存在，无法移动。")
                    skipped.append({"id": aid, "reason": "磁盘文件不存在"})
                    continue
                if _norm_key(src_path.parent) == dst_key:
                    skipped.append({"id": aid, "reason": "已在目标目录"})
                    continue

            with self._hold_ref(aid):
                dst_file = _unique_target_path(dst_dir, src_path.name)
                old_srt = Path(asset.subtitle_path) if asset.subtitle_path else src_path.with_suffix(".srt")
                _atomic_move_file(src_path, dst_file)
                moved_srt_path = ""
                if old_srt.is_file():
                    dst_srt = dst_file.with_suffix(".srt")
                    try:
                        _atomic_move_file(old_srt, dst_srt)
                        moved_srt_path = str(dst_srt)
                    except OSError:
                        moved_srt_path = str(old_srt)
                try:
                    mtime_ns = dst_file.stat().st_mtime_ns
                except OSError:
                    mtime_ns = 0
                with self._lock:
                    cur = self._assets[aid]
                    old_file_str = cur.file_path
                    cur.file_path = str(dst_file)
                    if cur.raw_path and _norm_key(cur.raw_path) == _norm_key(old_file_str):
                        cur.raw_path = str(dst_file)
                    if moved_srt_path:
                        cur.subtitle_path = moved_srt_path
                    cur.file_mtime_ns = mtime_ns
                    cur.updated_at = time.time()
                    self._save_locked()
                    moved.append(self._serialize_asset_locked(cur))

        return {
            "ok": True,
            "moved": moved,
            "skipped": skipped,
            "directories": self.list_directories(),
        }

    def import_files(
        self,
        file_paths: list[str],
        *,
        target_dir: str = "",
    ) -> dict[str, Any]:
        if not file_paths:
            raise ValueError("请选择要导入的本地媒体文件。")

        with self._lock:
            if target_dir.strip():
                owner, dst_dir = self._resolve_registered_subfolder_locked(target_dir, allow_root=True)
            else:
                owner = self._default_dir
                dst_dir = Path(self._default_dir.path)
        if owner.id == "default" and not dst_dir.exists():
            dst_dir.mkdir(parents=True, exist_ok=True)
        if not dst_dir.is_dir():
            raise ValueError("目标目录不存在或无法访问。")

        imported: list[dict[str, Any]] = []
        skipped = 0

        for raw in file_paths:
            src_path = _canonical_path(raw)
            if not src_path.is_file() or src_path.suffix.lower() not in SCAN_MEDIA_EXTENSIONS:
                skipped += 1
                continue

            with self._lock:
                existing_keys = {
                    _norm_key(a.file_path) for a in self._assets.values() if a.file_path
                }
                already_inside_root, _ = self._resolve_owner_directory_locked(src_path.parent)
                if _norm_key(src_path) in existing_keys:
                    skipped += 1
                    continue

            if already_inside_root is not None and not target_dir.strip():
                dest_path = src_path
                file_owner = already_inside_root
            else:
                dest_path = _unique_target_path(dst_dir, src_path.name)
                if _norm_key(src_path) != _norm_key(dest_path):
                    _atomic_copy_file(src_path, dest_path)
                file_owner = owner

            asset_id = uuid.uuid4().hex[:12]
            try:
                meta = self.probe_media(dest_path)
                thumb = self.extract_thumbnail(dest_path, asset_id) if meta["has_video"] else None
                status = "ready"
            except Exception:
                meta = {
                    "duration_sec": 0.0,
                    "width": 0,
                    "height": 0,
                    "codec": "",
                    "has_video": dest_path.suffix.lower() not in {".mp3", ".m4a"},
                    "size_bytes": dest_path.stat().st_size,
                }
                thumb = None
                status = "corrupted"

            try:
                mtime_ns = dest_path.stat().st_mtime_ns
            except OSError:
                mtime_ns = 0
            now = time.time()
            platform, anchor, title = self._infer_asset_metadata(dest_path, file_owner)
            asset = MediaAsset(
                id=asset_id,
                room_id="",
                platform=platform,
                anchor_name=anchor,
                title=title,
                file_path=str(dest_path),
                thumb_path=str(thumb) if thumb else "",
                has_thumb=thumb is not None,
                container=dest_path.suffix.lstrip(".").lower() or "mp4",
                codec=meta["codec"],
                width=meta["width"],
                height=meta["height"],
                duration_sec=meta["duration_sec"],
                size_bytes=meta["size_bytes"],
                status=status,
                file_mtime_ns=mtime_ns,
                source="imported",
                created_at=now,
                updated_at=now,
            )
            with self._lock:
                self._assets[asset.id] = asset
                self._save_locked()
                imported.append(self._serialize_asset_locked(asset))

        return {
            "ok": True,
            "imported": imported,
            "skipped": skipped,
            "directories": self.list_directories(),
        }

    def regenerate_thumbnail(
        self,
        asset_id: str,
        *,
        seek_sec: float | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._ref_counts.get(asset_id, 0) > 0 or asset.status in {"writing", "processing"}:
                raise AssetBusyError("素材正在录制或处理中，暂无法更新封面。")
            src_path = Path(asset.file_path)
            if not src_path.is_file():
                raise RuntimeError("素材文件不存在，无法生成封面。")
            if asset.container.lower() in {"mp3", "m4a"}:
                raise ValueError("纯音频文件不支持视频封面。")

        with self._hold_ref(asset_id):
            thumb = self.extract_thumbnail(src_path, asset_id, seek_sec=seek_sec)
            if thumb is None:
                raise RuntimeError("无法从当前时间点提取视频帧。")
            with self._lock:
                cur = self._assets[asset_id]
                cur.thumb_path = str(thumb)
                cur.has_thumb = True
                cur.updated_at = time.time()
                self._save_locked()
                return self._serialize_asset_locked(cur)

    def reprobe_asset(self, asset_id: str) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._ref_counts.get(asset_id, 0) > 0 or asset.status in {"writing", "processing"}:
                raise AssetBusyError("素材正在录制或处理中。")
            src_path = Path(asset.file_path)
            if not src_path.is_file():
                raise RuntimeError("磁盘上找不到该素材文件。")

        with self._hold_ref(asset_id):
            try:
                meta = self.probe_media(src_path)
                thumb = self.extract_thumbnail(src_path, asset_id) if meta["has_video"] else None
                status = "ready"
            except Exception as exc:
                with self._lock:
                    cur = self._assets[asset_id]
                    cur.status = "corrupted"
                    cur.post_error = str(exc)
                    cur.updated_at = time.time()
                    self._save_locked()
                    return self._serialize_asset_locked(cur)
            try:
                mtime_ns = src_path.stat().st_mtime_ns
            except OSError:
                mtime_ns = 0
            with self._lock:
                cur = self._assets[asset_id]
                cur.status = status
                cur.duration_sec = meta["duration_sec"]
                cur.width = meta["width"]
                cur.height = meta["height"]
                cur.codec = meta["codec"] or cur.codec
                cur.size_bytes = meta["size_bytes"]
                cur.file_mtime_ns = mtime_ns
                cur.post_error = ""
                if thumb:
                    cur.thumb_path = str(thumb)
                    cur.has_thumb = True
                cur.updated_at = time.time()
                self._save_locked()
                return self._serialize_asset_locked(cur)

    def prune_missing_assets(self, directory_id: str = "") -> dict[str, Any]:
        with self._lock:
            remove_ids: list[str] = []
            for aid, asset in self._assets.items():
                if self._ref_counts.get(aid, 0) > 0 or asset.status in {"writing", "processing"}:
                    continue
                parent = Path(asset.file_path).parent if asset.file_path else None
                owner = self._resolve_owner_directory_locked(parent)[0] if parent else None
                if directory_id and (owner is None or owner.id != directory_id):
                    continue
                if owner is not None and not Path(owner.path).is_dir():
                    continue
                if not asset.file_path or not Path(asset.file_path).is_file():
                    remove_ids.append(aid)
            thumbs_to_clean: list[Path] = []
            for aid in remove_ids:
                removed = self._assets.pop(aid, None)
                if removed:
                    thumbs_to_clean.append(
                        Path(removed.thumb_path) if removed.thumb_path else self._thumbs_dir / f"{aid}.jpg"
                    )
            if remove_ids:
                self._save_locked()
        for thumb in thumbs_to_clean:
            if thumb.is_file():
                thumb.unlink(missing_ok=True)
        return {"ok": True, "removed": len(remove_ids), "directories": self.list_directories()}

    def summary_counts(self) -> dict[str, int]:
        with self._lock:
            roots = self._all_roots_locked()
            assets = list(self._assets.values())
        accessible_roots = {_norm_key(r.path): Path(r.path).is_dir() for r in roots}
        missing = 0
        for item in assets:
            if item.status in {"writing", "processing"}:
                continue
            parent = Path(item.file_path).parent if item.file_path else None
            if not item.file_path:
                missing += 1
                continue
            owner_accessible = True
            for root in roots:
                if parent and _is_within_dir(parent, Path(root.path)):
                    owner_accessible = accessible_roots[_norm_key(root.path)]
                    break
            if owner_accessible and not Path(item.file_path).is_file():
                missing += 1
        return {
            "directory_count": len(roots),
            "missing_asset_count": missing,
        }

    def list_assets_with_facets(
        self,
        *,
        room_id: str = "",
        directory_id: str = "",
        folder_path: str = "",
        recursive: bool = True,
        platform: str = "",
        container: str = "",
        starred: bool | None = None,
        tag: str = "",
        source: str = "",
        missing: bool | None = None,
        sort: str = "created_desc",
        q: str = "",
    ) -> dict[str, Any]:
        room_filter = room_id.strip()
        dir_filter = directory_id.strip()
        folder_filter = _canonical_path(folder_path) if folder_path.strip() else None
        platform_filter = platform.strip()
        container_filter = container.strip().lower()
        tag_filter = tag.strip().lower()
        source_filter = source.strip().lower()
        sort_key = sort.strip().lower() or "created_desc"
        query = q.strip().lower()

        with self._lock:
            all_items = list(self._assets.values())
            all_tags: set[str] = set()
            all_platforms: set[str] = set()
            serialized_pairs: list[tuple[MediaAsset, dict[str, Any]]] = []
            for item in all_items:
                for t in item.tags:
                    if t:
                        all_tags.add(t)
                if item.platform:
                    all_platforms.add(item.platform)
                serialized_pairs.append((item, self._serialize_asset_locked(item)))

        filtered: list[tuple[MediaAsset, dict[str, Any]]] = []
        total_bytes = 0
        total_duration_sec = 0.0
        for item, pub in serialized_pairs:
            if room_filter and item.room_id != room_filter:
                continue
            if dir_filter and pub["directory_id"] != dir_filter:
                continue
            if folder_filter is not None:
                if not item.file_path:
                    continue
                parent = Path(item.file_path).parent
                if recursive:
                    if not _is_within_dir(parent, folder_filter):
                        continue
                elif _norm_key(parent) != _norm_key(folder_filter):
                    continue
            if platform_filter and item.platform != platform_filter:
                continue
            if container_filter and item.container.lower() != container_filter:
                continue
            if starred is not None and item.starred is not starred:
                continue
            if tag_filter and not any(t.lower() == tag_filter for t in item.tags):
                continue
            if source_filter:
                if source_filter == "derived":
                    if item.source not in {"clip", "merged"} and not item.parent_asset_id:
                        continue
                elif item.source.lower() != source_filter:
                    continue
            if missing is not None and (not pub["file_exists"]) is not missing:
                continue
            if query:
                haystack = " ".join([
                    item.anchor_name,
                    item.title,
                    item.platform,
                    item.note,
                    pub["file_name"],
                    *item.tags,
                ]).lower()
                if query not in haystack:
                    continue
            filtered.append((item, pub))
            total_bytes += item.size_bytes
            total_duration_sec += item.duration_sec

        if sort_key == "created_asc":
            filtered.sort(key=lambda pair: pair[0].created_at)
        elif sort_key == "size_desc":
            filtered.sort(key=lambda pair: (pair[0].size_bytes, pair[0].created_at), reverse=True)
        elif sort_key == "size_asc":
            filtered.sort(key=lambda pair: (pair[0].size_bytes, pair[0].created_at))
        elif sort_key == "duration_desc":
            filtered.sort(key=lambda pair: (pair[0].duration_sec, pair[0].created_at), reverse=True)
        elif sort_key == "title_asc":
            filtered.sort(key=lambda pair: (pair[0].title or pair[0].anchor_name or pair[1]["file_name"]).lower())
        else:
            filtered.sort(key=lambda pair: pair[0].created_at, reverse=True)

        return {
            "assets": [pub for _item, pub in filtered],
            "all_tags": sorted(all_tags),
            "all_platforms": sorted(all_platforms),
            "total_bytes": total_bytes,
            "total_duration_sec": round(total_duration_sec, 1),
        }

    def list_assets(
        self,
        *,
        room_id: str = "",
        directory_id: str = "",
        folder_path: str = "",
        recursive: bool = True,
        platform: str = "",
        container: str = "",
        starred: bool | None = None,
        tag: str = "",
        source: str = "",
        missing: bool | None = None,
        sort: str = "created_desc",
        q: str = "",
    ) -> list[dict[str, Any]]:
        return self.list_assets_with_facets(
            room_id=room_id,
            directory_id=directory_id,
            folder_path=folder_path,
            recursive=recursive,
            platform=platform,
            container=container,
            starred=starred,
            tag=tag,
            source=source,
            missing=missing,
            sort=sort,
            q=q,
        )["assets"]

    def get_asset(self, asset_id: str) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            return self._serialize_asset_locked(asset)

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
