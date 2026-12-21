from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import weakref
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator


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
MANAGED_PART_SUFFIX = ".oba.part"
MANAGED_CONCAT_SUFFIX = ".oba.concat.txt"
PENDING_SRT_NOTICE = "伴随字幕暂未发布，将在下次扫描或重启时自动补齐"
AUDIO_ONLY_CONTAINERS = {"mp3", "m4a"}
REMUXABLE_CONTAINERS = frozenset({"ts", "flv", "mkv", "mov"})
LIVE_THUMB_MIN_BYTES = 256 * 1024
LIVE_THUMB_POLL_SEC = 3.0
LIVE_THUMB_TIMEOUT_SEC = 6.0
LIVE_THUMB_BACKOFF_SEC = (5.0, 10.0, 20.0, 30.0)

SRT_TIME_RE = re.compile(
    r"^\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})"
)
SEGMENT_NAME_RE = re.compile(r"^(?P<stem>.+)_000\.(?P<ext>[^.]+)$", re.IGNORECASE)


def list_preview_sources(file_path: str) -> list[Path]:
    path = Path(file_path) if file_path else None
    if path is None:
        return []
    parent = path.parent
    match = SEGMENT_NAME_RE.match(path.name)
    if match and parent.name.startswith(".oba_session_"):
        prefix = f"{match.group('stem')}_"
        suffix = f".{match.group('ext')}"
        try:
            files = [
                item
                for item in parent.iterdir()
                if item.is_file()
                and item.name.startswith(prefix)
                and item.name.endswith(suffix)
                and not item.name.endswith(".srt")
            ]
        except OSError:
            files = []
        return sorted(files, key=lambda item: item.name)
    return [path] if path.is_file() else []


def current_preview_source(file_path: str) -> Path | None:
    sources = list_preview_sources(file_path)
    return sources[-1] if sources else None


class AssetBusyError(RuntimeError):
    """Raised when attempting a destructive operation on a locked asset."""


class AssetLeaseError(AssetBusyError):
    """Raised when a delete commit lease is missing, expired, or stale."""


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


def _is_strictly_within_dir(target: Path, root: Path) -> bool:
    return _norm_key(target) != _norm_key(root) and _is_within_dir(target, root)


GENERIC_DEFAULT_DIR_NAME = "默认录制目录"
DISK_USAGE_CACHE_TTL_SEC = 10.0
DISK_LOW_FREE_BYTES = 10 * 1024 * 1024 * 1024
DISK_CRITICAL_FREE_BYTES = 2 * 1024 * 1024 * 1024
_UNSAFE_LIBRARY_ROOT_NAMES = {
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "$recycle.bin",
    "system volume information",
    "usr",
    "bin",
    "sbin",
    "etc",
    "var",
    "boot",
    "dev",
    "proc",
    "sys",
    "system",
    "library",
    "applications",
    "private",
    "users",
    "home",
}


def _is_drive_root(path: Path) -> bool:
    resolved = Path(path)
    return resolved.parent == resolved


def _is_unsafe_library_root(path: Path) -> bool:
    resolved = _canonical_path(path)
    if _is_drive_root(resolved):
        return True
    name = resolved.name.strip().lower()
    if name in _UNSAFE_LIBRARY_ROOT_NAMES:
        return True
    key = _norm_key(resolved)
    unsafe_exact = {
        _norm_key("/"),
        _norm_key("/home"),
        _norm_key("/Users"),
        _norm_key("/usr"),
        _norm_key("/bin"),
        _norm_key("/etc"),
        _norm_key("/var"),
        _norm_key("/System"),
        _norm_key("/Library"),
    }
    if sys.platform.startswith("win"):
        unsafe_exact.update(
            {
                _norm_key("C:\\Windows"),
                _norm_key("C:\\Program Files"),
                _norm_key("C:\\Program Files (x86)"),
                _norm_key("C:\\Users"),
            }
        )
    return key in unsafe_exact


def _path_disambiguator(path: Path) -> str:
    resolved = _canonical_path(path)
    if sys.platform.startswith("win") and resolved.drive:
        return resolved.drive
    parent_name = resolved.parent.name.strip()
    if parent_name:
        return parent_name
    return str(resolved.parent)


def _nearest_existing_path(path: Path) -> Path | None:
    probe = Path(path)
    while True:
        try:
            if probe.exists():
                return probe
        except OSError:
            return None
        if probe.parent == probe:
            return None
        probe = probe.parent


def _asset_parent_accessible(file_path: str | Path) -> bool:
    if not file_path:
        return False
    parent = Path(file_path).parent
    try:
        return parent.is_dir()
    except OSError:
        return False


def _asset_paths_in_folder(asset: "MediaAsset", target: Path) -> tuple[bool, bool, bool]:
    file_in = bool(asset.file_path and _is_within_dir(Path(asset.file_path).parent, target))
    raw_in = bool(asset.raw_path and _is_within_dir(Path(asset.raw_path).parent, target))
    srt_in = bool(asset.subtitle_path and _is_within_dir(Path(asset.subtitle_path).parent, target))
    return file_in, raw_in, srt_in


def _validate_folder_name(raw: str) -> str:
    name = (raw or "").strip().strip(". ")
    if not name or name in {".", ".."}:
        raise ValueError("文件夹名称不能为空。")
    if any(sep in name for sep in ("/", "\\")):
        raise ValueError("文件夹名称不能包含路径分隔符。")
    if re.search(r'[<>:"|?*\x00-\x1f]', name):
        raise ValueError("文件夹名称包含系统不支持的特殊字符。")
    return name[:80]


def _unique_target_group(
    target_dir: Path,
    filename: str,
    companion_suffixes: Iterable[str] = (),
    reserved: set[str] | None = None,
) -> tuple[Path, list[Path]]:
    suffixes = tuple(dict.fromkeys(s for s in companion_suffixes if s))

    def is_taken(path: Path) -> bool:
        return path.exists() or (reserved is not None and _norm_key(path) in reserved)

    def group_for(name: str) -> tuple[Path, list[Path]]:
        primary = target_dir / name
        companions = [primary.with_suffix(suf) for suf in suffixes]
        return primary, companions

    def group_taken(primary: Path, companions: list[Path]) -> bool:
        return is_taken(primary) or any(is_taken(comp) for comp in companions)

    primary, companions = group_for(filename)
    if not group_taken(primary, companions):
        return primary, companions
    stem = Path(filename).stem
    suffix = Path(filename).suffix
    idx = 1
    while True:
        primary, companions = group_for(f"{stem}_{idx}{suffix}")
        if not group_taken(primary, companions):
            return primary, companions
        idx += 1


def _unique_target_path(
    target_dir: Path,
    filename: str,
    reserved: set[str] | None = None,
) -> Path:
    primary, _ = _unique_target_group(target_dir, filename, (), reserved)
    return primary


_FINGERPRINT_CHUNK_BYTES = 65536


def _compute_file_fingerprint(path: Path) -> tuple[int, str]:
    """Return (byte_size, sha256) using head/tail chunks so multi-GB files hash in O(1)."""
    try:
        size = path.stat().st_size
    except OSError:
        return 0, ""
    if size <= 0:
        return 0, ""
    hasher = hashlib.sha256(f"{size}:".encode("ascii"))
    try:
        with path.open("rb") as fp:
            if size <= 2 * _FINGERPRINT_CHUNK_BYTES:
                hasher.update(fp.read())
            else:
                hasher.update(fp.read(_FINGERPRINT_CHUNK_BYTES))
                fp.seek(size - _FINGERPRINT_CHUNK_BYTES)
                hasher.update(fp.read(_FINGERPRINT_CHUNK_BYTES))
    except OSError:
        return 0, ""
    return size, hasher.hexdigest()


def _file_matches_fingerprint(path: Path, expected_size: int, expected_fp: str) -> bool:
    if expected_size <= 0 or not expected_fp:
        return False
    try:
        if not path.is_file() or path.stat().st_size != expected_size:
            return False
    except OSError:
        return False
    return _compute_file_fingerprint(path) == (expected_size, expected_fp)


def _is_cross_device_error(exc: OSError) -> bool:
    return exc.errno == errno.EXDEV or getattr(exc, "winerror", None) == 17


def _publish_no_overwrite(src: Path, dst: Path) -> None:
    """Publish src to dst without overwriting an existing destination file."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform.startswith("win"):
        os.rename(src, dst)
        return
    os.link(src, dst)
    src.unlink()


def _copy_no_overwrite(
    src: Path,
    dst: Path,
    *,
    on_register: Callable[[Path], None] | None = None,
    on_unregister: Callable[[Path], None] | None = None,
) -> int:
    dst.parent.mkdir(parents=True, exist_ok=True)
    src_size = src.stat().st_size
    part = dst.with_name(f"{dst.name}.{uuid.uuid4().hex[:6]}{MANAGED_PART_SUFFIX}")
    if on_register is not None:
        on_register(part)
    try:
        with src.open("rb") as rfp, part.open("wb") as wfp:
            shutil.copyfileobj(rfp, wfp, length=1024 * 1024)
            wfp.flush()
            os.fsync(wfp.fileno())
        if not part.is_file() or part.stat().st_size != src_size:
            raise OSError("跨目录复制后的文件大小与源文件不一致，已中止并保留源文件。")
        _publish_no_overwrite(part, dst)
        if not dst.is_file() or dst.stat().st_size != src_size:
            raise OSError("目标文件校验未通过，已保留源文件。")
        return src_size
    except Exception:
        part.unlink(missing_ok=True)
        raise
    finally:
        if on_unregister is not None:
            on_unregister(part)


def _move_no_overwrite(
    src: Path,
    dst: Path,
    *,
    on_register: Callable[[Path], None] | None = None,
    on_unregister: Callable[[Path], None] | None = None,
) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        _publish_no_overwrite(src, dst)
        return
    except FileExistsError:
        raise
    except OSError as exc:
        if not _is_cross_device_error(exc):
            raise
        src_size = _copy_no_overwrite(
            src,
            dst,
            on_register=on_register,
            on_unregister=on_unregister,
        )
        if not dst.is_file() or dst.stat().st_size != src_size:
            raise OSError("跨盘复制校验未通过，已保留源文件。")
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
    pending_remux: dict[str, Any] | None = None
    version: int = 1
    created_at: float = 0.0
    updated_at: float = 0.0

    def to_public_dict(
        self,
        *,
        directory_id: str = "",
        relative_dir: str = "",
        file_exists_override: bool | None = None,
    ) -> dict[str, Any]:
        data = asdict(self)
        version = int(self.updated_at * 1000) if self.updated_at else 0
        data["thumb_url"] = f"/api/recorder/thumb/{self.id}?v={version}" if self.has_thumb else ""
        data["media_url"] = f"/api/recorder/media/{self.id}" if self.status == "ready" else ""
        data["preview_url"] = f"/api/recorder/preview/{self.id}" if self.status == "writing" else ""
        preview_segment_index = 0
        preview_segment_count = 0
        if file_exists_override is not None:
            file_exists = bool(self.file_path) and file_exists_override
            folder_path = os.path.dirname(self.file_path) if self.file_path else ""
            file_name = os.path.basename(self.file_path) if self.file_path else ""
        else:
            file_obj = Path(self.file_path) if self.file_path else None
            file_exists = bool(file_obj and file_obj.is_file())
            folder_path = str(file_obj.parent) if file_obj and self.file_path else ""
            file_name = file_obj.name if file_obj and self.file_path else ""
        if self.status == "writing" and self.file_path:
            sources = list_preview_sources(self.file_path)
            preview_segment_count = len(sources)
            preview_segment_index = max(0, preview_segment_count - 1)
            current = sources[-1] if sources else None
            if current is not None:
                file_exists = True
                file_name = current.name
                folder_path = str(current.parent)
                try:
                    data["size_bytes"] = current.stat().st_size
                except OSError:
                    pass
        data["file_exists"] = file_exists
        data["directory_id"] = directory_id
        data["folder_path"] = folder_path
        data["relative_dir"] = relative_dir
        data["file_name"] = file_name
        data["preview_segment_index"] = preview_segment_index
        data["preview_segment_count"] = preview_segment_count
        return data


@dataclass
class _DeleteLease:
    lease_id: str
    asset_id: str
    asset_version: int
    primary_path_key: str
    file_paths: list[str]
    expires_at: float
    state: str = "prepared"


@dataclass
class _DeleteJournalEntry:
    lease_id: str
    asset_id: str
    asset_version: int
    primary_path: str
    file_paths: list[str]
    state: str = "prepared"
    permanent: bool = False
    trashed_paths: list[str] = field(default_factory=list)
    failed_paths: list[str] = field(default_factory=list)
    created_at: float = 0.0
    updated_at: float = 0.0
    result: dict[str, Any] | None = None


@dataclass
class _PublishPlanItem:
    asset_id: str
    staged_path: str
    staged_srt: str = ""
    target_path: str = ""
    target_srt: str = ""
    source_size: int = 0
    source_fingerprint: str = ""
    srt_size: int = 0
    srt_fingerprint: str = ""
    published: bool = False
    saved: bool = False
    srt_published: bool = False
    srt_saved: bool = False
    committed_version: int = 0


@dataclass
class _PublishPlan:
    plan_id: str
    primary_asset_id: str
    room_id: str
    platform: str
    anchor_name: str
    title: str
    container: str
    session_dir: str
    publish_dir: str
    created_at: float = 0.0
    pending_remux: dict[str, Any] | None = None
    items: list[_PublishPlanItem] = field(default_factory=list)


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
        self._temp_registry_file = self._recorder_dir / "temp_registry.json"
        self._delete_journal_file = self._recorder_dir / "delete_journal.json"
        self._publish_journal_file = self._recorder_dir / "publish_journal.json"
        self._thumbs_dir = self._recorder_dir / "thumbs"
        self._assets: dict[str, MediaAsset] = {}
        self._directories: dict[str, AssetDirectory] = {}
        self._default_dir = AssetDirectory(
            id="default",
            name=GENERIC_DEFAULT_DIR_NAME,
            path=str(_canonical_path(data_dir / "recordings")),
            is_default=True,
            created_at=0.0,
            last_scanned_at=0.0,
        )
        self._initial_default_path = self._default_dir.path
        self._directories_loaded_from_disk = False
        self._disk_usage_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._ref_counts: dict[str, int] = {}
        self._managed_temps: dict[str, dict[str, Any]] = {}
        self._reserved_paths: set[str] = set()
        self._missing_ids: set[str] = set()
        self._delete_leases: dict[str, _DeleteLease] = {}
        self._completed_delete_commits: dict[str, tuple[dict[str, Any], float]] = {}
        self._delete_journal: dict[str, _DeleteJournalEntry] = {}
        self._publish_journal: dict[str, _PublishPlan] = {}
        self._durable_publish_asset_ids: set[str] | None = None
        self._active_publish_plans: set[str] = set()
        self._deleted_asset_ids: list[str] = []
        self._recently_deleted_ids: set[str] = set()
        self._active_post_procs: dict[str, subprocess.Popen[Any]] = {}
        self._shutdown_requested = False
        self._pending_remux_jobs: list[tuple[str, bool, bool]] = []
        self._live_thumb_stop = threading.Event()
        self._live_thumb_done: set[str] = set()
        self._live_thumb_backoff: dict[str, tuple[int, float]] = {}
        self._live_thumb_thread: threading.Thread | None = None
        self._assets_revision: int = 0
        self._thumb_extract_lock = threading.Lock()
        self._live_thumb_finalizer = weakref.finalize(self, self._live_thumb_stop.set)
        self._load_directories_locked()
        self._load_temp_registry_locked()
        self._load_delete_journal_locked()
        self._load_publish_journal_locked()
        self._load_locked()

    def rebind(self, data_dir: Path) -> None:
        with self._lock:
            self._data_dir = data_dir
            self._recorder_dir = data_dir / "recorder"
            self._assets_file = self._recorder_dir / "assets.json"
            self._directories_file = self._recorder_dir / "directories.json"
            self._temp_registry_file = self._recorder_dir / "temp_registry.json"
            self._delete_journal_file = self._recorder_dir / "delete_journal.json"
            self._publish_journal_file = self._recorder_dir / "publish_journal.json"
            self._thumbs_dir = self._recorder_dir / "thumbs"
            self._assets = {}
            self._directories = {}
            self._default_dir = AssetDirectory(
                id="default",
                name=GENERIC_DEFAULT_DIR_NAME,
                path=str(_canonical_path(data_dir / "recordings")),
                is_default=True,
                created_at=0.0,
                last_scanned_at=0.0,
            )
            self._initial_default_path = self._default_dir.path
            self._directories_loaded_from_disk = False
            self._disk_usage_cache = {}
            self._ref_counts = {}
            self._managed_temps = {}
            self._reserved_paths = set()
            self._missing_ids = set()
            self._delete_leases = {}
            self._completed_delete_commits = {}
            self._delete_journal = {}
            self._publish_journal = {}
            self._active_publish_plans = set()
            self._deleted_asset_ids = []
            self._recently_deleted_ids = set()
            self._active_post_procs = {}
            self._shutdown_requested = False
            self._pending_remux_jobs = []
            self._live_thumb_done = set()
            self._live_thumb_backoff = {}
            self._assets_revision = 0
            self._load_directories_locked()
            self._load_temp_registry_locked()
            self._load_delete_journal_locked()
            self._load_publish_journal_locked()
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
        self._directories_loaded_from_disk = True
        loaded: dict[str, AssetDirectory] = {}
        for item in raw:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            dir_id = str(item["id"])
            if dir_id == "default" or item.get("is_default"):
                if str(item.get("name", "")).strip():
                    self._default_dir.name = str(item["name"]).strip()
                raw_default_path = str(item.get("path", "")).strip()
                if raw_default_path:
                    self._default_dir.path = str(_canonical_path(raw_default_path))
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

    def _existing_directory_names_locked(self) -> set[str]:
        names = {self._default_dir.name.strip()}
        names.update(entry.name.strip() for entry in self._directories.values())
        return {name for name in names if name}

    def _preserved_directory_name_locked(self, path: Path, previous_name: str) -> str:
        cleaned_previous = (previous_name or "").strip()
        base = (
            cleaned_previous
            if cleaned_previous and cleaned_previous != GENERIC_DEFAULT_DIR_NAME
            else (path.name or str(path))
        )
        existing = self._existing_directory_names_locked()
        existing.discard(cleaned_previous)
        if base not in existing:
            return base[:80]
        disambiguator = _path_disambiguator(path)
        candidate = f"{base} ({disambiguator})" if disambiguator else base
        if candidate not in existing:
            return candidate[:80]
        idx = 2
        while True:
            numbered = f"{candidate} {idx}"
            if numbered not in existing:
                return numbered[:80]
            idx += 1

    def _has_assets_under_locked(self, root: Path) -> bool:
        for asset in self._assets.values():
            for raw in (asset.file_path, asset.raw_path, asset.subtitle_path):
                if raw and _is_within_dir(Path(raw), root):
                    return True
        return False

    def _should_preserve_previous_path_locked(self, old_path: Path) -> bool:
        if self._directories_loaded_from_disk:
            return True
        if _norm_key(old_path) != _norm_key(self._initial_default_path):
            return True
        try:
            if old_path.exists():
                return True
        except OSError:
            return True
        return self._has_assets_under_locked(old_path)

    def directory_path_by_id(self, dir_id: str) -> str:
        with self._lock:
            if dir_id == "default" or dir_id == self._default_dir.id:
                return self._default_dir.path
            entry = self._directories.get(dir_id)
            if entry is None:
                raise AssetNotFoundError(f"找不到素材目录：{dir_id}")
            return entry.path

    def set_default_directory(
        self,
        save_dir: Path,
        *,
        preserve_previous: bool = True,
    ) -> dict[str, Any]:
        canonical = _canonical_path(save_dir)
        new_key = _norm_key(canonical)
        with self._lock:
            old_path = Path(self._default_dir.path)
            old_key = _norm_key(old_path)
            if old_key == new_key:
                self._default_dir.path = str(canonical)
                return {
                    "ok": True,
                    "changed": False,
                    "preserved_directory": None,
                    "recording_directory": {
                        "id": "default",
                        "name": self._default_dir.name,
                        "path": self._default_dir.path,
                    },
                }

            matching_extra_id = next(
                (
                    dir_id
                    for dir_id, entry in self._directories.items()
                    if _norm_key(entry.path) == new_key
                ),
                None,
            )
            promoted_name = ""
            promoted_created = 0.0
            promoted_scanned = 0.0
            if matching_extra_id:
                promoted = self._directories.pop(matching_extra_id)
                promoted_name = promoted.name
                promoted_created = promoted.created_at
                promoted_scanned = promoted.last_scanned_at

            contained_ids = [
                dir_id
                for dir_id, entry in self._directories.items()
                if _norm_key(entry.path) == new_key or _is_within_dir(Path(entry.path), canonical)
            ]
            for dir_id in contained_ids:
                self._directories.pop(dir_id, None)

            preserved: dict[str, Any] | None = None
            old_inside_new = _is_strictly_within_dir(old_path, canonical)
            already_kept = any(_norm_key(entry.path) == old_key for entry in self._directories.values())
            if (
                preserve_previous
                and not old_inside_new
                and not already_kept
                and self._should_preserve_previous_path_locked(old_path)
            ):
                preserved_name = self._preserved_directory_name_locked(old_path, self._default_dir.name)
                preserved_id = uuid.uuid4().hex[:10]
                preserved_entry = AssetDirectory(
                    id=preserved_id,
                    name=preserved_name,
                    path=str(_canonical_path(old_path)),
                    is_default=False,
                    created_at=time.time(),
                    last_scanned_at=self._default_dir.last_scanned_at,
                )
                self._directories[preserved_id] = preserved_entry
                preserved = {
                    "id": preserved_id,
                    "name": preserved_name,
                    "path": preserved_entry.path,
                }

            self._default_dir.path = str(canonical)
            if matching_extra_id:
                if promoted_name.strip() and promoted_name.strip() != GENERIC_DEFAULT_DIR_NAME:
                    self._default_dir.name = promoted_name.strip()[:80]
                else:
                    self._default_dir.name = GENERIC_DEFAULT_DIR_NAME
                if promoted_created:
                    self._default_dir.created_at = promoted_created
                self._default_dir.last_scanned_at = promoted_scanned
            else:
                self._default_dir.name = GENERIC_DEFAULT_DIR_NAME
            self._save_directories_locked()
            self._directories_loaded_from_disk = True
            return {
                "ok": True,
                "changed": True,
                "preserved_directory": preserved,
                "recording_directory": {
                    "id": "default",
                    "name": self._default_dir.name,
                    "path": self._default_dir.path,
                },
            }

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

    def _record_deleted_asset_id_locked(self, asset_id: str) -> None:
        aid = (asset_id or "").strip()
        if not aid:
            return
        if aid in self._deleted_asset_ids:
            self._deleted_asset_ids = [x for x in self._deleted_asset_ids if x != aid]
        self._deleted_asset_ids.append(aid)
        if len(self._deleted_asset_ids) > 2000 and self._durable_publish_asset_ids is not None:
            protected = self._durable_publish_asset_ids | self._publish_asset_ids_locked()
            recent = set(self._deleted_asset_ids[-1000:])
            self._deleted_asset_ids = [
                x for x in self._deleted_asset_ids if x in protected or x in recent
            ]
        self._recently_deleted_ids.add(aid)
        if len(self._recently_deleted_ids) > 2000:
            self._recently_deleted_ids = set(list(self._recently_deleted_ids)[-500:])

    def _load_locked(self) -> None:
        if not self._assets_file.is_file():
            return
        try:
            raw = json.loads(self._assets_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if isinstance(raw, dict):
            items_raw = raw.get("assets")
            deleted_raw = raw.get("deleted_ids") or []
            if not isinstance(items_raw, list):
                return
            if isinstance(deleted_raw, list):
                deduped_deleted: list[str] = []
                seen_deleted: set[str] = set()
                for entry in deleted_raw:
                    aid = str(entry).strip() if entry is not None else ""
                    if aid and aid not in seen_deleted:
                        seen_deleted.add(aid)
                        deduped_deleted.append(aid)
                self._deleted_asset_ids = deduped_deleted
                self._recently_deleted_ids.update(self._deleted_asset_ids[-500:])
        elif isinstance(raw, list):
            items_raw = raw
            self._deleted_asset_ids = []
        else:
            return
        loaded: dict[str, MediaAsset] = {}
        for item in items_raw:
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
                pending_remux=item.get("pending_remux") if isinstance(item.get("pending_remux"), dict) else None,
                version=max(1, int(item.get("version", 1) or 1)),
                created_at=float(item.get("created_at", 0.0) or 0.0),
                updated_at=float(item.get("updated_at", 0.0) or 0.0),
            )
            loaded[asset.id] = asset
        self._assets = loaded

    def _save_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._assets_file.with_suffix(".json.tmp")
        ordered = sorted(self._assets.values(), key=lambda item: item.created_at, reverse=True)
        assets_data = [asdict(item) for item in ordered]
        body: Any = (
            {"schema": 2, "assets": assets_data, "deleted_ids": list(self._deleted_asset_ids)}
            if self._deleted_asset_ids
            else assets_data
        )
        payload = json.dumps(body, ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._assets_file)

    def _load_temp_registry_locked(self) -> None:
        if not self._temp_registry_file.is_file():
            self._managed_temps = {}
            return
        try:
            raw = json.loads(self._temp_registry_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self._managed_temps = {}
            return
        if not isinstance(raw, list):
            self._managed_temps = {}
            return
        loaded: dict[str, dict[str, Any]] = {}
        for item in raw:
            if not isinstance(item, dict):
                continue
            path_str = str(item.get("path", "")).strip()
            if not path_str:
                continue
            loaded[_norm_key(path_str)] = {
                "path": path_str,
                "asset_id": str(item.get("asset_id", "")),
                "created_at": float(item.get("created_at", 0.0) or 0.0),
            }
        self._managed_temps = loaded

    def _save_temp_registry_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._temp_registry_file.with_suffix(".json.tmp")
        entries = list(self._managed_temps.values())
        payload = json.dumps(entries, ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._temp_registry_file)

    def _load_delete_journal_locked(self) -> None:
        if not self._delete_journal_file.is_file():
            self._delete_journal = {}
            return
        try:
            raw = json.loads(self._delete_journal_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self._delete_journal = {}
            return
        if not isinstance(raw, list):
            self._delete_journal = {}
            return
        loaded: dict[str, _DeleteJournalEntry] = {}
        for item in raw:
            if not isinstance(item, dict) or not item.get("lease_id") or not item.get("asset_id"):
                continue
            lid = str(item["lease_id"]).strip()
            if not lid:
                continue
            raw_res = item.get("result")
            loaded[lid] = _DeleteJournalEntry(
                lease_id=lid,
                asset_id=str(item["asset_id"]).strip(),
                asset_version=int(item.get("asset_version", 1) or 1),
                primary_path=str(item.get("primary_path", "")),
                file_paths=[str(p) for p in (item.get("file_paths") or []) if p],
                state=str(item.get("state", "prepared") or "prepared"),
                permanent=bool(item.get("permanent", False)),
                trashed_paths=[str(p) for p in (item.get("trashed_paths") or []) if p],
                failed_paths=[str(p) for p in (item.get("failed_paths") or []) if p],
                created_at=float(item.get("created_at", 0.0) or 0.0),
                updated_at=float(item.get("updated_at", 0.0) or 0.0),
                result=dict(raw_res) if isinstance(raw_res, dict) else None,
            )
        self._delete_journal = loaded

    def _save_delete_journal_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._delete_journal_file.with_suffix(".json.tmp")
        entries = [asdict(entry) for entry in self._delete_journal.values()]
        payload = json.dumps(entries, ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._delete_journal_file)

    def _prune_delete_journal_locked(self, now_wall: float | None = None) -> bool:
        now_ts = time.time() if now_wall is None else now_wall
        expired_lids = [
            lid
            for lid, entry in self._delete_journal.items()
            if entry.state == "committed" and (now_ts - entry.updated_at) >= 300.0
        ]
        for lid in expired_lids:
            self._delete_journal.pop(lid, None)
        return bool(expired_lids)

    def _publish_asset_ids_locked(self) -> set[str]:
        return {item.asset_id for plan in self._publish_journal.values() for item in plan.items}

    def _load_publish_journal_locked(self) -> None:
        self._durable_publish_asset_ids = None
        try:
            raw = json.loads(self._publish_journal_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            self._publish_journal = {}
            self._durable_publish_asset_ids = set()
            return
        except (OSError, ValueError):
            self._publish_journal = {}
            return
        if not isinstance(raw, list):
            self._publish_journal = {}
            return
        loaded: dict[str, _PublishPlan] = {}
        for entry in raw:
            if not isinstance(entry, dict) or not entry.get("plan_id") or not entry.get("primary_asset_id"):
                continue
            pid = str(entry["plan_id"]).strip()
            if not pid:
                continue
            raw_items = entry.get("items") or []
            parsed_items: list[_PublishPlanItem] = []
            if isinstance(raw_items, list):
                for item in raw_items:
                    if not isinstance(item, dict) or not item.get("asset_id") or not item.get("staged_path"):
                        continue
                    parsed_items.append(
                        _PublishPlanItem(
                            asset_id=str(item["asset_id"]).strip(),
                            staged_path=str(item["staged_path"]),
                            staged_srt=str(item.get("staged_srt", "")),
                            target_path=str(item.get("target_path", "")),
                            target_srt=str(item.get("target_srt", "")),
                            source_size=int(item.get("source_size", 0) or 0),
                            source_fingerprint=str(item.get("source_fingerprint", "")),
                            srt_size=int(item.get("srt_size", 0) or 0),
                            srt_fingerprint=str(item.get("srt_fingerprint", "")),
                            published=bool(item.get("published", False)),
                            saved=bool(item.get("saved", False)),
                            srt_published=bool(item.get("srt_published", False)),
                            srt_saved=bool(item.get("srt_saved", False)),
                            committed_version=int(item.get("committed_version", 0) or 0),
                        )
                    )
            loaded[pid] = _PublishPlan(
                plan_id=pid,
                primary_asset_id=str(entry["primary_asset_id"]).strip(),
                room_id=str(entry.get("room_id", "")),
                platform=str(entry.get("platform", "")),
                anchor_name=str(entry.get("anchor_name", "")),
                title=str(entry.get("title", "")),
                container=str(entry.get("container", "ts") or "ts"),
                session_dir=str(entry.get("session_dir", "")),
                publish_dir=str(entry.get("publish_dir", "")),
                created_at=float(entry.get("created_at", 0.0) or 0.0),
                pending_remux=(
                    dict(entry["pending_remux"])
                    if isinstance(entry.get("pending_remux"), dict)
                    else None
                ),
                items=parsed_items,
            )
        self._publish_journal = loaded
        self._durable_publish_asset_ids = self._publish_asset_ids_locked()

    def _save_publish_journal_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._publish_journal_file.with_suffix(".json.tmp")
        entries = [asdict(plan) for plan in self._publish_journal.values()]
        payload = json.dumps(entries, ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._publish_journal_file)
        self._durable_publish_asset_ids = self._publish_asset_ids_locked()

    def _is_path_parent_accessible_locked(self, path_str: str) -> bool:
        if not path_str:
            return False
        parent = Path(path_str).parent
        owner, _ = self._resolve_owner_directory_locked(parent)
        if owner is not None and not Path(owner.path).is_dir():
            return False
        return parent.is_dir()

    def _register_temp_path(self, path: Path, asset_id: str = "") -> Path:
        key = _norm_key(path)
        with self._lock:
            self._managed_temps[key] = {
                "path": str(path),
                "asset_id": asset_id,
                "created_at": time.time(),
            }
            self._save_temp_registry_locked()
        return path

    def _unregister_temp_path(self, path: Path) -> None:
        key = _norm_key(path)
        with self._lock:
            if key in self._managed_temps:
                self._managed_temps.pop(key, None)
                self._save_temp_registry_locked()

    def _reserve_unique_group_locked(
        self,
        target_dir: Path,
        filename: str,
        companion_suffixes: Iterable[str] = (),
    ) -> tuple[Path, list[Path]]:
        primary, companions = _unique_target_group(
            target_dir,
            filename,
            companion_suffixes,
            self._reserved_paths,
        )
        self._reserved_paths.add(_norm_key(primary))
        for comp in companions:
            self._reserved_paths.add(_norm_key(comp))
        return primary, companions

    def _reserve_unique_path_locked(self, target_dir: Path, filename: str) -> Path:
        primary, _ = self._reserve_unique_group_locked(target_dir, filename)
        return primary

    def _release_reserved_path(self, path: Path) -> None:
        with self._lock:
            self._reserved_paths.discard(_norm_key(path))

    def _release_reserved_paths(self, paths: Iterable[Path]) -> None:
        keys = [_norm_key(p) for p in paths]
        if not keys:
            return
        with self._lock:
            for key in keys:
                self._reserved_paths.discard(key)

    def release_reserved_paths(self, paths: Iterable[Path]) -> None:
        self._release_reserved_paths(paths)

    def _owned_path_keys_locked(self) -> set[str]:
        owned: set[str] = set()
        for item in self._assets.values():
            if item.file_path:
                owned.add(_norm_key(item.file_path))
            if item.raw_path:
                owned.add(_norm_key(item.raw_path))
            if item.subtitle_path:
                owned.add(_norm_key(item.subtitle_path))
        return owned

    def create_capture_session_dir(self, target_dir: Path, session_id: str) -> Path:
        """Create an OS-exclusive capture staging directory inside target_dir."""
        target_dir.mkdir(parents=True, exist_ok=True)
        for attempt in range(32):
            suffix = "" if attempt == 0 else f"_{uuid.uuid4().hex[:6]}"
            cand = target_dir / f".oba_session_{session_id}{suffix}"
            try:
                os.mkdir(cand)
                self._register_temp_path(cand, asset_id="session")
                return cand
            except FileExistsError:
                continue
        raise FileExistsError(f"无法在 {target_dir} 创建独占录制会话目录。")

    def cleanup_capture_session_dir(self, session_dir: Path) -> None:
        """Remove 0-byte staging leftovers and unlink the empty session directory."""
        if not session_dir.name.startswith(".oba_session_"):
            return
        if session_dir.is_dir():
            try:
                for entry in list(session_dir.iterdir()):
                    try:
                        if entry.is_file() and entry.stat().st_size <= 0:
                            entry.unlink(missing_ok=True)
                    except OSError:
                        pass
                session_dir.rmdir()
            except OSError:
                pass
        if not session_dir.exists():
            self._unregister_temp_path(session_dir)

    def _publish_journal_target_keys_locked(self) -> set[str]:
        keys: set[str] = set()
        for plan in self._publish_journal.values():
            for item in plan.items:
                if item.target_path:
                    keys.add(_norm_key(item.target_path))
                if item.target_srt:
                    keys.add(_norm_key(item.target_srt))
        return keys

    def _record_plan_item_target(
        self,
        item: _PublishPlanItem,
        cand_file: Path,
        cand_srt: Path | None,
    ) -> None:
        new_target = str(cand_file)
        new_srt = str(cand_srt) if cand_srt is not None else ""
        with self._lock:
            if item.target_path == new_target and item.target_srt == new_srt:
                return
            prev_target = item.target_path
            prev_srt = item.target_srt
            item.target_path = new_target
            item.target_srt = new_srt
            try:
                self._save_publish_journal_locked()
            except OSError:
                item.target_path = prev_target
                item.target_srt = prev_srt
                raise

    def _publish_companion_srt(
        self,
        staged_srt: Path,
        final_file: Path,
        publish_dir: Path,
        *,
        asset_id: str = "",
        on_target_reserved: Callable[[Path, Path | None], None] | None = None,
    ) -> Path | None:
        try:
            if not staged_srt.is_file() or staged_srt.stat().st_size <= 0:
                return None
        except OSError:
            return None
        srt_target = final_file.with_suffix(".srt")
        try:
            if on_target_reserved is not None:
                on_target_reserved(final_file, srt_target)
            _move_no_overwrite(
                staged_srt,
                srt_target,
                on_register=lambda p, aid=asset_id: self._register_temp_path(p, aid),
                on_unregister=self._unregister_temp_path,
            )
            return srt_target
        except FileExistsError:
            for _ in range(16):
                with self._lock:
                    alt_srt = self._reserve_unique_path_locked(publish_dir, srt_target.name)
                try:
                    if on_target_reserved is not None:
                        on_target_reserved(final_file, alt_srt)
                    _move_no_overwrite(
                        staged_srt,
                        alt_srt,
                        on_register=lambda p, aid=asset_id: self._register_temp_path(p, aid),
                        on_unregister=self._unregister_temp_path,
                    )
                    return alt_srt
                except FileExistsError:
                    self._release_reserved_path(alt_srt)
                except OSError:
                    self._release_reserved_path(alt_srt)
                    return None
                finally:
                    self._release_reserved_path(alt_srt)
        except OSError:
            return None
        return None

    def _publish_staged_file(
        self,
        staged_file: Path,
        publish_dir: Path,
        *,
        asset_id: str = "",
        on_target_reserved: Callable[[Path, Path | None], None] | None = None,
    ) -> tuple[Path, Path | None]:
        """Atomically publish a staged capture file and companion SRT without overwriting."""
        staged_srt = staged_file.with_suffix(".srt")
        has_srt = staged_srt.is_file() and staged_srt.stat().st_size > 0
        final_file: Path | None = None
        for _ in range(32):
            reserved: list[Path] = []
            with self._lock:
                combined = set(self._reserved_paths) | self._owned_path_keys_locked()
                cand_file, cand_comps = _unique_target_group(
                    publish_dir,
                    staged_file.name,
                    (".srt",) if has_srt else (),
                    combined,
                )
                self._reserved_paths.add(_norm_key(cand_file))
                reserved.append(cand_file)
                for comp in cand_comps:
                    self._reserved_paths.add(_norm_key(comp))
                    reserved.append(comp)
            try:
                if on_target_reserved is not None:
                    on_target_reserved(cand_file, cand_comps[0] if cand_comps else None)
                _move_no_overwrite(
                    staged_file,
                    cand_file,
                    on_register=lambda p, aid=asset_id: self._register_temp_path(p, aid),
                    on_unregister=self._unregister_temp_path,
                )
                final_file = cand_file
                break
            except FileExistsError:
                self._release_reserved_paths(reserved)
                continue
            except Exception:
                self._release_reserved_paths(reserved)
                raise

        if final_file is None:
            raise FileExistsError(f"无法为「{staged_file.name}」分配不冲突的发布文件名。")

        final_srt: Path | None = None
        try:
            if has_srt:
                final_srt = self._publish_companion_srt(
                    staged_srt,
                    final_file,
                    publish_dir,
                    asset_id=asset_id,
                    on_target_reserved=on_target_reserved,
                )
        finally:
            self._release_reserved_paths(reserved)
        return final_file, final_srt

    def reserve_capture_paths(
        self,
        target_dir: Path,
        base_stem: str,
        ext: str,
        *,
        split: bool = False,
        include_subtitle: bool = False,
    ) -> tuple[str, Path, Path | None, list[Path]]:
        """Reserve conflict-free output paths for direct or segmented capture."""
        clean_ext = ext.lstrip(".").lower() or "ts"
        with self._lock:
            owned_keys: set[str] = set()
            for item in self._assets.values():
                if item.file_path:
                    owned_keys.add(_norm_key(item.file_path))
                if item.raw_path:
                    owned_keys.add(_norm_key(item.raw_path))
                if item.subtitle_path:
                    owned_keys.add(_norm_key(item.subtitle_path))

            dir_entries: set[str] = set()
            if target_dir.is_dir():
                try:
                    dir_entries = {os.path.normcase(entry.name) for entry in target_dir.iterdir()}
                except OSError:
                    dir_entries = set()

            def _is_taken(path: Path) -> bool:
                key = _norm_key(path)
                return key in self._reserved_paths or key in owned_keys or path.exists()

            idx = 0
            while True:
                cand_stem = base_stem if idx == 0 else f"{base_stem}_{idx}"
                if split:
                    primary = target_dir / f"{cand_stem}_000.{clean_ext}"
                    sub = primary.with_suffix(".srt") if include_subtitle else None
                    seg_prefix_key = _norm_key(target_dir / f"{cand_stem}_")
                    seg_prefix_name = os.path.normcase(f"{cand_stem}_")
                    collision = (
                        _is_taken(primary)
                        or (sub is not None and _is_taken(sub))
                        or any(k.startswith(seg_prefix_key) for k in self._reserved_paths)
                        or any(k.startswith(seg_prefix_key) for k in owned_keys)
                        or any(name.startswith(seg_prefix_name) for name in dir_entries)
                    )
                else:
                    primary = target_dir / f"{cand_stem}.{clean_ext}"
                    sub = primary.with_suffix(".srt") if include_subtitle else None
                    collision = _is_taken(primary) or (sub is not None and _is_taken(sub))

                if not collision:
                    reserved = [primary]
                    self._reserved_paths.add(_norm_key(primary))
                    if sub is not None:
                        self._reserved_paths.add(_norm_key(sub))
                        reserved.append(sub)
                    return cand_stem, primary, sub, reserved
                idx += 1

    def _publish_part_no_overwrite(
        self,
        part_path: Path,
        target_dir: Path,
        desired_name: str,
        reserved_path: Path,
    ) -> Path:
        """Move finished part_path to a unique destination without overwriting existing files."""
        current_target = reserved_path
        for _ in range(32):
            with self._lock:
                if current_target.exists():
                    self._reserved_paths.discard(_norm_key(current_target))
                    current_target = self._reserve_unique_path_locked(target_dir, desired_name)
                try:
                    _publish_no_overwrite(part_path, current_target)
                    return current_target
                except FileExistsError:
                    self._reserved_paths.discard(_norm_key(current_target))
                    current_target = self._reserve_unique_path_locked(target_dir, desired_name)
        self._release_reserved_path(current_target)
        raise FileExistsError(f"无法为「{desired_name}」分配不冲突的目标文件名。")

    def refresh_missing_cache(self, *, only_roots: set[str] | None = None) -> None:
        """Synchronize in-memory missing asset ID cache outside locks."""
        with self._lock:
            roots = list(self._all_roots_locked())
            items = [
                (
                    a.id,
                    a.status,
                    a.file_path,
                    self._ref_counts.get(a.id, 0),
                )
                for a in self._assets.values()
            ]
        accessible_roots = {_norm_key(r.path): Path(r.path).is_dir() for r in roots}
        root_paths = [Path(r.path) for r in roots]
        scoped_keys = {_norm_key(p) for p in only_roots} if only_roots else None
        computed_missing: set[str] = set()
        present_or_ignored: set[str] = set()

        for aid, status, file_path_str, ref_count in items:
            if ref_count > 0 or status in {"writing", "processing"}:
                present_or_ignored.add(aid)
                continue
            if not file_path_str:
                computed_missing.add(aid)
                continue
            file_path = Path(file_path_str)
            parent = file_path.parent
            matched_root: Path | None = None
            owner_accessible = True
            for rpath in root_paths:
                if _is_within_dir(parent, rpath):
                    matched_root = rpath
                    owner_accessible = accessible_roots.get(_norm_key(rpath), True)
                    break
            if scoped_keys is not None and (
                matched_root is None or _norm_key(matched_root) not in scoped_keys
            ):
                continue
            if matched_root is None and not _asset_parent_accessible(file_path):
                present_or_ignored.add(aid)
                continue
            if owner_accessible and not file_path.is_file():
                computed_missing.add(aid)
            else:
                present_or_ignored.add(aid)

        with self._lock:
            active_ids = set(self._assets.keys())
            self._missing_ids &= active_ids
            self._missing_ids -= present_or_ignored
            self._missing_ids |= (computed_missing & active_ids)

    def _dec_ref_locked(self, asset_id: str) -> None:
        next_count = self._ref_counts.get(asset_id, 0) - 1
        if next_count <= 0:
            self._ref_counts.pop(asset_id, None)
        else:
            self._ref_counts[asset_id] = next_count

    def _purge_expired_delete_leases_locked(self) -> None:
        if not self._delete_leases:
            return
        now_mono = time.monotonic()
        expired = [
            lid
            for lid, lease in self._delete_leases.items()
            if lease.state != "committing" and now_mono >= lease.expires_at
        ]
        journal_changed = False
        for lid in expired:
            lease = self._delete_leases.pop(lid)
            self._dec_ref_locked(lease.asset_id)
            entry = self._delete_journal.get(lid)
            if entry is not None and entry.state == "prepared":
                all_accessible = all(
                    self._is_path_parent_accessible_locked(p) for p in entry.file_paths
                )
                all_exist = all_accessible and all(Path(p).is_file() for p in entry.file_paths)
                if all_exist:
                    self._delete_journal.pop(lid, None)
                    journal_changed = True
                else:
                    entry.state = "needs_reconcile"
                    entry.updated_at = time.time()
                    journal_changed = True
        if journal_changed:
            try:
                self._save_delete_journal_locked()
            except OSError:
                pass

    def _purge_expired_delete_commits_locked(self) -> None:
        if not self._completed_delete_commits:
            return
        now_mono = time.monotonic()
        expired = [lid for lid, (_res, exp) in self._completed_delete_commits.items() if now_mono >= exp]
        for lid in expired:
            self._completed_delete_commits.pop(lid, None)
        if len(self._completed_delete_commits) > 1000:
            oldest = sorted(self._completed_delete_commits.items(), key=lambda kv: kv[1][1])[: len(self._completed_delete_commits) - 500]
            for lid, _ in oldest:
                self._completed_delete_commits.pop(lid, None)

    def _is_busy_locked(self, asset_id: str, asset: MediaAsset | None = None) -> bool:
        self._purge_expired_delete_leases_locked()
        if self._ref_counts.get(asset_id, 0) > 0:
            return True
        target = asset if asset is not None else self._assets.get(asset_id)
        return bool(target and target.status in {"writing", "processing"})

    @contextmanager
    def _hold_ref(self, asset_ids: str | list[str]) -> Iterator[None]:
        ids = sorted(set([asset_ids] if isinstance(asset_ids, str) else asset_ids))
        with self._lock:
            self._purge_expired_delete_leases_locked()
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
                    self._dec_ref_locked(asset_id)

    def is_busy(self, asset_id: str) -> bool:
        with self._lock:
            return self._is_busy_locked(asset_id)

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
        timeout: float = 12,
    ) -> Path | None:
        if not file_path.is_file() or file_path.stat().st_size <= 0:
            return None
        self._thumbs_dir.mkdir(parents=True, exist_ok=True)
        target = self._thumbs_dir / f"{asset_id}.jpg"
        part = self._thumbs_dir / f"{asset_id}.jpg{MANAGED_PART_SUFFIX}"
        seek_candidates = (
            [f"{max(0.0, seek_sec):.3f}", "1", "0"]
            if seek_sec is not None
            else ["1", "0"]
        )
        self._register_temp_path(part, asset_id)
        try:
            with self._thumb_extract_lock:
                return self._extract_thumbnail_locked(
                    file_path, part, target, seek_candidates, timeout
                )
        finally:
            self._unregister_temp_path(part)

    def _extract_thumbnail_locked(
        self,
        file_path: Path,
        part: Path,
        target: Path,
        seek_candidates: list[str],
        timeout: float,
    ) -> Path | None:
        ffmpeg = self._ffmpeg_finder()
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
                    timeout=timeout,
                    stdin=subprocess.DEVNULL,
                    **_hidden_subprocess_kwargs(),
                )
            except (OSError, subprocess.SubprocessError):
                proc = None
            if proc and proc.returncode == 0 and part.is_file() and part.stat().st_size > 0:
                os.replace(part, target)
                return target
            part.unlink(missing_ok=True)
        return None

    def extract_thumbnail_live(self, file_path: Path, asset_id: str) -> Path | None:
        """Extract a cover from an actively written recording with a short timeout."""
        return self.extract_thumbnail(file_path, asset_id, timeout=LIVE_THUMB_TIMEOUT_SEC)

    def assets_revision(self) -> int:
        with self._lock:
            return self._assets_revision

    def stop_background_workers(self) -> None:
        self._live_thumb_stop.set()
        thread = self._live_thumb_thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=1.0)

    def schedule_writing_thumbnail(self, asset_id: str) -> None:
        del asset_id
        if self._live_thumb_stop.is_set():
            return
        with self._lock:
            thread = self._live_thumb_thread
            if thread is not None and thread.is_alive():
                return
            store_ref = weakref.ref(self)

            def _run_live_thumb_loop() -> None:
                AssetStore._live_thumb_loop(store_ref)

            thread = threading.Thread(
                target=_run_live_thumb_loop,
                daemon=True,
                name="asset-live-thumbs",
            )
            self._live_thumb_thread = thread
        thread.start()

    def _forget_live_thumb_state_locked(self, asset_id: str) -> None:
        self._live_thumb_done.discard(asset_id)
        self._live_thumb_backoff.pop(asset_id, None)

    def _thumb_file_for(self, asset_id: str, thumb_path: str = "") -> Path:
        if thumb_path:
            return Path(thumb_path)
        return self._thumbs_dir / f"{asset_id}.jpg"

    def _unlink_thumb_file(self, asset_id: str, thumb_path: str = "") -> None:
        thumb = self._thumb_file_for(asset_id, thumb_path)
        try:
            if thumb.is_file():
                thumb.unlink(missing_ok=True)
        except OSError:
            pass
        part = self._thumbs_dir / f"{asset_id}.jpg{MANAGED_PART_SUFFIX}"
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass

    def _existing_valid_thumb(self, asset: MediaAsset) -> Path | None:
        if not asset.has_thumb:
            return None
        thumb = self._thumb_file_for(asset.id, asset.thumb_path)
        try:
            if thumb.is_file() and thumb.stat().st_size > 0:
                return thumb
        except OSError:
            return None
        return None

    def _apply_extracted_thumb_locked(self, asset: MediaAsset, thumb: Path | None) -> None:
        if thumb is not None:
            asset.has_thumb = True
            asset.thumb_path = str(thumb)
            return
        existing = self._existing_valid_thumb(asset)
        if existing is not None:
            asset.has_thumb = True
            asset.thumb_path = str(existing)
            return
        asset.has_thumb = False
        asset.thumb_path = ""

    def _note_live_thumb_failure(self, asset_id: str) -> None:
        with self._lock:
            attempts, _next_at = self._live_thumb_backoff.get(asset_id, (0, 0.0))
            attempts += 1
            delay = LIVE_THUMB_BACKOFF_SEC[min(attempts, len(LIVE_THUMB_BACKOFF_SEC)) - 1]
            self._live_thumb_backoff[asset_id] = (attempts, time.monotonic() + delay)

    @staticmethod
    def _live_thumb_loop(store_ref: weakref.ReferenceType[AssetStore]) -> None:
        while True:
            store = store_ref()
            if store is None or store._live_thumb_stop.is_set():
                return
            try:
                store._run_live_thumb_round()
            except Exception:
                pass
            stop_event = store._live_thumb_stop
            store = None
            stop_event.wait(LIVE_THUMB_POLL_SEC)

    def _live_thumb_candidates_locked(self) -> list[str]:
        now = time.monotonic()
        candidates: list[str] = []
        for asset in self._assets.values():
            if asset.status != "writing":
                continue
            if asset.container.lower() in AUDIO_ONLY_CONTAINERS:
                continue
            if asset.id in self._live_thumb_done:
                continue
            backoff = self._live_thumb_backoff.get(asset.id)
            if backoff is not None and now < backoff[1]:
                continue
            candidates.append(asset.id)
        return candidates

    def _run_live_thumb_round(self) -> None:
        with self._lock:
            candidates = self._live_thumb_candidates_locked()
        for asset_id in candidates:
            if self._live_thumb_stop.is_set():
                return
            launched = self._try_live_thumb(asset_id)
            if launched:
                # One ffmpeg at a time so recording writers are never starved.
                return

    def _eligible_live_thumb_sources(self, file_path: str) -> list[Path]:
        eligible: list[Path] = []
        for source in list_preview_sources(file_path):
            try:
                if source.is_file() and source.stat().st_size >= LIVE_THUMB_MIN_BYTES:
                    eligible.append(source)
            except OSError:
                continue
        return eligible

    def _try_live_thumb(self, asset_id: str) -> bool:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None or asset.status != "writing":
                return False
            if asset.container.lower() in AUDIO_ONLY_CONTAINERS:
                return False
            if asset.id in self._live_thumb_done:
                return False
            file_path = asset.file_path
        eligible = self._eligible_live_thumb_sources(file_path)
        if not eligible:
            return False
        launched = False
        thumb: Path | None = None
        for source in eligible:
            if self._live_thumb_stop.is_set():
                return launched
            launched = True
            thumb = self.extract_thumbnail_live(source, asset_id)
            if thumb is not None:
                break
        if thumb is None:
            with self._lock:
                current = self._assets.get(asset_id)
                if current is None or current.status != "writing":
                    self._forget_live_thumb_state_locked(asset_id)
                    return True
            self._note_live_thumb_failure(asset_id)
            return True
        with self._lock:
            current = self._assets.get(asset_id)
            if current is None:
                self._forget_live_thumb_state_locked(asset_id)
                orphan = True
            elif current.status != "writing":
                self._forget_live_thumb_state_locked(asset_id)
                orphan = False
            else:
                prev = (current.has_thumb, current.thumb_path, current.updated_at, current.version)
                current.has_thumb = True
                current.thumb_path = str(thumb)
                current.updated_at = time.time()
                current.version += 1
                try:
                    self._save_locked()
                except Exception:
                    current.has_thumb, current.thumb_path, current.updated_at, current.version = prev
                    raise
                self._assets_revision += 1
                self._live_thumb_done.add(current.id)
                self._live_thumb_backoff.pop(current.id, None)
                orphan = False
                return True
        if orphan:
            self._unlink_thumb_file(asset_id, str(thumb))
        return True

    def purge_part_files(self, scan_dirs: list[Path] | None = None) -> int:
        """Delete orphaned temp files registered by this instance plus private thumb temps."""
        cleaned_parts = 0
        registry_changed = False
        purge_started_at = time.time()
        registered_temp_keys: set[str] = set()

        with self._lock:
            active_session_dirs = {
                _norm_key(Path(item.file_path).parent)
                for item in self._assets.values()
                if item.status == "writing" and item.file_path
            } | {
                _norm_key(plan.session_dir)
                for plan in self._publish_journal.values()
                if plan.session_dir
            }
            entries = list(self._managed_temps.items())
            for key, entry in entries:
                aid = str(entry.get("asset_id", "")).strip()
                temp_path = Path(str(entry.get("path", "")))
                if aid == "session" or temp_path.name.startswith(".oba_session_"):
                    if key in active_session_dirs:
                        registered_temp_keys.add(key)
                        continue
                    self.cleanup_capture_session_dir(temp_path)
                    if temp_path.exists():
                        registered_temp_keys.add(key)
                    else:
                        self._managed_temps.pop(key, None)
                        registry_changed = True
                    continue
                if aid:
                    asset = self._assets.get(aid)
                    if self._ref_counts.get(aid, 0) > 0 or (
                        asset is not None and asset.status in {"writing", "processing"}
                    ):
                        registered_temp_keys.add(key)
                        continue
                try:
                    if temp_path.is_file():
                        temp_path.unlink(missing_ok=True)
                        cleaned_parts += 1
                except OSError:
                    pass
                self._managed_temps.pop(key, None)
                registry_changed = True
            if registry_changed:
                self._save_temp_registry_locked()

        # Only sweep this instance's private thumbnails folder for unregistered orphan temps,
        # never recursively deleting unregistered files from shared/external media directories.
        if self._thumbs_dir.is_dir():
            for root_dir, _subdirs, files in os.walk(self._thumbs_dir):
                for filename in files:
                    if not (filename.endswith(MANAGED_PART_SUFFIX) or filename.endswith(MANAGED_CONCAT_SUFFIX)):
                        continue
                    candidate = Path(root_dir, filename)
                    cand_key = _norm_key(candidate)
                    with self._lock:
                        if cand_key in self._managed_temps or cand_key in registered_temp_keys:
                            continue
                    try:
                        if candidate.stat().st_mtime >= purge_started_at - 1.0:
                            continue
                        candidate.unlink(missing_ok=True)
                        cleaned_parts += 1
                    except OSError:
                        pass
        return cleaned_parts

    def cancel_active_post_processes(self) -> int:
        """Terminate running post-process FFmpeg children cooperatively so raw files & pending_remux persist."""
        with self._lock:
            self._shutdown_requested = True
            procs = list(self._active_post_procs.values())
        for proc in procs:
            try:
                if proc.poll() is None:
                    proc.terminate()
            except OSError:
                pass
        return len(procs)

    def pop_pending_remux_jobs(self) -> list[tuple[str, bool, bool]]:
        with self._lock:
            jobs = list(self._pending_remux_jobs)
            self._pending_remux_jobs = []
            return jobs

    def get_asset_output_dir(self, asset_id: str) -> Path | None:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                return None
            raw_or_file = asset.raw_path or asset.file_path
            return Path(raw_or_file).parent if raw_or_file else None

    def collect_resumable_pending_remux_jobs(self) -> list[tuple[str, bool, bool]]:
        with self._lock:
            jobs: list[tuple[str, bool, bool]] = []
            for asset_id, asset in self._assets.items():
                if asset.status != "ready" or not asset.pending_remux:
                    continue
                container = (asset.container or "").strip().lower()
                reencode_h264 = bool(asset.pending_remux.get("reencode_h264", False))
                if not self._can_resume_pending_remux_container(container, reencode_h264):
                    continue
                if self._is_busy_locked(asset_id, asset):
                    continue
                if self._resolve_remux_source_path(asset) is None:
                    continue
                jobs.append((
                    asset_id,
                    reencode_h264,
                    bool(asset.pending_remux.get("delete_raw", True)),
                ))
            return jobs

    @staticmethod
    def _can_resume_pending_remux_container(container: str, reencode_h264: bool) -> bool:
        if container in REMUXABLE_CONTAINERS:
            return True
        return bool(
            reencode_h264
            and container not in AUDIO_ONLY_CONTAINERS
            and container in CONTAINER_TO_FFMPEG_FORMAT
        )

    def set_assets_pending_remux(
        self,
        asset_ids: list[str],
        pending: dict[str, Any] | None,
    ) -> None:
        normalized = (
            {
                "reencode_h264": bool(pending.get("reencode_h264", False)),
                "delete_raw": bool(pending.get("delete_raw", True)),
            }
            if isinstance(pending, dict)
            else None
        )
        with self._lock:
            changed = False
            now = time.time()
            for raw_id in asset_ids:
                aid = str(raw_id or "").strip()
                if not aid:
                    continue
                asset = self._assets.get(aid)
                if asset is None or asset.status == "processing":
                    continue
                container = (asset.container or "").strip().lower()
                if normalized is not None and asset.status == "ready" and container in REMUXABLE_CONTAINERS:
                    desired: dict[str, Any] | None = dict(normalized)
                else:
                    desired = None
                if asset.pending_remux != desired:
                    asset.pending_remux = desired
                    asset.updated_at = now
                    asset.version += 1
                    changed = True
            if changed:
                self._save_locked()

    def prepare_remux_batch(
        self,
        asset_ids: list[str],
        *,
        reencode_h264: bool = False,
        delete_raw: bool = True,
        already_queued: set[str] | None = None,
    ) -> dict[str, Any]:
        deduped_ids: list[str] = []
        seen: set[str] = set()
        for raw_id in asset_ids:
            aid = str(raw_id or "").strip()
            if not aid or aid in seen:
                continue
            seen.add(aid)
            deduped_ids.append(aid)

        queued_set = set(already_queued) if already_queued else set()
        queued_ids: list[str] = []
        already_queued_ids: list[str] = []
        skipped: list[dict[str, str]] = []

        with self._lock:
            now = time.time()
            for aid in deduped_ids:
                if self._shutdown_requested:
                    skipped.append({"id": aid, "reason": "shutting_down"})
                    continue
                asset = self._assets.get(aid)
                if asset is None:
                    skipped.append({"id": aid, "reason": "not_found"})
                    continue
                if aid in queued_set:
                    already_queued_ids.append(aid)
                    continue
                if self._is_busy_locked(aid, asset):
                    skipped.append({"id": aid, "reason": "busy"})
                    continue
                container = (
                    asset.container
                    or (Path(asset.file_path).suffix.lstrip(".") if asset.file_path else "")
                ).strip().lower()
                if container in AUDIO_ONLY_CONTAINERS:
                    skipped.append({"id": aid, "reason": "unsupported_container"})
                    continue
                if not reencode_h264:
                    if container == "mp4":
                        skipped.append({"id": aid, "reason": "already_mp4"})
                        continue
                    if container not in REMUXABLE_CONTAINERS:
                        skipped.append({"id": aid, "reason": "unsupported_container"})
                        continue
                elif not container or container not in CONTAINER_TO_FFMPEG_FORMAT:
                    skipped.append({"id": aid, "reason": "unsupported_container"})
                    continue
                if self._resolve_remux_source_path(asset) is None:
                    skipped.append({"id": aid, "reason": "file_missing"})
                    continue
                asset.pending_remux = {
                    "reencode_h264": bool(reencode_h264),
                    "delete_raw": bool(delete_raw),
                }
                asset.post_error = ""
                asset.updated_at = now
                asset.version += 1
                self._missing_ids.discard(aid)
                queued_ids.append(aid)

            if queued_ids:
                self._save_locked()

        return {
            "ok": True,
            "queued_ids": queued_ids,
            "already_queued_ids": already_queued_ids,
            "skipped": skipped,
        }

    def _reconcile_publish_journal_locked(self) -> None:
        if not self._publish_journal:
            return
        journal_changed = False
        for plan_id, plan in list(self._publish_journal.items()):
            if plan_id in self._active_publish_plans:
                continue
            publish_dir = Path(plan.publish_dir) if plan.publish_dir else None
            if publish_dir is None or not publish_dir.is_dir():
                continue

            self._active_publish_plans.add(plan_id)
            asset_rollback: dict[str, tuple[MediaAsset | None, bool]] = {}

            def rollback_assets() -> None:
                # Files may already have moved: keep their journal targets, but
                # never treat an uncommitted in-memory index as proof on retry.
                for aid, (previous, was_missing) in asset_rollback.items():
                    if previous is None:
                        self._assets.pop(aid, None)
                    else:
                        self._assets[aid] = previous
                    if was_missing:
                        self._missing_ids.add(aid)
                    else:
                        self._missing_ids.discard(aid)

            try:
                now_ts = time.time()
                plan_assets_changed = False
                all_items_resolved = True
                pending_video_commits: list[tuple[_PublishPlanItem, MediaAsset, bool]] = []
                pending_srt_commits: list[_PublishPlanItem] = []
                def remember_asset(asset_id: str, asset: MediaAsset | None) -> None:
                    if asset_id not in asset_rollback:
                        asset_rollback[asset_id] = (
                            replace(asset) if asset is not None else None,
                            asset_id in self._missing_ids,
                        )

                for idx, item in enumerate(plan.items):
                    staged_path = Path(item.staged_path) if item.staged_path else None
                    target_path = Path(item.target_path) if item.target_path else None
                    staged_still_present = bool(
                        staged_path is not None and staged_path.is_file() and staged_path.stat().st_size > 0
                    )
                    existing_asset = self._assets.get(item.asset_id)
                    if existing_asset is None and item.asset_id in self._deleted_asset_ids:
                        if item.staged_srt:
                            staged_srt_deleted = Path(item.staged_srt)
                            if (
                                plan.session_dir
                                and _is_within_dir(staged_srt_deleted, Path(plan.session_dir))
                                and staged_srt_deleted.is_file()
                            ):
                                try:
                                    staged_srt_deleted.unlink(missing_ok=True)
                                except OSError:
                                    pass
                        continue
                    video_committed = (not staged_still_present) and (
                        item.saved or (existing_asset is not None and existing_asset.status != "writing")
                    )

                    if video_committed:
                        if existing_asset is None:
                            if item.staged_srt:
                                staged_srt_orphan = Path(item.staged_srt)
                                if (
                                    plan.session_dir
                                    and _is_within_dir(staged_srt_orphan, Path(plan.session_dir))
                                    and staged_srt_orphan.is_file()
                                ):
                                    try:
                                        staged_srt_orphan.unlink(missing_ok=True)
                                    except OSError:
                                        pass
                            continue

                        needs_srt = bool(item.staged_srt) and not item.srt_saved
                        if not needs_srt:
                            continue

                        if (
                            existing_asset.has_subtitles
                            and existing_asset.subtitle_path
                            and _file_matches_fingerprint(
                                Path(existing_asset.subtitle_path), item.srt_size, item.srt_fingerprint
                            )
                        ):
                            item.srt_published = True
                            item.srt_saved = True
                            journal_changed = True
                            continue

                        anchor_file = Path(existing_asset.file_path) if existing_asset.file_path else target_path
                        anchor_dir = anchor_file.parent if anchor_file is not None else publish_dir
                        if anchor_file is None or not anchor_dir.is_dir():
                            all_items_resolved = False
                            continue

                        base_target_for_journal = Path(item.target_path) if item.target_path else anchor_file
                        record_srt_target = (
                            lambda _cf, cs, it=item, base_t=base_target_for_journal: self._record_plan_item_target(
                                it, base_t, cs
                            )
                        )
                        staged_srt_path = Path(item.staged_srt)
                        final_srt: Path | None = None
                        if staged_srt_path.is_file() and staged_srt_path.stat().st_size > 0:
                            try:
                                final_srt = self._publish_companion_srt(
                                    staged_srt_path,
                                    anchor_file,
                                    anchor_dir,
                                    asset_id=item.asset_id,
                                    on_target_reserved=record_srt_target,
                                )
                            except OSError:
                                final_srt = None
                        elif item.target_srt:
                            cand_srt = Path(item.target_srt)
                            if cand_srt.is_file() and cand_srt.stat().st_size > 0:
                                has_srt_fp = item.srt_size > 0 and bool(item.srt_fingerprint)
                                srt_verified = (
                                    _file_matches_fingerprint(cand_srt, item.srt_size, item.srt_fingerprint)
                                    if has_srt_fp
                                    else item.srt_published
                                )
                                if srt_verified:
                                    final_srt = cand_srt

                        staged_srt_remains = bool(
                            staged_srt_path.is_file() and staged_srt_path.stat().st_size > 0
                        )
                        if final_srt is None or staged_srt_remains:
                            all_items_resolved = False
                            continue

                        remember_asset(item.asset_id, existing_asset)
                        existing_asset.has_subtitles = True
                        existing_asset.subtitle_path = str(final_srt)
                        if existing_asset.post_error == PENDING_SRT_NOTICE:
                            existing_asset.post_error = ""
                        existing_asset.updated_at = time.time()
                        existing_asset.version += 1
                        item.target_srt = str(final_srt)
                        item.srt_published = True
                        pending_srt_commits.append(item)
                        plan_assets_changed = True
                        journal_changed = True
                        continue

                    final_file: Path | None = None
                    final_srt = None
                    record_target = lambda cf, cs, it=item: self._record_plan_item_target(it, cf, cs)

                    # Always prefer the still-staged recording over adopting target_path so a
                    # foreign file occupying a reserved target_path is never claimed or overwritten.
                    if staged_still_present and staged_path is not None:
                        try:
                            final_file, final_srt = self._publish_staged_file(
                                staged_path,
                                publish_dir,
                                asset_id=plan.primary_asset_id,
                                on_target_reserved=record_target,
                            )
                        except OSError:
                            all_items_resolved = False
                            continue
                    elif target_path is not None and target_path.is_file() and target_path.stat().st_size > 0:
                        has_fp = item.source_size > 0 and bool(item.source_fingerprint)
                        target_verified = (
                            _file_matches_fingerprint(target_path, item.source_size, item.source_fingerprint)
                            if has_fp
                            else item.published
                        )
                        if target_verified:
                            final_file = target_path
                            if item.staged_srt:
                                try:
                                    final_srt = self._publish_companion_srt(
                                        Path(item.staged_srt),
                                        final_file,
                                        publish_dir,
                                        asset_id=plan.primary_asset_id,
                                        on_target_reserved=record_target,
                                    )
                                except OSError:
                                    final_srt = None
                            if final_srt is None and item.target_srt:
                                cand_srt = Path(item.target_srt)
                                if cand_srt.is_file() and cand_srt.stat().st_size > 0:
                                    has_srt_fp = item.srt_size > 0 and bool(item.srt_fingerprint)
                                    srt_verified = (
                                        _file_matches_fingerprint(cand_srt, item.srt_size, item.srt_fingerprint)
                                        if has_srt_fp
                                        else item.srt_published
                                    )
                                    if srt_verified:
                                        final_srt = cand_srt

                    if final_file is None or not final_file.is_file() or final_file.stat().st_size <= 0:
                        all_items_resolved = False
                        continue

                    srt_still_pending = False
                    if item.staged_srt:
                        staged_srt_path = Path(item.staged_srt)
                        if staged_srt_path.is_file() and staged_srt_path.stat().st_size > 0:
                            srt_still_pending = True
                            all_items_resolved = False

                    item.target_path = str(final_file)
                    item.target_srt = str(final_srt) if final_srt else ""
                    item.published = True
                    srt_done = (not bool(item.staged_srt)) or (final_srt is not None and not srt_still_pending)
                    item.srt_published = srt_done
                    container = final_file.suffix.lstrip(".").lower() or plan.container
                    try:
                        meta = self.probe_media(final_file)
                        item_status = "ready"
                    except Exception:
                        meta = {
                            "duration_sec": 0.0,
                            "width": 0,
                            "height": 0,
                            "codec": "",
                            "has_video": container not in {"mp3", "m4a"},
                            "has_audio": True,
                            "size_bytes": final_file.stat().st_size,
                        }
                        item_status = "corrupted"
                    thumb = (
                        self.extract_thumbnail(final_file, item.asset_id)
                        if (item_status == "ready" and meta["has_video"])
                        else None
                    )
                    remember_asset(item.asset_id, existing_asset)
                    if existing_asset is None:
                        existing_asset = MediaAsset(
                            id=item.asset_id,
                            room_id=plan.room_id,
                            platform=plan.platform,
                            anchor_name=plan.anchor_name,
                            title=plan.title,
                            file_path=str(final_file),
                            raw_path=str(final_file),
                            created_at=plan.created_at + idx * 0.01 if plan.created_at else now_ts + idx * 0.01,
                            updated_at=now_ts,
                        )
                        self._assets[item.asset_id] = existing_asset
                    else:
                        if plan.room_id:
                            existing_asset.room_id = plan.room_id
                        if plan.platform:
                            existing_asset.platform = plan.platform
                        if plan.anchor_name:
                            existing_asset.anchor_name = plan.anchor_name
                        if plan.title:
                            existing_asset.title = plan.title
                    existing_asset.file_path = str(final_file)
                    existing_asset.raw_path = str(final_file)
                    existing_asset.container = container
                    existing_asset.codec = meta["codec"] or existing_asset.codec
                    existing_asset.width = meta["width"]
                    existing_asset.height = meta["height"]
                    existing_asset.duration_sec = meta["duration_sec"]
                    existing_asset.size_bytes = meta["size_bytes"]
                    try:
                        existing_asset.file_mtime_ns = final_file.stat().st_mtime_ns
                    except OSError:
                        pass
                    existing_asset.status = item_status
                    if plan.pending_remux and item_status == "ready" and container.lower() in REMUXABLE_CONTAINERS:
                        existing_asset.pending_remux = dict(plan.pending_remux)
                    else:
                        existing_asset.pending_remux = None
                    existing_asset.has_subtitles = final_srt is not None
                    existing_asset.subtitle_path = str(final_srt) if final_srt else ""
                    self._apply_extracted_thumb_locked(existing_asset, thumb)
                    self._forget_live_thumb_state_locked(item.asset_id)
                    existing_asset.post_progress = 0
                    if srt_still_pending and final_srt is None:
                        existing_asset.post_error = PENDING_SRT_NOTICE
                    elif existing_asset.post_error == PENDING_SRT_NOTICE:
                        existing_asset.post_error = ""
                    existing_asset.updated_at = time.time()
                    existing_asset.version += 1
                    self._missing_ids.discard(item.asset_id)
                    pending_video_commits.append((item, existing_asset, srt_done))
                    plan_assets_changed = True
                    journal_changed = True

                save_ok = True
                if plan_assets_changed:
                    try:
                        self._save_locked()
                    except OSError:
                        rollback_assets()
                        save_ok = False
                    else:
                        asset_rollback.clear()
                if save_ok:
                    for it, saved_asset, srt_done in pending_video_commits:
                        it.saved = True
                        it.committed_version = saved_asset.version
                        it.srt_saved = srt_done
                        journal_changed = True
                    for it in pending_srt_commits:
                        it.srt_saved = True
                        journal_changed = True
                if all_items_resolved and save_ok:
                    self._publish_journal.pop(plan_id, None)
                    journal_changed = True
                    if plan.session_dir:
                        self.cleanup_capture_session_dir(Path(plan.session_dir))
            except OSError:
                rollback_assets()
                continue
            except BaseException:
                rollback_assets()
                raise
            finally:
                self._active_publish_plans.discard(plan_id)

        if journal_changed:
            try:
                self._save_publish_journal_locked()
            except OSError:
                pass

    def _reconcile_delete_journal_locked(self) -> list[Path]:
        if not self._delete_journal:
            return []
        now_ts = time.time()
        assets_changed = False
        journal_changed = self._prune_delete_journal_locked(now_ts)
        thumbs_to_clean: list[Path] = []
        pending_notice_prefix = "上次删除仅完成预检"
        offline_trash_prefix = "上次删除期间存储目录离线"
        trashing_reconcile_prefix = "上次删除未收到回收站结果"

        for lid, entry in list(self._delete_journal.items()):
            if entry.state not in {"prepared", "needs_reconcile", "trashing", "committing"}:
                continue
            asset = self._assets.get(entry.asset_id)
            if asset is None:
                if entry.state == "committing":
                    entry.state = "committed"
                    entry.updated_at = now_ts
                    if entry.result is None:
                        entry.result = {
                            "ok": True,
                            "id": entry.asset_id,
                            "file_paths": list(entry.file_paths),
                        }
                    journal_changed = True
                else:
                    self._delete_journal.pop(lid, None)
                    journal_changed = True
                continue
            cur_primary_key = _norm_key(asset.file_path) if asset.file_path else ""
            entry_primary_key = _norm_key(entry.primary_path) if entry.primary_path else ""
            if asset.version != entry.asset_version or cur_primary_key != entry_primary_key:
                self._delete_journal.pop(lid, None)
                journal_changed = True
                continue

            accessible_map = {
                p: self._is_path_parent_accessible_locked(p) for p in entry.file_paths
            }
            all_accessible = all(accessible_map.values()) if entry.file_paths else False

            if entry.state in {"prepared", "needs_reconcile"}:
                all_intact = all_accessible and all(Path(p).is_file() for p in entry.file_paths)
                if all_intact:
                    if asset.post_error.startswith((pending_notice_prefix, offline_trash_prefix, trashing_reconcile_prefix)):
                        asset.post_error = ""
                        asset.updated_at = now_ts
                        assets_changed = True
                    self._missing_ids.discard(entry.asset_id)
                    self._delete_journal.pop(lid, None)
                    journal_changed = True
                else:
                    if entry.state != "needs_reconcile":
                        entry.state = "needs_reconcile"
                        entry.updated_at = now_ts
                        journal_changed = True
                    target_err = (
                        asset.post_error
                        if asset.post_error.startswith(trashing_reconcile_prefix)
                        else "上次删除仅完成预检，存储目录离线或文件状态待核对，已保留原素材记录"
                    )
                    if asset.post_error != target_err:
                        asset.post_error = target_err
                        asset.updated_at = now_ts
                        assets_changed = True
                    primary_accessible = bool(entry.primary_path and accessible_map.get(entry.primary_path, False))
                    if primary_accessible and not Path(entry.primary_path).is_file():
                        self._missing_ids.add(entry.asset_id)
                continue

            if entry.state == "trashing":
                if not all_accessible:
                    target_err = "上次删除期间存储目录离线，连接目录后将自动核对"
                    if asset.post_error != target_err:
                        asset.post_error = target_err
                        asset.updated_at = now_ts
                        assets_changed = True
                    continue
                missing_paths = [p for p in entry.file_paths if not Path(p).is_file()]
                if not missing_paths:
                    if asset.post_error.startswith((offline_trash_prefix, pending_notice_prefix, trashing_reconcile_prefix)):
                        asset.post_error = ""
                        asset.updated_at = now_ts
                        assets_changed = True
                    self._missing_ids.discard(entry.asset_id)
                    self._delete_journal.pop(lid, None)
                    journal_changed = True
                    continue
                # Without an explicit commit result, never auto-delete the asset on restart;
                # preserve the record under needs_reconcile so external moves are not mistaken for trash.
                entry.state = "needs_reconcile"
                entry.updated_at = now_ts
                journal_changed = True
                target_err = "上次删除未收到回收站结果，文件已不在原路径，已保留原素材记录待核对"
                if asset.post_error != target_err:
                    asset.post_error = target_err
                    asset.updated_at = now_ts
                    assets_changed = True
                primary_accessible = bool(entry.primary_path and accessible_map.get(entry.primary_path, False))
                if primary_accessible and not Path(entry.primary_path).is_file():
                    self._missing_ids.add(entry.asset_id)
                continue

            # entry.state == "committing"
            trashed_keys = {_norm_key(p) for p in entry.trashed_paths}
            if not entry.failed_paths:
                primary_explicitly_trashed = bool(
                    entry.primary_path and _norm_key(entry.primary_path) in trashed_keys
                )
                all_gone_verified = all_accessible and all(
                    not Path(p).is_file() for p in entry.file_paths
                )
                if primary_explicitly_trashed or all_gone_verified:
                    thumb = Path(asset.thumb_path) if asset.thumb_path else self._thumbs_dir / f"{entry.asset_id}.jpg"
                    thumbs_to_clean.append(thumb)
                    self._assets.pop(entry.asset_id, None)
                    self._missing_ids.discard(entry.asset_id)
                    self._forget_live_thumb_state_locked(entry.asset_id)
                    self._record_deleted_asset_id_locked(entry.asset_id)
                    result = {
                        "ok": True,
                        "id": entry.asset_id,
                        "file_paths": list(entry.file_paths),
                    }
                    entry.state = "committed"
                    entry.updated_at = now_ts
                    entry.result = result
                    self._completed_delete_commits[lid] = (dict(result), time.monotonic() + 300.0)
                    assets_changed = True
                    journal_changed = True
                else:
                    target_err = "上次删除提交期间存储目录离线，连接目录后将自动核对"
                    if asset.post_error != target_err:
                        asset.post_error = target_err
                        asset.updated_at = now_ts
                        assets_changed = True
                continue

            confirmed_gone: list[str] = []
            still_present: list[str] = []
            for p in entry.file_paths:
                pk = _norm_key(p)
                if pk in trashed_keys or (accessible_map.get(p, False) and not Path(p).is_file()):
                    confirmed_gone.append(p)
                else:
                    still_present.append(p)
            gone_set = {_norm_key(p) for p in confirmed_gone}
            if asset.subtitle_path and _norm_key(asset.subtitle_path) in gone_set:
                asset.subtitle_path = ""
                asset.has_subtitles = False
            if asset.raw_path and _norm_key(asset.raw_path) in gone_set:
                primary_survives = bool(
                    asset.file_path and _norm_key(asset.file_path) not in gone_set
                )
                asset.raw_path = asset.file_path if primary_survives else ""
            primary_gone = bool(asset.file_path and _norm_key(asset.file_path) in gone_set)
            if primary_gone:
                self._missing_ids.add(entry.asset_id)
                asset.post_error = "部分删除：主文件已移至回收站，部分伴随文件因占用未移除，可从回收站还原或解除占用后重试"
            else:
                asset.post_error = "部分删除：部分伴随文件未能移至回收站"
            asset.updated_at = now_ts
            asset.version += 1
            partial_result = {
                "ok": False,
                "partial": True,
                "id": entry.asset_id,
                "trashed_paths": confirmed_gone,
                "failed_paths": still_present or list(entry.failed_paths),
                "asset": self._serialize_asset_locked(asset),
            }
            entry.state = "committed"
            entry.updated_at = now_ts
            entry.result = partial_result
            self._completed_delete_commits[lid] = (dict(partial_result), time.monotonic() + 300.0)
            assets_changed = True
            journal_changed = True

        if len(self._recently_deleted_ids) > 2000:
            self._recently_deleted_ids = set(list(self._recently_deleted_ids)[-500:])
        if assets_changed:
            self._save_locked()
        if journal_changed:
            try:
                self._save_delete_journal_locked()
            except OSError:
                pass
        return thumbs_to_clean

    def reconcile_on_startup(self, scan_dirs: list[Path] | None = None) -> int:
        """Delete orphan OBA temp files, recover interrupted assets, and warm missing-file cache."""
        journal_thumbs: list[Path] = []
        with self._lock:
            self._shutdown_requested = False
            self._pending_remux_jobs = []
            self._reconcile_publish_journal_locked()
            journal_thumbs = self._reconcile_delete_journal_locked()
        for thumb in journal_thumbs:
            if thumb.is_file():
                try:
                    thumb.unlink(missing_ok=True)
                except OSError:
                    pass

        with self._lock:
            changed = False
            remove_ids: list[str] = []
            pending_jobs: list[tuple[str, bool, bool]] = []
            active_publish_asset_ids = {
                plan.primary_asset_id for plan in self._publish_journal.values()
            } | {
                item.asset_id
                for plan in self._publish_journal.values()
                for item in plan.items
            }
            for asset_id, asset in list(self._assets.items()):
                if asset.status not in {"writing", "processing"}:
                    if asset.status == "ready" and asset.pending_remux:
                        container = (asset.container or "").strip().lower()
                        reencode_h264 = bool(asset.pending_remux.get("reencode_h264", False))
                        if self._can_resume_pending_remux_container(container, reencode_h264):
                            candidate = self._resolve_remux_source_path(asset)
                            if candidate is not None:
                                self._missing_ids.discard(asset_id)
                                pending_jobs.append((
                                    asset_id,
                                    reencode_h264,
                                    bool(asset.pending_remux.get("delete_raw", True)),
                                ))
                            else:
                                self._missing_ids.add(asset_id)
                    continue
                if asset_id in active_publish_asset_ids:
                    continue

                session_dir = Path(asset.file_path).parent if asset.file_path else None
                if (
                    asset.status == "writing"
                    and session_dir is not None
                    and session_dir.name.startswith(".oba_session_")
                ):
                    publish_dir = session_dir.parent
                    if not publish_dir.is_dir():
                        self._missing_ids.add(asset_id)
                        continue
                    staged_media: list[Path] = []
                    if session_dir.is_dir():
                        try:
                            staged_media = sorted(
                                [
                                    p
                                    for p in session_dir.iterdir()
                                    if p.is_file()
                                    and p.suffix.lower() in SCAN_MEDIA_EXTENSIONS
                                    and p.stat().st_size > 0
                                ],
                                key=lambda p: p.name,
                            )
                        except OSError:
                            staged_media = []
                    if staged_media:
                        now_ts = time.time()
                        orig_pending_remux = (
                            dict(asset.pending_remux)
                            if isinstance(asset.pending_remux, dict)
                            else None
                        )
                        for idx, staged in enumerate(staged_media):
                            final_file, final_srt = self._publish_staged_file(
                                staged, publish_dir, asset_id=asset_id
                            )
                            container = final_file.suffix.lstrip(".").lower() or asset.container
                            try:
                                meta = self.probe_media(final_file)
                                item_status = "ready"
                            except Exception:
                                meta = {
                                    "duration_sec": 0.0,
                                    "width": 0,
                                    "height": 0,
                                    "codec": "",
                                    "has_video": container not in {"mp3", "m4a"},
                                    "has_audio": True,
                                    "size_bytes": final_file.stat().st_size if final_file.is_file() else 0,
                                }
                                item_status = "corrupted"
                            target_id = asset_id if idx == 0 else uuid.uuid4().hex[:12]
                            thumb = (
                                self.extract_thumbnail(final_file, target_id)
                                if (item_status == "ready" and meta["has_video"])
                                else None
                            )
                            if idx == 0:
                                target_asset = asset
                            else:
                                target_asset = MediaAsset(
                                    id=target_id,
                                    room_id=asset.room_id,
                                    platform=asset.platform,
                                    anchor_name=asset.anchor_name,
                                    title=asset.title,
                                    file_path=str(final_file),
                                    raw_path=str(final_file),
                                    created_at=now_ts + idx * 0.01,
                                    updated_at=now_ts,
                                )
                                self._assets[target_id] = target_asset
                            target_asset.file_path = str(final_file)
                            target_asset.raw_path = str(final_file)
                            target_asset.container = container
                            target_asset.codec = meta["codec"] or target_asset.codec
                            target_asset.width = meta["width"]
                            target_asset.height = meta["height"]
                            target_asset.duration_sec = meta["duration_sec"]
                            target_asset.size_bytes = meta["size_bytes"]
                            try:
                                target_asset.file_mtime_ns = final_file.stat().st_mtime_ns
                            except OSError:
                                pass
                            target_asset.status = item_status
                            if (
                                orig_pending_remux
                                and item_status == "ready"
                                and container.lower() in REMUXABLE_CONTAINERS
                            ):
                                target_asset.pending_remux = dict(orig_pending_remux)
                                pending_jobs.append((
                                    target_id,
                                    bool(orig_pending_remux.get("reencode_h264", False)),
                                    bool(orig_pending_remux.get("delete_raw", True)),
                                ))
                            else:
                                target_asset.pending_remux = None
                            target_asset.has_subtitles = final_srt is not None
                            target_asset.subtitle_path = str(final_srt) if final_srt else ""
                            self._apply_extracted_thumb_locked(target_asset, thumb)
                            target_asset.post_progress = 0
                            target_asset.updated_at = time.time()
                            target_asset.version += 1
                            self._missing_ids.discard(target_id)
                        changed = True
                    else:
                        remove_ids.append(asset_id)
                        changed = True
                    self.cleanup_capture_session_dir(session_dir)
                    continue

                candidate = self._pick_intact_candidate(asset)
                if candidate is not None:
                    asset.file_path = str(candidate)
                    asset.container = candidate.suffix.lstrip(".").lower() or asset.container
                    asset.post_progress = 0
                    asset.updated_at = time.time()
                    asset.version += 1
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
                        self._missing_ids.discard(asset_id)
                        if asset.pending_remux:
                            reencode_h264 = bool(asset.pending_remux.get("reencode_h264", False))
                            if self._can_resume_pending_remux_container(
                                (asset.container or "").strip().lower(),
                                reencode_h264,
                            ):
                                pending_jobs.append((
                                    asset_id,
                                    reencode_h264,
                                    bool(asset.pending_remux.get("delete_raw", True)),
                                ))
                            else:
                                asset.pending_remux = None
                    except Exception:
                        asset.status = "corrupted"
                        asset.pending_remux = None
                        asset.size_bytes = candidate.stat().st_size if candidate.exists() else 0
                    changed = True
                else:
                    existing_zero = any(
                        Path(p).is_file() for p in (asset.file_path, asset.raw_path) if p
                    )
                    if existing_zero:
                        asset.status = "corrupted"
                        asset.pending_remux = None
                        asset.post_progress = 0
                        asset.updated_at = time.time()
                        asset.version += 1
                        changed = True
                    elif asset.status == "processing" or asset.pending_remux is not None or asset.size_bytes > 0:
                        asset.status = "ready"
                        asset.post_progress = 0
                        asset.post_error = "原片路径暂不可访问，请连接存储目录后重试转封装"
                        asset.updated_at = time.time()
                        asset.version += 1
                        self._missing_ids.add(asset_id)
                        changed = True
                    else:
                        remove_ids.append(asset_id)
                        changed = True
            discarded_thumbs: list[tuple[str, str]] = []
            for asset_id in remove_ids:
                removed = self._assets.pop(asset_id, None)
                self._missing_ids.discard(asset_id)
                self._forget_live_thumb_state_locked(asset_id)
                discarded_thumbs.append((asset_id, removed.thumb_path if removed else ""))
            writing_ids = {
                aid for aid, item in self._assets.items() if item.status == "writing"
            }
            self._live_thumb_done &= writing_ids
            for aid in list(self._live_thumb_backoff):
                if aid not in writing_ids:
                    self._live_thumb_backoff.pop(aid, None)
            if changed:
                self._save_locked()
            self._pending_remux_jobs = pending_jobs
            total_assets = len(self._assets)
        for asset_id, thumb_path in discarded_thumbs:
            self._unlink_thumb_file(asset_id, thumb_path)
        cleaned_parts = self.purge_part_files(scan_dirs)

        with self._lock:
            pending_live = any(
                item.status == "writing" and item.container.lower() not in AUDIO_ONLY_CONTAINERS
                for item in self._assets.values()
            )
        if pending_live:
            self.schedule_writing_thumbnail("")

        if total_assets <= 200:
            self.refresh_missing_cache()
        else:
            threading.Thread(
                target=self.refresh_missing_cache,
                daemon=True,
                name="asset-missing-warmup",
            ).start()
        return cleaned_parts

    @staticmethod
    def _pick_intact_candidate(asset: MediaAsset) -> Path | None:
        for raw in (asset.file_path, asset.raw_path):
            if raw:
                path = Path(raw)
                if path.is_file() and path.stat().st_size > 0:
                    return path
        return None

    @staticmethod
    def _resolve_remux_source_path(asset: MediaAsset) -> Path | None:
        for raw in (asset.raw_path, asset.file_path):
            if not raw:
                continue
            path = Path(raw)
            try:
                if path.is_file() and path.stat().st_size > 0:
                    return path
            except OSError:
                continue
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
        pending_remux: dict[str, Any] | None = None,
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
            pending_remux=dict(pending_remux) if isinstance(pending_remux, dict) else None,
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            target_key = _norm_key(file_path)
            for existing in self._assets.values():
                if (existing.file_path and _norm_key(existing.file_path) == target_key) or (
                    existing.raw_path and _norm_key(existing.raw_path) == target_key
                ):
                    raise FileExistsError(f"目标输出路径已被现有素材占用：{file_path.name}")
            self._assets[asset.id] = asset
            self._ref_counts[asset.id] = self._ref_counts.get(asset.id, 0) + 1
            try:
                self._save_locked()
            except Exception:
                self._assets.pop(asset.id, None)
                self._dec_ref_locked(asset.id)
                raise
        if asset.container.lower() not in AUDIO_ONLY_CONTAINERS:
            self.schedule_writing_thumbnail(asset.id)
        return asset

    def finish_writing_asset(
        self,
        primary_asset_id: str,
        produced_files: list[Path],
        *,
        publish_dir: Path | None = None,
        session_dir: Path | None = None,
    ) -> list[MediaAsset]:
        if session_dir is not None:
            valid_staged = [
                path
                for path in produced_files
                if _is_within_dir(path, session_dir) and path.is_file() and path.stat().st_size > 0
            ]
        else:
            valid_staged = [path for path in produced_files if path.is_file() and path.stat().st_size > 0]

        now = time.time()
        plan: _PublishPlan | None = None
        primary_pending_remux: dict[str, Any] | None = None
        primary_snapshot: tuple[str, str, str, str, int, float, float, float, int, int, str, bool, str, bool, str, str, float, dict[str, Any] | None] | None = None
        with self._lock:
            primary = self._assets.get(primary_asset_id)
            if primary is None:
                self._dec_ref_locked(primary_asset_id)
                if session_dir is not None:
                    self.cleanup_capture_session_dir(session_dir)
                return []
            if not valid_staged:
                discarded_thumb = primary.thumb_path
                self._dec_ref_locked(primary_asset_id)
                self._assets.pop(primary_asset_id, None)
                self._missing_ids.discard(primary_asset_id)
                self._forget_live_thumb_state_locked(primary_asset_id)
                self._save_locked()
                if session_dir is not None:
                    self.cleanup_capture_session_dir(session_dir)
                self._unlink_thumb_file(primary_asset_id, discarded_thumb)
                return []

            primary_pending_remux = (
                dict(primary.pending_remux) if isinstance(primary.pending_remux, dict) else None
            )
            primary_snapshot = (
                primary.file_path,
                primary.raw_path,
                primary.container,
                primary.codec,
                primary.width,
                primary.height,
                primary.duration_sec,
                primary.size_bytes,
                primary.file_mtime_ns,
                primary.version,
                primary.status,
                primary.has_subtitles,
                primary.subtitle_path,
                primary.has_thumb,
                primary.thumb_path,
                primary.post_error,
                primary.updated_at,
                dict(primary_pending_remux) if primary_pending_remux is not None else None,
            )

            if publish_dir is not None:
                plan_id = uuid.uuid4().hex[:12]
                plan_items: list[_PublishPlanItem] = []
                for idx, staged_path in enumerate(valid_staged):
                    srt_cand = staged_path.with_suffix(".srt")
                    has_srt_cand = srt_cand.is_file() and srt_cand.stat().st_size > 0
                    src_size, src_fp = _compute_file_fingerprint(staged_path)
                    srt_size, srt_fp = (
                        _compute_file_fingerprint(srt_cand) if has_srt_cand else (0, "")
                    )
                    plan_items.append(
                        _PublishPlanItem(
                            asset_id=primary_asset_id if idx == 0 else uuid.uuid4().hex[:12],
                            staged_path=str(staged_path),
                            staged_srt=str(srt_cand) if has_srt_cand else "",
                            source_size=src_size,
                            source_fingerprint=src_fp,
                            srt_size=srt_size,
                            srt_fingerprint=srt_fp,
                        )
                    )
                plan = _PublishPlan(
                    plan_id=plan_id,
                    primary_asset_id=primary_asset_id,
                    room_id=primary.room_id,
                    platform=primary.platform,
                    anchor_name=primary.anchor_name,
                    title=primary.title,
                    container=primary.container,
                    session_dir=str(session_dir) if session_dir is not None else "",
                    publish_dir=str(publish_dir),
                    created_at=now,
                    pending_remux=dict(primary_pending_remux) if primary_pending_remux is not None else None,
                    items=plan_items,
                )
                self._publish_journal[plan_id] = plan
                self._active_publish_plans.add(plan_id)
                try:
                    self._save_publish_journal_locked()
                except Exception:
                    self._active_publish_plans.discard(plan_id)
                    self._publish_journal.pop(plan_id, None)
                    self._dec_ref_locked(primary_asset_id)
                    raise

        published: list[MediaAsset] = []
        all_saved = False
        try:
            iter_entries = (
                list(enumerate(zip(valid_staged, plan.items)))
                if plan is not None
                else [(idx, (sp, None)) for idx, sp in enumerate(valid_staged)]
            )
            for index, (staged_path, plan_item) in iter_entries:
                if publish_dir is not None:
                    file_path, srt_path_obj = self._publish_staged_file(
                        staged_path,
                        publish_dir,
                        asset_id=primary_asset_id,
                        on_target_reserved=(
                            (lambda cf, cs, it=plan_item: self._record_plan_item_target(it, cf, cs))
                            if plan_item is not None
                            else None
                        ),
                    )
                    has_srt = srt_path_obj is not None
                    srt_candidate = srt_path_obj
                    srt_still_pending = False
                    if plan_item is not None and plan_item.staged_srt:
                        staged_srt_path = Path(plan_item.staged_srt)
                        try:
                            srt_still_pending = staged_srt_path.is_file() and staged_srt_path.stat().st_size > 0
                        except OSError:
                            srt_still_pending = False
                    if plan_item is not None:
                        with self._lock:
                            plan_item.target_path = str(file_path)
                            plan_item.target_srt = str(srt_path_obj) if srt_path_obj else ""
                            plan_item.published = True
                            plan_item.srt_published = (not bool(plan_item.staged_srt)) or (
                                srt_path_obj is not None and not srt_still_pending
                            )
                            try:
                                self._save_publish_journal_locked()
                            except OSError:
                                pass
                else:
                    file_path = staged_path
                    srt_candidate = file_path.with_suffix(".srt")
                    has_srt = srt_candidate.is_file() and srt_candidate.stat().st_size > 0
                    srt_still_pending = False
                container = file_path.suffix.lstrip(".").lower() or "ts"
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

                target_id = (
                    plan_item.asset_id
                    if plan_item is not None
                    else (primary_asset_id if index == 0 else uuid.uuid4().hex[:12])
                )
                thumb_path = (
                    self.extract_thumbnail(file_path, target_id)
                    if (status == "ready" and meta["has_video"])
                    else None
                )

                with self._lock:
                    inserted_new = False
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
                        inserted_new = True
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
                    if (
                        primary_pending_remux
                        and status == "ready"
                        and container.lower() in REMUXABLE_CONTAINERS
                    ):
                        asset.pending_remux = dict(primary_pending_remux)
                    else:
                        asset.pending_remux = None
                    asset.has_subtitles = has_srt
                    asset.subtitle_path = str(srt_candidate) if (has_srt and srt_candidate is not None) else ""
                    self._apply_extracted_thumb_locked(asset, thumb_path)
                    self._forget_live_thumb_state_locked(target_id)
                    if srt_still_pending and not has_srt:
                        asset.post_error = PENDING_SRT_NOTICE
                    asset.updated_at = time.time()
                    asset.version += 1
                    was_missing = target_id in self._missing_ids
                    self._missing_ids.discard(target_id)
                    try:
                        self._save_locked()
                    except Exception:
                        if inserted_new:
                            self._assets.pop(target_id, None)
                        elif index == 0 and primary_snapshot is not None:
                            (
                                asset.file_path,
                                asset.raw_path,
                                asset.container,
                                asset.codec,
                                asset.width,
                                asset.height,
                                asset.duration_sec,
                                asset.size_bytes,
                                asset.file_mtime_ns,
                                asset.version,
                                asset.status,
                                asset.has_subtitles,
                                asset.subtitle_path,
                                asset.has_thumb,
                                asset.thumb_path,
                                asset.post_error,
                                asset.updated_at,
                                prev_pending_snap,
                            ) = primary_snapshot
                            asset.pending_remux = (
                                dict(prev_pending_snap)
                                if isinstance(prev_pending_snap, dict)
                                else None
                            )
                        if was_missing:
                            self._missing_ids.add(target_id)
                        raise
                    if plan_item is not None:
                        with self._lock:
                            plan_item.saved = True
                            plan_item.committed_version = asset.version
                            plan_item.srt_published = (not bool(plan_item.staged_srt)) or (
                                has_srt and not srt_still_pending
                            )
                            plan_item.srt_saved = plan_item.srt_published
                            try:
                                self._save_publish_journal_locked()
                            except OSError:
                                pass
                    published.append(asset)

            all_items_complete = plan is None or all(
                it.saved and ((not it.staged_srt) or it.srt_saved) for it in plan.items
            )
            all_saved = all_items_complete
            if plan is not None and all_items_complete:
                with self._lock:
                    self._publish_journal.pop(plan.plan_id, None)
                    try:
                        self._save_publish_journal_locked()
                    except OSError:
                        self._publish_journal[plan.plan_id] = plan
        finally:
            with self._lock:
                if plan is not None:
                    self._active_publish_plans.discard(plan.plan_id)
                self._dec_ref_locked(primary_asset_id)
            if session_dir is not None and all_saved:
                self.cleanup_capture_session_dir(session_dir)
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
            if self._is_busy_locked(asset_id, asset):
                raise AssetBusyError("素材当前正在占用中，无法转封装。")
            src_path = self._resolve_remux_source_path(asset)
            if src_path is None:
                raise RuntimeError("原始录制文件不存在或为空。")
            if reencode_h264 and src_path.suffix.lower() == ".mp4":
                desired_name = f"{src_path.stem}_h264.mp4"
            elif src_path.suffix.lower() != ".mp4":
                desired_name = f"{src_path.stem}.mp4"
            else:
                desired_name = f"{src_path.stem}_remux.mp4"
            target_path = self._reserve_unique_path_locked(src_path.parent, desired_name)
            part_path = target_path.with_name(f"{target_path.name}.{asset_id[:6]}{MANAGED_PART_SUFFIX}")
            duration_hint = asset.duration_sec

        try:
            with self._hold_ref(asset_id):
                prev_status = "ready"
                prev_pending: dict[str, Any] | None = None
                remux_started = False
                proc: subprocess.Popen[Any] | None = None
                try:
                    with self._lock:
                        if self._shutdown_requested:
                            raise RuntimeError("应用正在退出，已保留原始文件。")
                        current = self._assets[asset_id]
                        prev_status = current.status if current.status != "processing" else "ready"
                        prev_pending = dict(current.pending_remux) if isinstance(current.pending_remux, dict) else None
                        current.status = "processing"
                        current.post_progress = 0
                        current.post_error = ""
                        current.pending_remux = {
                            "reencode_h264": bool(reencode_h264),
                            "delete_raw": bool(delete_raw),
                        }
                        current.updated_at = time.time()
                        self._save_locked()

                    self._register_temp_path(part_path, asset_id)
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
                    ]
                    if src_path.suffix.lower() == ".ts":
                        command.extend([
                            "-fflags",
                            "+genpts+discardcorrupt",
                            "-err_detect",
                            "ignore_err",
                        ])
                    command.extend([
                        "-i",
                        str(src_path),
                        "-map",
                        "0:v?",
                        "-map",
                        "0:a?",
                    ])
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

                    proc = subprocess.Popen(
                        command,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                        encoding="utf-8",
                        errors="ignore",
                        **_hidden_subprocess_kwargs(),
                    )
                    remux_started = True
                    with self._lock:
                        self._active_post_procs[asset_id] = proc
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
                    with self._lock:
                        self._active_post_procs.pop(asset_id, None)
                    if self._shutdown_requested and returncode != 0:
                        raise RuntimeError("应用正在退出，已保留原始文件。")
                    if returncode != 0:
                        raise RuntimeError(stderr_text.strip() or f"FFmpeg 转封装失败 (exit {returncode})")
                    if not part_path.is_file() or part_path.stat().st_size <= 0:
                        raise RuntimeError("生成的临时 MP4 文件为空。")

                    meta = self.probe_media(part_path)
                    target_path = self._publish_part_no_overwrite(
                        part_path, src_path.parent, desired_name, target_path
                    )
                    thumb = self.extract_thumbnail(target_path, asset_id) if meta["has_video"] else None

                    with self._lock:
                        published = self._assets[asset_id]
                        published.file_path = str(target_path)
                        if not delete_raw and _norm_key(src_path) != _norm_key(target_path):
                            published.raw_path = str(src_path)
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
                        published.pending_remux = None
                        if thumb:
                            published.thumb_path = str(thumb)
                            published.has_thumb = True
                        published.updated_at = time.time()
                        published.version += 1
                        self._missing_ids.discard(asset_id)
                        self._save_locked()

                    if delete_raw and _norm_key(src_path) != _norm_key(target_path):
                        if src_path.is_file():
                            try:
                                src_path.unlink()
                                with self._lock:
                                    if asset_id in self._assets:
                                        self._assets[asset_id].raw_path = ""
                                        self._assets[asset_id].version += 1
                                        self._save_locked()
                            except OSError:
                                with self._lock:
                                    if asset_id in self._assets and not self._assets[asset_id].raw_path:
                                        self._assets[asset_id].raw_path = str(src_path)
                                        self._assets[asset_id].version += 1
                                        self._save_locked()
                        else:
                            with self._lock:
                                if asset_id in self._assets and self._assets[asset_id].raw_path:
                                    self._assets[asset_id].raw_path = ""
                                    self._assets[asset_id].version += 1
                                    self._save_locked()

                    with self._lock:
                        return self._serialize_asset_locked(self._assets[asset_id])
                except Exception as exc:
                    part_path.unlink(missing_ok=True)
                    with self._lock:
                        self._active_post_procs.pop(asset_id, None)
                        if asset_id in self._assets:
                            rollback = self._assets[asset_id]
                            rollback.status = prev_status
                            rollback.post_progress = 0
                            rollback.post_error = str(exc)
                            if not remux_started:
                                rollback.pending_remux = prev_pending
                            elif not self._shutdown_requested:
                                rollback.pending_remux = None
                            rollback.updated_at = time.time()
                            rollback.version += 1
                            try:
                                self._save_locked()
                            except OSError:
                                pass
                    raise
                finally:
                    with self._lock:
                        self._active_post_procs.pop(asset_id, None)
                    try:
                        self._unregister_temp_path(part_path)
                    except OSError:
                        pass
        finally:
            self._release_reserved_path(target_path)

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
            desired_name = f"{safe_stem}_{clip_id[:6]}.{ext}"
            out_path = self._reserve_unique_path_locked(src_path.parent, desired_name)
            part_path = out_path.with_name(f"{out_path.name}{MANAGED_PART_SUFFIX}")

        try:
            with self._hold_ref(asset_id):
                try:
                    self._register_temp_path(part_path, asset_id)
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
                    out_path = self._publish_part_no_overwrite(
                        part_path, src_path.parent, desired_name, out_path
                    )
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
                        self._missing_ids.discard(clip.id)
                        self._save_locked()
                        return self._serialize_asset_locked(clip)
                except Exception:
                    part_path.unlink(missing_ok=True)
                    raise
                finally:
                    try:
                        self._unregister_temp_path(part_path)
                    except OSError:
                        pass
        finally:
            self._release_reserved_path(out_path)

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
                if self._is_busy_locked(aid, item) or item.status != "ready":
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
            desired_name = f"{safe_stem}_{merged_id[:6]}.{ext}"
            out_path = self._reserve_unique_path_locked(first_path.parent, desired_name)
            part_path = out_path.with_name(f"{out_path.name}{MANAGED_PART_SUFFIX}")
            list_path = out_path.with_name(f"{out_path.name}{MANAGED_CONCAT_SUFFIX}")

        try:
            with self._hold_ref(ordered_ids):
                try:
                    self._register_temp_path(part_path, ordered_ids[0])
                    self._register_temp_path(list_path, ordered_ids[0])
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
                    out_path = self._publish_part_no_overwrite(
                        part_path, first_path.parent, desired_name, out_path
                    )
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
                        self._missing_ids.discard(merged.id)
                        self._save_locked()
                        return self._serialize_asset_locked(merged)
                except Exception:
                    part_path.unlink(missing_ok=True)
                    raise
                finally:
                    list_path.unlink(missing_ok=True)
                    try:
                        self._unregister_temp_path(part_path)
                    except OSError:
                        pass
                    try:
                        self._unregister_temp_path(list_path)
                    except OSError:
                        pass
        finally:
            self._release_reserved_path(out_path)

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
            asset.version += 1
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
                asset.version += 1
                updated.append(self._serialize_asset_locked(asset))
            if updated:
                self._save_locked()
        return updated

    def _collect_asset_files_locked(self, asset: MediaAsset, *, companions_first: bool = True) -> list[str]:
        candidates = (
            (asset.subtitle_path, asset.raw_path, asset.file_path)
            if companions_first
            else (asset.file_path, asset.raw_path, asset.subtitle_path)
        )
        file_paths: list[str] = []
        seen_keys: set[str] = set()
        for candidate in candidates:
            if not candidate:
                continue
            key = _norm_key(candidate)
            if key in seen_keys:
                continue
            if Path(candidate).is_file():
                seen_keys.add(key)
                file_paths.append(candidate)
        return file_paths

    def prepare_delete_asset(self, asset_id: str) -> dict[str, Any]:
        """Acquire a 120s versioned delete lease and persist a durable delete journal entry."""
        with self._lock:
            self._purge_expired_delete_leases_locked()
            self._purge_expired_delete_commits_locked()
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._is_busy_locked(asset_id, asset):
                raise AssetBusyError("该素材正在录制或后处理中，暂时无法删除。")
            file_paths = self._collect_asset_files_locked(asset, companions_first=True)
            lease_id = uuid.uuid4().hex[:12]
            now_ts = time.time()
            self._ref_counts[asset_id] = self._ref_counts.get(asset_id, 0) + 1
            self._delete_leases[lease_id] = _DeleteLease(
                lease_id=lease_id,
                asset_id=asset_id,
                asset_version=asset.version,
                primary_path_key=_norm_key(asset.file_path) if asset.file_path else "",
                file_paths=list(file_paths),
                expires_at=time.monotonic() + 120.0,
                state="prepared",
            )
            self._delete_journal[lease_id] = _DeleteJournalEntry(
                lease_id=lease_id,
                asset_id=asset_id,
                asset_version=asset.version,
                primary_path=asset.file_path,
                file_paths=list(file_paths),
                state="prepared",
                created_at=now_ts,
                updated_at=now_ts,
            )
            try:
                self._save_delete_journal_locked()
            except Exception:
                self._delete_leases.pop(lease_id, None)
                self._delete_journal.pop(lease_id, None)
                self._dec_ref_locked(asset_id)
                raise
            return {
                "ok": True,
                "id": asset_id,
                "lease_id": lease_id,
                "asset_version": asset.version,
                "dry_run": True,
                "file_paths": file_paths,
                "primary_path": asset.file_path,
            }

    def mark_delete_trashing(self, asset_id: str, lease_id: str) -> dict[str, Any]:
        """Mark an active delete lease as actively performing OS trash operations."""
        clean_lease_id = (lease_id or "").strip()
        if not clean_lease_id:
            raise AssetLeaseError("标记删除状态缺少有效的删除租约 ID。")
        with self._lock:
            self._purge_expired_delete_leases_locked()
            lease = self._delete_leases.get(clean_lease_id)
            if lease is None or lease.asset_id != asset_id:
                raise AssetLeaseError("删除租约已过期或无效，已中止移至回收站。")
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetLeaseError("目标素材记录已不存在或索引已变更，请刷新后重试。")
            cur_primary_key = _norm_key(asset.file_path) if asset.file_path else ""
            if asset.version != lease.asset_version or cur_primary_key != lease.primary_path_key:
                raise AssetLeaseError("素材在删除期间已发生变更，已中止移至回收站。")
            prev_lease_state = lease.state
            lease.state = "trashing"
            lease.expires_at = time.monotonic() + 120.0
            now_ts = time.time()
            entry = self._delete_journal.get(clean_lease_id)
            prev_entry_state = entry.state if entry is not None else None
            if entry is None:
                entry = _DeleteJournalEntry(
                    lease_id=clean_lease_id,
                    asset_id=asset_id,
                    asset_version=lease.asset_version,
                    primary_path=asset.file_path,
                    file_paths=list(lease.file_paths),
                    state="trashing",
                    created_at=now_ts,
                    updated_at=now_ts,
                )
                self._delete_journal[clean_lease_id] = entry
            else:
                entry.state = "trashing"
                entry.updated_at = now_ts
            try:
                self._save_delete_journal_locked()
            except Exception:
                lease.state = prev_lease_state
                if prev_entry_state is None:
                    self._delete_journal.pop(clean_lease_id, None)
                else:
                    entry.state = prev_entry_state
                raise
            return {"ok": True, "id": asset_id, "lease_id": clean_lease_id, "state": "trashing"}

    def renew_delete_lease(self, asset_id: str, lease_id: str) -> dict[str, Any]:
        """Extend an active delete lease while OS trash operations are still running."""
        clean_lease_id = (lease_id or "").strip()
        if not clean_lease_id:
            raise AssetLeaseError("续约缺少有效的删除租约 ID。")
        with self._lock:
            self._purge_expired_delete_leases_locked()
            lease = self._delete_leases.get(clean_lease_id)
            if lease is None or lease.asset_id != asset_id:
                raise AssetLeaseError("删除租约已过期或无效，无法继续续约。")
            lease.expires_at = time.monotonic() + 120.0
            entry = self._delete_journal.get(clean_lease_id)
            if entry is not None:
                entry.updated_at = time.time()
            return {"ok": True, "id": asset_id, "lease_id": clean_lease_id}

    def abort_delete_asset(self, asset_id: str, lease_id: str = "") -> dict[str, Any]:
        with self._lock:
            self._purge_expired_delete_leases_locked()
            if lease_id and lease_id in self._delete_leases:
                lease = self._delete_leases.get(lease_id)
                if (
                    lease is not None
                    and lease.asset_id == asset_id
                    and lease.state in {"prepared", "trashing"}
                ):
                    self._delete_leases.pop(lease_id, None)
                    self._dec_ref_locked(asset_id)
                    self._delete_journal.pop(lease_id, None)
                    try:
                        self._save_delete_journal_locked()
                    except OSError:
                        pass
        return {"ok": True, "id": asset_id, "aborted": True}

    def _remove_asset_record_locked(self, asset_id: str, asset: MediaAsset) -> tuple[Path, list[str]]:
        file_paths = self._collect_asset_files_locked(asset, companions_first=False)
        thumb = Path(asset.thumb_path) if asset.thumb_path else self._thumbs_dir / f"{asset_id}.jpg"
        was_missing = asset_id in self._missing_ids
        prev_deleted = list(self._deleted_asset_ids)
        prev_recent = set(self._recently_deleted_ids)
        self._assets.pop(asset_id, None)
        self._missing_ids.discard(asset_id)
        self._forget_live_thumb_state_locked(asset_id)
        self._record_deleted_asset_id_locked(asset_id)
        try:
            self._save_locked()
        except Exception:
            self._assets[asset_id] = asset
            if was_missing:
                self._missing_ids.add(asset_id)
            self._deleted_asset_ids = prev_deleted
            self._recently_deleted_ids = prev_recent
            raise
        return thumb, file_paths

    def commit_delete_asset(
        self,
        asset_id: str,
        *,
        lease_id: str = "",
        permanent: bool = False,
        trashed_paths: list[str] | None = None,
        failed_paths: list[str] | None = None,
    ) -> dict[str, Any]:
        clean_lease_id = (lease_id or "").strip()
        thumb: Path | None = None
        file_paths: list[str] = []
        with self._lock:
            self._purge_expired_delete_commits_locked()
            self._purge_expired_delete_leases_locked()
            if not clean_lease_id:
                raise AssetLeaseError("删除提交缺少有效的预检租约，请重新发起删除。")
            cached = self._completed_delete_commits.get(clean_lease_id)
            if cached is not None:
                return dict(cached[0])
            journal_entry = self._delete_journal.get(clean_lease_id)
            if (
                journal_entry is not None
                and journal_entry.state == "committed"
                and journal_entry.asset_id == asset_id
                and journal_entry.result is not None
            ):
                return dict(journal_entry.result)

            lease = self._delete_leases.get(clean_lease_id)
            if lease is None or lease.asset_id != asset_id:
                raise AssetLeaseError("删除预检租约已过期或无效，素材可能已发生变更，请重新发起删除。")

            asset = self._assets.get(asset_id)
            if asset is None:
                self._delete_leases.pop(clean_lease_id, None)
                self._dec_ref_locked(asset_id)
                self._delete_journal.pop(clean_lease_id, None)
                raise AssetLeaseError("目标素材记录已不存在或索引已变更，请刷新后重试。")
            cur_primary_key = _norm_key(asset.file_path) if asset.file_path else ""
            if asset.version != lease.asset_version or cur_primary_key != lease.primary_path_key:
                self._delete_leases.pop(clean_lease_id, None)
                self._dec_ref_locked(asset_id)
                self._delete_journal.pop(clean_lease_id, None)
                raise AssetLeaseError("素材在删除期间已发生变更，已中止提交以保护新索引，请刷新后重试。")

            lease.state = "committing"
            lease.expires_at = time.monotonic() + 300.0
            now_ts = time.time()
            if journal_entry is None:
                journal_entry = _DeleteJournalEntry(
                    lease_id=clean_lease_id,
                    asset_id=asset_id,
                    asset_version=lease.asset_version,
                    primary_path=asset.file_path,
                    file_paths=list(lease.file_paths),
                    created_at=now_ts,
                )
                self._delete_journal[clean_lease_id] = journal_entry
            journal_entry.state = "committing"
            journal_entry.permanent = bool(permanent)
            journal_entry.trashed_paths = list(trashed_paths or [])
            journal_entry.failed_paths = list(failed_paths or [])
            journal_entry.updated_at = now_ts
            try:
                self._save_delete_journal_locked()
            except OSError:
                pass

            if failed_paths:
                prev_sub = asset.subtitle_path
                prev_has_sub = asset.has_subtitles
                prev_raw = asset.raw_path
                prev_post_error = asset.post_error
                prev_updated_at = asset.updated_at
                prev_version = asset.version
                was_missing = asset_id in self._missing_ids

                trashed_set = {_norm_key(p) for p in (trashed_paths or []) if p}
                if asset.subtitle_path and (
                    _norm_key(asset.subtitle_path) in trashed_set
                    or not Path(asset.subtitle_path).is_file()
                ):
                    asset.subtitle_path = ""
                    asset.has_subtitles = False
                if asset.raw_path and (
                    _norm_key(asset.raw_path) in trashed_set
                    or not Path(asset.raw_path).is_file()
                ):
                    primary_survives = bool(
                        asset.file_path
                        and _norm_key(asset.file_path) not in trashed_set
                        and Path(asset.file_path).is_file()
                    )
                    asset.raw_path = asset.file_path if primary_survives else ""
                primary_gone = bool(
                    asset.file_path
                    and (
                        _norm_key(asset.file_path) in trashed_set
                        or not Path(asset.file_path).is_file()
                    )
                )
                if primary_gone:
                    self._missing_ids.add(asset_id)
                    asset.post_error = "部分删除：主文件已移至回收站，部分伴随文件因占用未移除，可从回收站还原或解除占用后重试"
                else:
                    asset.post_error = "部分删除：部分伴随文件未能移至回收站"
                asset.updated_at = now_ts
                asset.version += 1
                try:
                    self._save_locked()
                except Exception:
                    asset.subtitle_path = prev_sub
                    asset.has_subtitles = prev_has_sub
                    asset.raw_path = prev_raw
                    asset.post_error = prev_post_error
                    asset.updated_at = prev_updated_at
                    asset.version = prev_version
                    if not was_missing:
                        self._missing_ids.discard(asset_id)
                    raise
                result = {
                    "ok": False,
                    "partial": True,
                    "id": asset_id,
                    "trashed_paths": list(trashed_paths or []),
                    "failed_paths": list(failed_paths),
                    "asset": self._serialize_asset_locked(asset),
                }
                self._delete_leases.pop(clean_lease_id, None)
                self._dec_ref_locked(asset_id)
                self._completed_delete_commits[clean_lease_id] = (dict(result), time.monotonic() + 300.0)
                journal_entry.state = "committed"
                journal_entry.updated_at = time.time()
                journal_entry.result = dict(result)
                self._prune_delete_journal_locked(journal_entry.updated_at)
                try:
                    self._save_delete_journal_locked()
                except OSError:
                    pass
                return result

            if self._ref_counts.get(asset_id, 0) > 1 or asset.status in {"writing", "processing"}:
                raise AssetBusyError("该素材正在录制或后处理中，暂时无法删除。")

            was_missing = asset_id in self._missing_ids
            was_recent = asset_id in self._recently_deleted_ids
            prev_recent = set(self._recently_deleted_ids)
            try:
                thumb, file_paths = self._remove_asset_record_locked(asset_id, asset)
            except Exception:
                self._assets[asset_id] = asset
                if was_missing:
                    self._missing_ids.add(asset_id)
                if not was_recent:
                    self._recently_deleted_ids = prev_recent
                raise
            result = {"ok": True, "id": asset_id, "file_paths": file_paths}
            self._delete_leases.pop(clean_lease_id, None)
            self._dec_ref_locked(asset_id)
            self._completed_delete_commits[clean_lease_id] = (dict(result), time.monotonic() + 300.0)
            journal_entry.state = "committed"
            journal_entry.updated_at = time.time()
            journal_entry.result = dict(result)
            self._prune_delete_journal_locked(journal_entry.updated_at)
            try:
                self._save_delete_journal_locked()
            except OSError:
                pass

        if thumb is not None and thumb.is_file():
            thumb.unlink(missing_ok=True)
        if permanent:
            for file_path in file_paths:
                try:
                    Path(file_path).unlink(missing_ok=True)
                except OSError:
                    pass
        return result

    def delete_asset(
        self,
        asset_id: str,
        permanent: bool = False,
        *,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        with self._lock:
            self._purge_expired_delete_leases_locked()
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._is_busy_locked(asset_id, asset):
                raise AssetBusyError("该素材正在录制或后处理中，暂时无法删除。")
            if dry_run:
                return {
                    "ok": True,
                    "id": asset_id,
                    "dry_run": True,
                    "file_paths": self._collect_asset_files_locked(asset, companions_first=False),
                }
            thumb, file_paths = self._remove_asset_record_locked(asset_id, asset)
        if thumb.is_file():
            thumb.unlink(missing_ok=True)
        if permanent:
            for file_path in file_paths:
                try:
                    Path(file_path).unlink(missing_ok=True)
                except OSError:
                    pass
        return {"ok": True, "id": asset_id, "file_paths": file_paths}

    def trash_asset(self, asset_id: str) -> dict[str, Any]:
        """Safely trash an asset using the existing delete lease flow."""
        prepared = self.prepare_delete_asset(asset_id)
        lease_id = str(prepared.get("lease_id") or "")
        file_paths = [str(path) for path in (prepared.get("file_paths") or []) if path]
        try:
            self.mark_delete_trashing(asset_id, lease_id=lease_id)
            trashed: list[str] = []
            failed: list[str] = []
            for file_path in file_paths:
                try:
                    self._move_path_to_trash(file_path)
                    trashed.append(file_path)
                except OSError:
                    failed.append(file_path)
            if failed:
                if trashed:
                    self.commit_delete_asset(
                        asset_id,
                        lease_id=lease_id,
                        permanent=False,
                        trashed_paths=trashed,
                        failed_paths=failed,
                    )
                else:
                    self.abort_delete_asset(asset_id, lease_id=lease_id)
                raise RuntimeError("部分素材文件无法移至回收站。")
            return self.commit_delete_asset(
                asset_id,
                lease_id=lease_id,
                permanent=False,
                trashed_paths=trashed,
                failed_paths=[],
            )
        except (AssetBusyError, AssetLeaseError, AssetNotFoundError):
            try:
                self.abort_delete_asset(asset_id, lease_id=lease_id)
            except Exception:
                pass
            raise

    def _move_path_to_trash(self, file_path: str) -> None:
        path = Path(file_path)
        if not path.exists():
            return
        trash_root = self._data_dir / "recorder" / "trash"
        trash_root.mkdir(parents=True, exist_ok=True)
        dest = trash_root / f"{int(time.time() * 1000)}-{path.name}"
        index = 1
        while dest.exists():
            dest = trash_root / f"{int(time.time() * 1000)}-{index}-{path.name}"
            index += 1
        shutil.move(str(path), str(dest))

    def _directory_disk_info(self, root_path: Path) -> dict[str, Any]:
        cache_key = _norm_key(root_path)
        now = time.monotonic()
        cached = self._disk_usage_cache.get(cache_key)
        if cached and now - cached[0] < DISK_USAGE_CACHE_TTL_SEC:
            return dict(cached[1])

        probe = _nearest_existing_path(root_path)
        if probe is None:
            info = {
                "disk_free_bytes": None,
                "disk_total_bytes": None,
                "disk_state": "unavailable",
            }
            self._disk_usage_cache[cache_key] = (now, info)
            return dict(info)
        try:
            usage = shutil.disk_usage(probe)
            free_bytes = int(usage.free)
            total_bytes = int(usage.total)
            if free_bytes < DISK_CRITICAL_FREE_BYTES:
                disk_state = "critical"
            elif free_bytes < DISK_LOW_FREE_BYTES:
                disk_state = "low"
            else:
                disk_state = "ok"
            info = {
                "disk_free_bytes": free_bytes,
                "disk_total_bytes": total_bytes,
                "disk_state": disk_state,
            }
        except OSError:
            info = {
                "disk_free_bytes": None,
                "disk_total_bytes": None,
                "disk_state": "unavailable",
            }
        self._disk_usage_cache[cache_key] = (now, info)
        return dict(info)

    def unmanaged_assets_summary(self) -> dict[str, Any]:
        with self._lock:
            assets_snapshot = list(self._assets.values())
            roots = list(self._all_roots_locked())

        unmanaged_paths: list[Path] = []
        for asset in assets_snapshot:
            if not asset.file_path:
                continue
            parent = Path(asset.file_path).parent
            owner = None
            best_len = -1
            for root in roots:
                root_path = Path(root.path)
                if _is_within_dir(parent, root_path):
                    key_len = len(_norm_key(root_path))
                    if key_len > best_len:
                        owner = root
                        best_len = key_len
            if owner is None:
                unmanaged_paths.append(Path(asset.file_path))

        grouped: dict[str, list[Path]] = {}
        for file_path in unmanaged_paths:
            parent = _canonical_path(file_path.parent)
            drive_key = parent.drive or parent.anchor or str(parent)
            grouped.setdefault(drive_key, []).append(parent)

        def overlaps_registered_root(candidate: Path) -> bool:
            for root in roots:
                root_path = Path(root.path)
                if _is_within_dir(candidate, root_path) or _is_within_dir(root_path, candidate):
                    return True
            return False

        def accept_candidate(candidate: Path, suggested: list[str], seen: set[str]) -> None:
            if _is_unsafe_library_root(candidate) or overlaps_registered_root(candidate):
                return
            key = _norm_key(candidate)
            if key in seen:
                return
            seen.add(key)
            suggested.append(str(candidate))

        suggested: list[str] = []
        seen: set[str] = set()
        for parents in grouped.values():
            common: Path | None = None
            try:
                common = Path(os.path.commonpath([str(item) for item in parents]))
            except ValueError:
                common = None
            if (
                common is not None
                and not _is_unsafe_library_root(common)
                and not overlaps_registered_root(common)
            ):
                accept_candidate(common, suggested, seen)
                continue
            for parent in parents:
                accept_candidate(parent, suggested, seen)

        return {"count": len(unmanaged_paths), "suggested_paths": suggested}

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
        observed_present: set[str] = set()
        observed_missing: set[str] = set()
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
            missing_count = 0
            for item, _p, _r in root_items:
                if item.status in {"writing", "processing"}:
                    observed_present.add(item.id)
                    continue
                if not item.file_path or not Path(item.file_path).is_file():
                    missing_count += 1
                    if accessible:
                        observed_missing.add(item.id)
                else:
                    observed_present.add(item.id)
            direct_root_count = sum(1 for _item, _p, rel in root_items if rel == "")
            total_bytes = sum(item.size_bytes for item, _p, _r in root_items)

            subfolder_nodes: list[dict[str, Any]] = []
            for sub_rel, sub_full, depth in sorted(disk_dirs, key=lambda x: x[0].lower()):
                prefix = f"{sub_rel}/"
                sub_direct = 0
                sub_total = 0
                sub_bytes = 0
                sub_path_obj = Path(sub_full)
                for item, _p, item_rel in root_items:
                    if item_rel == sub_rel:
                        sub_direct += 1
                        sub_total += 1
                        sub_bytes += item.size_bytes
                    elif item_rel.startswith(prefix):
                        sub_total += 1
                        sub_bytes += item.size_bytes
                companion_count = sum(
                    1
                    for item in assets_snapshot
                    for file_in, raw_in, srt_in in (_asset_paths_in_folder(item, sub_path_obj),)
                    if not file_in and (raw_in or srt_in)
                )
                subfolder_nodes.append({
                    "name": sub_path_obj.name,
                    "path": sub_full,
                    "relative_path": sub_rel,
                    "depth": depth,
                    "asset_count": sub_total,
                    "direct_count": sub_direct,
                    "companion_count": companion_count,
                    "total_bytes": sub_bytes,
                })

            disk_info = self._directory_disk_info(root_path)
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
                "disk_free_bytes": disk_info["disk_free_bytes"],
                "disk_total_bytes": disk_info["disk_total_bytes"],
                "disk_state": disk_info["disk_state"],
            })

        with self._lock:
            active_ids = set(self._assets.keys())
            self._missing_ids &= active_ids
            self._missing_ids -= observed_present
            self._missing_ids |= (observed_missing & active_ids)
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
            raise ValueError("当前录制目录不可移出，请先将其他路径设为录制目录。")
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
                    if self._is_busy_locked(aid, asset):
                        raise AssetBusyError("该目录中有正在录制或后处理的素材，暂无法移出。")
                    owned_ids.append(aid)

            thumbs_to_clean: list[Path] = []
            for aid in owned_ids:
                removed = self._assets.pop(aid, None)
                self._missing_ids.discard(aid)
                self._forget_live_thumb_state_locked(aid)
                self._record_deleted_asset_id_locked(aid)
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
            journal_thumbs: list[Path] = []
            with self._lock:
                self._reconcile_publish_journal_locked()
                journal_thumbs = self._reconcile_delete_journal_locked()
            for thumb in journal_thumbs:
                if thumb.is_file():
                    try:
                        thumb.unlink(missing_ok=True)
                    except OSError:
                        pass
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
                raw_owned_paths: set[str] = set()
                for asset in self._assets.values():
                    file_key = _norm_key(asset.file_path) if asset.file_path else ""
                    if file_key:
                        by_path[file_key] = asset
                    if asset.raw_path:
                        raw_key = _norm_key(asset.raw_path)
                        if raw_key and raw_key != file_key:
                            raw_owned_paths.add(raw_key)
                inflight_publish_keys = self._publish_journal_target_keys_locked() | set(self._reserved_paths)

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
            unchanged_present_ids: list[str] = []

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
                        if existing is None and norm in inflight_publish_keys:
                            summary["unchanged"] += 1
                            continue
                        if existing is None and norm in raw_owned_paths:
                            for asset in self._assets.values():
                                if asset.raw_path and _norm_key(asset.raw_path) == norm:
                                    unchanged_present_ids.append(asset.id)
                            summary["unchanged"] += 1
                            continue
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
                                unchanged_present_ids.append(existing.id)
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
                owned_srt_by_key = {
                    _norm_key(a.subtitle_path): a.id
                    for a in self._assets.values()
                    if a.subtitle_path
                }

                pending_srt_asset_ids = {
                    item.asset_id
                    for plan in self._publish_journal.values()
                    for item in plan.items
                    if item.staged_srt and not item.srt_saved
                }
                for asset_id, file_path, size_bytes, mtime_ns, meta, thumb, ok in probed_updates:
                    asset = self._assets.get(asset_id)
                    if asset is None or self._ref_counts.get(asset_id, 0) > 0 or asset.status in {"writing", "processing"}:
                        if thumb and thumb.is_file():
                            thumb.unlink(missing_ok=True)
                        continue
                    existing_srt = Path(asset.subtitle_path) if asset.subtitle_path else None
                    has_existing_srt = False
                    if existing_srt is not None:
                        try:
                            has_existing_srt = existing_srt.is_file() and existing_srt.stat().st_size > 0
                        except OSError:
                            has_existing_srt = False
                    if has_existing_srt and existing_srt is not None:
                        resolved_srt: Path | None = existing_srt
                    elif asset_id in pending_srt_asset_ids:
                        resolved_srt = None
                    else:
                        cand_srt = file_path.with_suffix(".srt")
                        try:
                            cand_valid = cand_srt.is_file() and cand_srt.stat().st_size > 0
                        except OSError:
                            cand_valid = False
                        owner_of_cand = owned_srt_by_key.get(_norm_key(cand_srt)) if cand_valid else None
                        resolved_srt = cand_srt if (cand_valid and owner_of_cand in (None, asset_id)) else None
                    has_srt = resolved_srt is not None
                    if asset.subtitle_path:
                        old_srt_key = _norm_key(asset.subtitle_path)
                        if owned_srt_by_key.get(old_srt_key) == asset_id:
                            owned_srt_by_key.pop(old_srt_key, None)
                    if resolved_srt is not None:
                        owned_srt_by_key[_norm_key(resolved_srt)] = asset_id
                    asset.file_path = str(file_path)
                    asset.container = file_path.suffix.lstrip(".").lower() or asset.container
                    asset.file_mtime_ns = mtime_ns
                    asset.has_subtitles = has_srt
                    asset.subtitle_path = str(resolved_srt) if resolved_srt is not None else ""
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
                    asset.version += 1
                    assets_changed = True

                inflight_commit_keys = self._publish_journal_target_keys_locked() | set(self._reserved_paths)
                for new_id, file_path, root, size_bytes, mtime_ns, meta, thumb, ok in probed_new:
                    norm = _norm_key(file_path)
                    if norm in current_keys or norm in inflight_commit_keys:
                        if thumb and thumb.is_file():
                            thumb.unlink(missing_ok=True)
                        continue
                    platform, anchor, title = self._infer_asset_metadata(file_path, root)
                    ext = file_path.suffix.lstrip(".").lower() or "mp4"
                    srt_candidate = file_path.with_suffix(".srt")
                    try:
                        cand_ok = srt_candidate.is_file() and srt_candidate.stat().st_size > 0
                    except OSError:
                        cand_ok = False
                    has_srt = bool(cand_ok and _norm_key(srt_candidate) not in owned_srt_by_key)
                    if has_srt:
                        owned_srt_by_key[_norm_key(srt_candidate)] = new_id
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
                    pending_journal_ids = {
                        entry.asset_id
                        for entry in self._delete_journal.values()
                        if entry.state in {"prepared", "needs_reconcile", "trashing", "committing"}
                    }
                    remove_ids: list[str] = []
                    for aid, asset in self._assets.items():
                        if (
                            self._ref_counts.get(aid, 0) > 0
                            or asset.status in {"writing", "processing"}
                            or aid in pending_journal_ids
                            or asset.post_error.startswith("部分删除")
                        ):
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
                        self._missing_ids.discard(aid)
                        self._forget_live_thumb_state_locked(aid)
                        self._record_deleted_asset_id_locked(aid)
                        if removed:
                            thumbs_to_clean.append(
                                Path(removed.thumb_path) if removed.thumb_path else self._thumbs_dir / f"{aid}.jpg"
                            )
                            summary["removed"] += 1
                            assets_changed = True

                for aid in unchanged_present_ids:
                    self._missing_ids.discard(aid)
                    existing_asset = self._assets.get(aid)
                    if existing_asset is not None and existing_asset.pending_remux and existing_asset.post_error:
                        existing_asset.post_error = ""
                        existing_asset.updated_at = now
                        existing_asset.version += 1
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
                if any(_asset_paths_in_folder(asset, old_dir)):
                    if self._is_busy_locked(aid, asset):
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
                    asset.version += 1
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
            primary_affected_ids: list[str] = []
            companion_affected: list[tuple[str, bool, bool]] = []
            for aid, asset in self._assets.items():
                file_in, raw_in, srt_in = _asset_paths_in_folder(asset, target)
                if not (file_in or raw_in or srt_in):
                    continue
                if self._is_busy_locked(aid, asset):
                    raise AssetBusyError("文件夹内有正在录制或后处理的素材，暂无法删除。")
                if file_in:
                    primary_affected_ids.append(aid)
                else:
                    companion_affected.append((aid, raw_in, srt_in))
            if dry_run:
                return {
                    "ok": True,
                    "folder_path": str(target),
                    "affected_count": len(primary_affected_ids) + len(companion_affected),
                    "primary_affected_count": len(primary_affected_ids),
                    "companion_affected_count": len(companion_affected),
                }

            thumbs_to_clean: list[Path] = []
            for aid in primary_affected_ids:
                removed = self._assets.pop(aid, None)
                self._missing_ids.discard(aid)
                self._forget_live_thumb_state_locked(aid)
                self._record_deleted_asset_id_locked(aid)
                if removed:
                    thumbs_to_clean.append(
                        Path(removed.thumb_path) if removed.thumb_path else self._thumbs_dir / f"{aid}.jpg"
                    )
            now = time.time()
            for aid, raw_in, srt_in in companion_affected:
                comp_asset = self._assets.get(aid)
                if comp_asset is None:
                    continue
                if raw_in:
                    comp_asset.raw_path = ""
                if srt_in:
                    comp_asset.subtitle_path = ""
                    comp_asset.has_subtitles = False
                comp_asset.updated_at = now
                comp_asset.version += 1
            if primary_affected_ids or companion_affected:
                self._save_locked()

        for thumb in thumbs_to_clean:
            if thumb.is_file():
                thumb.unlink(missing_ok=True)
        if permanent and target.is_dir():
            shutil.rmtree(target)
        return {
            "ok": True,
            "folder_path": str(target),
            "removed_assets": len(primary_affected_ids),
            "cleared_companions": len(companion_affected),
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
        reserved_group: list[Path] = []
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._is_busy_locked(asset_id, asset):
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
            same_file = _norm_key(dst_path) == _norm_key(src_path)
            if not same_file and (dst_path.exists() or _norm_key(dst_path) in self._reserved_paths):
                raise ValueError(f"同名文件「{dst_path.name}」已存在。")
            old_srt = Path(asset.subtitle_path) if asset.subtitle_path else src_path.with_suffix(".srt")
            has_srt = old_srt.is_file()
            new_srt = dst_path.with_suffix(".srt")
            if has_srt and _norm_key(new_srt) != _norm_key(old_srt) and (
                new_srt.exists() or _norm_key(new_srt) in self._reserved_paths
            ):
                raise ValueError(f"目标同名伴随字幕「{new_srt.name}」已存在，请更换文件名。")
            if not same_file:
                self._reserved_paths.add(_norm_key(dst_path))
                reserved_group.append(dst_path)
                if has_srt and _norm_key(new_srt) != _norm_key(old_srt):
                    self._reserved_paths.add(_norm_key(new_srt))
                    reserved_group.append(new_srt)

        try:
            with self._hold_ref(asset_id):
                if same_file:
                    os.rename(src_path, dst_path)
                else:
                    _move_no_overwrite(
                        src_path,
                        dst_path,
                        on_register=lambda p, aid=asset_id: self._register_temp_path(p, aid),
                        on_unregister=self._unregister_temp_path,
                    )
                renamed_srt = False
                if has_srt:
                    if _norm_key(old_srt) == _norm_key(new_srt):
                        if old_srt.name != new_srt.name:
                            os.rename(old_srt, new_srt)
                        renamed_srt = True
                    else:
                        _move_no_overwrite(
                            old_srt,
                            new_srt,
                            on_register=lambda p, aid=asset_id: self._register_temp_path(p, aid),
                            on_unregister=self._unregister_temp_path,
                        )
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
                    if renamed_srt:
                        cur.subtitle_path = str(new_srt)
                    if sync_title:
                        cur.title = safe_stem
                    cur.file_mtime_ns = mtime_ns
                    cur.updated_at = time.time()
                    cur.version += 1
                    self._save_locked()
                    return self._serialize_asset_locked(cur)
        finally:
            self._release_reserved_paths(reserved_group)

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
                if self._is_busy_locked(aid, asset):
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
                old_srt = Path(asset.subtitle_path) if asset.subtitle_path else src_path.with_suffix(".srt")
                has_srt = old_srt.is_file()
                old_raw = Path(asset.raw_path) if asset.raw_path else None
                has_distinct_raw = bool(
                    old_raw is not None
                    and _norm_key(old_raw) != _norm_key(src_path)
                    and old_raw.is_file()
                )
                raw_same_suffix = bool(
                    has_distinct_raw
                    and old_raw is not None
                    and old_raw.suffix.lower() == src_path.suffix.lower()
                )
                suffixes_list: list[str] = []
                if has_srt:
                    suffixes_list.append(".srt")
                if has_distinct_raw and old_raw is not None and not raw_same_suffix and old_raw.suffix:
                    suffixes_list.append(old_raw.suffix)
                companion_suffixes = tuple(suffixes_list)
                reserved_paths: list[Path] = []
                dst_file: Path | None = None
                dst_srt: Path | None = None
                dst_raw: Path | None = None
                try:
                    for _attempt in range(32):
                        with self._lock:
                            if reserved_paths:
                                for p in reserved_paths:
                                    self._reserved_paths.discard(_norm_key(p))
                                reserved_paths.clear()
                            dst_file, companions = self._reserve_unique_group_locked(
                                dst_dir,
                                src_path.name,
                                companion_suffixes,
                            )
                            reserved_paths = [dst_file, *companions]
                            if raw_same_suffix and old_raw is not None:
                                extra_raw = self._reserve_unique_path_locked(dst_dir, old_raw.name)
                                reserved_paths.append(extra_raw)
                            else:
                                extra_raw = None
                        try:
                            _move_no_overwrite(
                                src_path,
                                dst_file,
                                on_register=lambda p, asset_id=aid: self._register_temp_path(p, asset_id),
                                on_unregister=self._unregister_temp_path,
                            )
                            dst_srt = dst_file.with_suffix(".srt") if has_srt else None
                            if has_distinct_raw and old_raw is not None:
                                dst_raw = extra_raw if raw_same_suffix else dst_file.with_suffix(old_raw.suffix)
                            break
                        except FileExistsError:
                            dst_file = None
                            continue
                    if dst_file is None:
                        raise FileExistsError(f"无法为「{src_path.name}」分配不冲突的目标文件名。")

                    moved_srt_path = ""
                    if has_srt and dst_srt is not None:
                        try:
                            _move_no_overwrite(
                                old_srt,
                                dst_srt,
                                on_register=lambda p, asset_id=aid: self._register_temp_path(p, asset_id),
                                on_unregister=self._unregister_temp_path,
                            )
                            moved_srt_path = str(dst_srt)
                        except OSError:
                            moved_srt_path = str(old_srt)

                    moved_raw_path = ""
                    if has_distinct_raw and old_raw is not None and dst_raw is not None:
                        try:
                            _move_no_overwrite(
                                old_raw,
                                dst_raw,
                                on_register=lambda p, asset_id=aid: self._register_temp_path(p, asset_id),
                                on_unregister=self._unregister_temp_path,
                            )
                            moved_raw_path = str(dst_raw)
                        except OSError:
                            moved_raw_path = str(old_raw)
                finally:
                    self._release_reserved_paths(reserved_paths)
                try:
                    mtime_ns = dst_file.stat().st_mtime_ns
                except OSError:
                    mtime_ns = 0
                with self._lock:
                    cur = self._assets[aid]
                    old_file_str = cur.file_path
                    cur.file_path = str(dst_file)
                    if moved_raw_path:
                        cur.raw_path = moved_raw_path
                    elif cur.raw_path and _norm_key(cur.raw_path) == _norm_key(old_file_str):
                        cur.raw_path = str(dst_file)
                    if moved_srt_path:
                        cur.subtitle_path = moved_srt_path
                    cur.file_mtime_ns = mtime_ns
                    cur.updated_at = time.time()
                    cur.version += 1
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
                reserved_import: Path | None = None
                dest_path = None
                try:
                    for _attempt in range(32):
                        with self._lock:
                            if reserved_import is not None:
                                self._reserved_paths.discard(_norm_key(reserved_import))
                            reserved_import = self._reserve_unique_path_locked(dst_dir, src_path.name)
                        try:
                            if _norm_key(src_path) != _norm_key(reserved_import):
                                _copy_no_overwrite(
                                    src_path,
                                    reserved_import,
                                    on_register=lambda p: self._register_temp_path(p, ""),
                                    on_unregister=self._unregister_temp_path,
                                )
                            dest_path = reserved_import
                            break
                        except FileExistsError:
                            continue
                    if dest_path is None:
                        raise FileExistsError(f"无法为「{src_path.name}」分配不冲突的导入目标文件名。")
                finally:
                    if reserved_import is not None:
                        self._release_reserved_path(reserved_import)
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
                self._missing_ids.discard(asset.id)
                self._save_locked()
                imported.append(self._serialize_asset_locked(asset))

        return {
            "ok": True,
            "imported": imported,
            "skipped": skipped,
            "directories": self.list_directories(),
        }

    def register_pulled_asset(
        self,
        file_path: str,
        *,
        directory_id: str = "",
        metadata: dict[str, Any] | None = None,
        source: str = "pulled",
    ) -> dict[str, Any]:
        """Index a file already moved into a managed library directory without copying it."""
        dest_path = _canonical_path(file_path)
        if not dest_path.is_file():
            raise ValueError("拉取完成的素材文件不存在。")
        if dest_path.suffix.lower() not in SCAN_MEDIA_EXTENSIONS:
            raise ValueError("不支持的媒体格式。")

        wanted_dir = (directory_id or "").strip()
        with self._lock:
            owner: AssetDirectory | None = None
            if wanted_dir:
                for entry in self._all_roots_locked():
                    if entry.id == wanted_dir:
                        owner = entry
                        break
                if owner is None:
                    raise AssetNotFoundError(f"找不到素材目录：{wanted_dir}")
                if not _is_within_dir(dest_path, Path(owner.path)):
                    raise ValueError("拉取文件不在指定的本机素材目录内。")
            else:
                owner, _rel = self._resolve_owner_directory_locked(dest_path.parent)
                if owner is None:
                    raise ValueError("拉取文件不在已管理的本机素材目录内。")

            existing_keys = {
                _norm_key(asset.file_path): asset
                for asset in self._assets.values()
                if asset.file_path
            }
            already = existing_keys.get(_norm_key(dest_path))
            if already is not None:
                return {
                    "ok": True,
                    "asset": self._serialize_asset_locked(already),
                    "already_registered": True,
                    "directories": self.list_directories(),
                }

        asset_id = uuid.uuid4().hex[:12]
        try:
            meta = self.probe_media(dest_path)
            thumb = self.extract_thumbnail(dest_path, asset_id) if meta["has_video"] else None
            status = "ready"
        except Exception:
            try:
                size_bytes = dest_path.stat().st_size
            except OSError:
                size_bytes = 0
            meta = {
                "duration_sec": 0.0,
                "width": 0,
                "height": 0,
                "codec": "",
                "has_video": dest_path.suffix.lower() not in {".mp3", ".m4a"},
                "size_bytes": size_bytes,
            }
            thumb = None
            status = "corrupted"

        try:
            mtime_ns = dest_path.stat().st_mtime_ns
        except OSError:
            mtime_ns = 0
        now = time.time()
        platform, anchor, title = self._infer_asset_metadata(dest_path, owner)
        extra = metadata if isinstance(metadata, dict) else {}
        if str(extra.get("title") or "").strip():
            title = str(extra.get("title")).strip()
        if str(extra.get("anchor_name") or "").strip():
            anchor = str(extra.get("anchor_name")).strip()
        if str(extra.get("platform") or "").strip():
            platform = str(extra.get("platform")).strip()
        tags_raw = extra.get("tags")
        tags = [str(tag).strip() for tag in tags_raw if str(tag).strip()] if isinstance(tags_raw, list) else []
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
            starred=bool(extra.get("starred", False)),
            tags=tags,
            note=str(extra.get("note") or ""),
            file_mtime_ns=mtime_ns,
            source=str(source or "pulled"),
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            self._assets[asset.id] = asset
            self._missing_ids.discard(asset.id)
            self._save_locked()
            self._assets_revision += 1
            serialized = self._serialize_asset_locked(asset)
        return {
            "ok": True,
            "asset": serialized,
            "already_registered": False,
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
            if self._is_busy_locked(asset_id, asset):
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
                cur.version += 1
                self._save_locked()
                return self._serialize_asset_locked(cur)

    def reprobe_asset(self, asset_id: str) -> dict[str, Any]:
        with self._lock:
            asset = self._assets.get(asset_id)
            if asset is None:
                raise AssetNotFoundError(f"找不到素材：{asset_id}")
            if self._is_busy_locked(asset_id, asset):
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
                cur.version += 1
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
                if owner is None and asset.file_path and not _asset_parent_accessible(asset.file_path):
                    continue
                if not asset.file_path or not Path(asset.file_path).is_file():
                    remove_ids.append(aid)
            thumbs_to_clean: list[Path] = []
            for aid in remove_ids:
                removed = self._assets.pop(aid, None)
                self._missing_ids.discard(aid)
                self._forget_live_thumb_state_locked(aid)
                self._record_deleted_asset_id_locked(aid)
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
        """Return repository counts in O(1) memory without synchronous disk stat calls."""
        with self._lock:
            return {
                "directory_count": 1 + len(self._directories),
                "missing_asset_count": len(self._missing_ids),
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
        created_after: float | None = None,
        sort: str = "created_desc",
        q: str = "",
    ) -> dict[str, Any]:
        room_filter = room_id.strip()
        dir_filter = directory_id.strip()
        folder_filter = os.path.normpath(os.path.abspath(os.path.expanduser(folder_path.strip()))) if folder_path.strip() else ""
        folder_filter_key = os.path.normcase(folder_filter) if folder_filter else ""
        folder_filter_sep = (folder_filter_key.rstrip("\\/") + os.sep) if folder_filter_key else ""
        platform_filter = platform.strip()
        container_filter = container.strip().lower()
        tag_filter = tag.strip().lower()
        source_filter = source.strip().lower()
        sort_key = sort.strip().lower() or "created_desc"
        query = q.strip().lower()

        with self._lock:
            items_snapshot = list(self._assets.values())
            roots_snapshot = [
                (
                    entry.id,
                    os.path.normpath(entry.path),
                    _norm_key(entry.path),
                    _norm_key(entry.path).rstrip("\\/") + os.sep,
                )
                for entry in self._all_roots_locked()
            ]
            missing_snapshot = set(self._missing_ids)

        roots_sorted = sorted(roots_snapshot, key=lambda r: len(r[2]), reverse=True)
        owner_cache: dict[str, tuple[str, str]] = {}
        small_lib = len(items_snapshot) <= 200

        def owner_for_folder(folder_str: str) -> tuple[str, str]:
            if not folder_str:
                return "external", ""
            cached = owner_cache.get(folder_str)
            if cached is not None:
                return cached
            folder_norm = os.path.normpath(os.path.abspath(folder_str))
            folder_key = os.path.normcase(folder_norm)
            for rid, rpath, rkey, rsep in roots_sorted:
                if folder_key == rkey or folder_key.startswith(rsep):
                    rel = "" if folder_key == rkey else os.path.relpath(folder_norm, rpath).replace("\\", "/")
                    res = (rid, "" if rel == "." else rel)
                    owner_cache[folder_str] = res
                    return res
            res = ("external", "")
            owner_cache[folder_str] = res
            return res

        all_tags: set[str] = set()
        all_platforms: set[str] = set()
        matched: list[tuple[MediaAsset, str, str, bool, str]] = []
        total_bytes = 0
        total_duration_sec = 0.0

        for item in items_snapshot:
            for t in item.tags:
                if t:
                    all_tags.add(t)
            if item.platform:
                all_platforms.add(item.platform)

            if room_filter and item.room_id != room_filter:
                continue
            file_path = item.file_path
            folder_str = os.path.dirname(file_path) if file_path else ""
            owner_id, rel_dir = owner_for_folder(folder_str)
            if dir_filter and owner_id != dir_filter:
                continue
            if folder_filter_key:
                if not folder_str:
                    continue
                parent_key = os.path.normcase(os.path.normpath(os.path.abspath(folder_str)))
                if recursive:
                    if parent_key != folder_filter_key and not parent_key.startswith(folder_filter_sep):
                        continue
                elif parent_key != folder_filter_key:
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
            if small_lib:
                file_exists = bool(file_path) and os.path.isfile(file_path)
            else:
                file_exists = bool(file_path) and (item.id not in missing_snapshot)
            if missing is not None and (not file_exists) is not missing:
                continue

            file_name = os.path.basename(file_path) if file_path else ""
            asset_ts = (
                item.created_at
                if item.created_at > 0
                else (item.file_mtime_ns / 1e9 if item.file_mtime_ns > 0 else 0.0)
            )
            if created_after is not None and asset_ts < created_after:
                continue
            if query:
                haystack = " ".join([
                    item.anchor_name,
                    item.title,
                    item.platform,
                    item.note,
                    file_name,
                    *item.tags,
                ]).lower()
                if query not in haystack:
                    continue

            matched.append((item, owner_id, rel_dir, file_exists, file_name))
            total_bytes += item.size_bytes
            total_duration_sec += item.duration_sec

        def _row_ts(row: tuple[MediaAsset, str, str, bool, str]) -> float:
            asset = row[0]
            if asset.created_at > 0:
                return asset.created_at
            return asset.file_mtime_ns / 1e9 if asset.file_mtime_ns > 0 else 0.0

        def _row_title(row: tuple[MediaAsset, str, str, bool, str]) -> str:
            return (row[0].title or row[0].anchor_name or row[4]).lower()

        if sort_key == "created_asc":
            matched.sort(key=lambda row: (_row_ts(row), _row_title(row)))
        elif sort_key == "size_desc":
            matched.sort(key=lambda row: (row[0].size_bytes, _row_ts(row)), reverse=True)
        elif sort_key == "size_asc":
            matched.sort(key=lambda row: (row[0].size_bytes, _row_ts(row)))
        elif sort_key == "duration_desc":
            matched.sort(key=lambda row: (row[0].duration_sec, _row_ts(row)), reverse=True)
        elif sort_key == "duration_asc":
            matched.sort(key=lambda row: (row[0].duration_sec, _row_ts(row)))
        elif sort_key == "title_asc":
            matched.sort(key=lambda row: (_row_title(row), -_row_ts(row)))
        elif sort_key == "title_desc":
            matched.sort(key=lambda row: (_row_title(row), _row_ts(row)), reverse=True)
        elif sort_key == "container_asc":
            matched.sort(key=lambda row: ((row[0].container or "").lower(), -_row_ts(row)))
        elif sort_key == "container_desc":
            matched.sort(key=lambda row: ((row[0].container or "").lower(), _row_ts(row)), reverse=True)
        else:
            matched.sort(key=lambda row: (_row_ts(row), _row_title(row)), reverse=True)

        return {
            "assets": [
                item.to_public_dict(
                    directory_id=owner_id,
                    relative_dir=rel_dir,
                    file_exists_override=file_exists,
                )
                for item, owner_id, rel_dir, file_exists, _fname in matched
            ],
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
        created_after: float | None = None,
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
            created_after=created_after,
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
