from __future__ import annotations

import asyncio
import copy
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from time import monotonic as _monotonic_clock
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

from local_proxy.assets import (
    REMUXABLE_CONTAINERS,
    AssetBusyError,
    AssetStore,
    MediaAsset,
    _hidden_subprocess_kwargs,
    _is_within_dir,
    _sanitize_filename,
)
from local_proxy.cookies import PlatformCookieStore
from local_proxy.notifier import PushPlusNotifier


SUPPORTED_FORMATS = {"ts", "mp4", "flv", "mkv", "mp3", "m4a"}
MAX_CONCURRENT_TASKS = 64
MAX_ROOM_NOTE_LENGTH = 4000
BEIJING_TZ = datetime.timezone(datetime.timedelta(hours=8))
ONLY_FLV_PLATFORMS = {"Shopee直播", "花椒直播"}
ONLY_AUDIO_PLATFORMS = {"猫耳FM直播", "Look直播"}
OVERSEAS_PLATFORMS = [
    "TikTok直播",
    "TwitchTV",
    "Youtube",
    "SOOP",
    "PandaTV",
    "WinkTV",
    "FlexTV",
    "PopkonTV",
    "ShowRoom",
    "CHZZK",
    "Shopee直播",
    "Faceit",
    "Picarto",
    "LiveMe",
]
QUALITY_LABELS = {
    "OD": "原画",
    "BD": "蓝光",
    "UHD": "超清",
    "HD": "高清",
    "SD": "标清",
    "LD": "流畅",
}

_RECOVERABLE_STARTUP_ERROR_MARKERS = (
    "failed to resolve hostname",
    "name does not resolve",
    "temporary failure in name resolution",
    "nodename nor servname",
    "no address associated",
    "connection refused",
    "connection timed out",
    "connection reset",
    "network is unreachable",
    "host is unreachable",
    "server returned 4",
    "server returned 5",
    "http error",
    "tls",
    "ssl",
    "handshake",
    "input/output error",
    "i/o error",
    "operation timed out",
    "invalid data found",
    "error opening input",
)


def _is_recoverable_startup_failure(returncode: int, stderr_text: str) -> bool:
    if returncode == 0:
        return False
    lowered = (stderr_text or "").lower()
    if not lowered or "immediate exit requested" in lowered:
        return False
    return any(marker in lowered for marker in _RECOVERABLE_STARTUP_ERROR_MARKERS)


def _format_srt_ms(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000)))
    hours, rem = divmod(ms_total, 3600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}"


def _clamp_int(value: Any, default: int, min_val: int, max_val: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(min_val, min(max_val, parsed))


def _clamp_float(value: Any, default: float, min_val: float, max_val: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return max(min_val, min(max_val, parsed))


def _normalize_format(value: Any, default: str = "ts") -> str:
    fmt = str(value or default).strip().lower()
    return fmt if fmt in SUPPORTED_FORMATS else default


def _normalize_proxy(value: str) -> str:
    text = (value or "").strip()
    if not text:
        return ""
    if "://" not in text:
        return f"http://{text}"
    return text


def _default_ffmpeg_headers(room_url: str) -> str:
    parsed = urlparse(room_url or "")
    if parsed.scheme in {"http", "https"} and parsed.netloc:
        origin = f"{parsed.scheme}://{parsed.netloc}"
        return f"Referer: {origin}/\r\nOrigin: {origin}\r\n"
    return ""


def _resolve_to_tristate_live(resolve_result: Any) -> bool | None:
    raw_live = getattr(resolve_result, "is_live", None)
    if bool(getattr(resolve_result, "ok", False)) and raw_live is True:
        return True
    err_code = str(getattr(resolve_result, "error_code", "") or "").strip().lower()
    if err_code == "offline" or (bool(getattr(resolve_result, "ok", False)) and raw_live is False):
        return False
    return None


@dataclass
class RecorderSettings:
    save_dir: str = ""
    folder_by_platform: bool = True
    folder_by_author: bool = True
    folder_by_date: bool = False
    folder_by_title: bool = False
    filename_include_title: bool = False
    format: str = "ts"
    quality: str = "OD"
    auto_remux_mp4: bool = True
    remux_reencode_h264: bool = False
    delete_raw_after_remux: bool = True
    split_enabled: bool = False
    split_seconds: int = 1800
    generate_subtitles: bool = False
    poll_interval_sec: int = 60
    max_concurrent_tasks: int = 3
    min_free_gb: float = 2.0
    proxy_enabled: bool = False
    proxy_address: str = ""
    proxy_platforms: list[str] = field(default_factory=lambda: list(OVERSEAS_PLATFORMS))
    enable_https_recording: bool = True
    desktop_notifications: bool = True


@dataclass
class RecorderRoomTask:
    id: str
    room_url: str
    platform: str = ""
    anchor_name: str = ""
    custom_name: str = ""
    room_note: str = ""
    title: str = ""
    monitor_enabled: bool = True
    notify_enabled: bool = False
    quality: str = ""
    format: str = ""
    auto_remux_mp4: bool | None = None
    split_seconds: int | None = None
    cookie_override: str = ""
    proxy_override: str = ""
    state: str = "idle"
    is_live: bool = False
    codec: str = ""
    selected_type: str = ""
    error: str = ""
    error_code: str = ""
    active_asset_id: str = ""
    started_at: float | None = None
    duration_sec: float = 0.0
    bytes_written: int = 0
    bitrate_bps: int = 0
    last_checked_at: float | None = None
    last_check_completed_at: float | None = None
    generation: int = 0
    created_at: float = 0.0
    write_health: str = "idle"

    def to_public_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["cookie_override"] = "configured" if self.cookie_override else ""
        return data


@dataclass
class _InFlightProbe:
    done: threading.Event = field(default_factory=threading.Event)
    result: Any = None
    error: Exception | None = None


@dataclass
class _ActiveCapture:
    room_id: str
    generation: int
    asset_id: str
    process: subprocess.Popen[bytes] | None = None
    stop_event: threading.Event = field(default_factory=threading.Event)
    output_dir: Path | None = None
    glob_pattern: Path | None = None
    segment_prefix: str = ""
    segment_suffix: str = ""
    single_file: Path | None = None
    subtitle_enabled: bool = False
    srt_thread: threading.Thread | None = None
    started_mono: float = 0.0
    skip_remux: bool = False
    stop_requested: bool = False
    reserved_paths: list[Path] = field(default_factory=list)
    publish_dir: Path | None = None
    session_dir: Path | None = None
    fallback_commands: list[tuple[str, list[str]]] = field(default_factory=list)


@dataclass
class _RemuxJob:
    asset_id: str
    reencode_h264: bool = False
    delete_raw: bool = True
    room_id: str = ""
    source: str = "auto"


class RecorderManager:
    """Multi-room live capture scheduler, FFmpeg process manager, and event bus."""

    def __init__(
        self,
        data_dir: Path,
        assets: AssetStore,
        cookies: PlatformCookieStore,
        resolve_fn: Callable[[str, str, str, str], Any],
        ffmpeg_finder: Callable[[], str],
        detect_platform_fn: Callable[[str], str],
        disk_usage_fn: Callable[[Path], Any] = shutil.disk_usage,
        referer_headers_fn: Callable[[str], str] = _default_ffmpeg_headers,
        notifier: PushPlusNotifier | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self._assets = assets
        self._cookies = cookies
        self._notifier = notifier
        self._last_disk_alert_at = 0.0
        self._resolve_fn = resolve_fn
        self._ffmpeg_finder = ffmpeg_finder
        self._detect_platform_fn = detect_platform_fn
        self._disk_usage_fn = disk_usage_fn
        self._referer_headers_fn = referer_headers_fn

        self._data_dir = data_dir
        self._recorder_dir = data_dir / "recorder"
        self._settings_file = self._recorder_dir / "settings.json"
        self._tasks_file = self._recorder_dir / "tasks.json"

        self.settings = RecorderSettings(save_dir=str(data_dir / "recordings"))
        self.tasks: dict[str, RecorderRoomTask] = {}
        self.monitor_running = False
        self._shutting_down = False
        self._monitor_thread: threading.Thread | None = None
        self._monitor_wake = threading.Event()
        self._probing_rooms: set[str] = set()
        self._active_probes: dict[str, _InFlightProbe] = {}
        self._starting_rooms: set[str] = set()
        self._active_captures: dict[str, _ActiveCapture] = {}
        self._capture_threads: dict[str, threading.Thread] = {}
        self._post_threads: set[threading.Thread] = set()
        self._remux_queue: deque[_RemuxJob] = deque()
        self._queued_remux_ids: set[str] = set()
        self._remux_worker: threading.Thread | None = None
        self._monitor_heartbeat_at: float = 0.0
        self._monitor_error: str = ""
        self._room_fail_counts: dict[str, int] = {}
        self._room_next_check_at: dict[str, float] = {}
        self._room_last_probe_err: dict[str, str] = {}
        self._poll_executor: ThreadPoolExecutor | None = None
        self._instance_id = uuid.uuid4().hex[:12]

        self._log_seq = 0
        self._logs: list[dict[str, Any]] = []
        self._event_seq = 0
        self._events: list[dict[str, Any]] = []

        self._load_all_locked()
        self._assets.set_default_directory(
            self._effective_save_dir(),
            preserve_previous=self._assets._directories_loaded_from_disk,
        )
        if self._notifier is not None:
            self._notifier.set_log_callback(
                lambda level, msg, room_id="": self.log(level, msg, room_id, category="notify")
            )

    def rebind(self, data_dir: Path) -> None:
        with self._lock:
            self._data_dir = data_dir
            self._recorder_dir = data_dir / "recorder"
            self._settings_file = self._recorder_dir / "settings.json"
            self._tasks_file = self._recorder_dir / "tasks.json"
            self.settings = RecorderSettings(save_dir=str(data_dir / "recordings"))
            self.tasks = {}
            self.monitor_running = False
            self._shutting_down = False
            self._probing_rooms.clear()
            self._active_probes.clear()
            self._starting_rooms.clear()
            self._active_captures.clear()
            self._remux_queue.clear()
            self._queued_remux_ids.clear()
            self._remux_worker = None
            self._monitor_heartbeat_at = 0.0
            self._monitor_error = ""
            self._room_fail_counts.clear()
            self._room_next_check_at.clear()
            self._room_last_probe_err.clear()
            self._instance_id = uuid.uuid4().hex[:12]
            self._logs = []
            self._events = []
            self._load_all_locked()
            self._assets.set_default_directory(
                self._effective_save_dir(),
                preserve_previous=self._assets._directories_loaded_from_disk,
            )

    def _default_save_dir(self) -> Path:
        return self._data_dir / "recordings"

    def _effective_save_dir(self) -> Path:
        raw = (self.settings.save_dir or "").strip()
        return Path(raw).expanduser().resolve() if raw else self._default_save_dir().resolve()

    def _load_all_locked(self) -> None:
        if self._settings_file.is_file():
            try:
                raw = json.loads(self._settings_file.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    self.settings = self._parse_settings_dict(raw)
            except (OSError, ValueError):
                pass
        if not self.settings.save_dir:
            self.settings.save_dir = str(self._default_save_dir())

        if self._tasks_file.is_file():
            try:
                raw_tasks = json.loads(self._tasks_file.read_text(encoding="utf-8"))
                if isinstance(raw_tasks, list):
                    for item in raw_tasks:
                        if not isinstance(item, dict) or not item.get("id") or not item.get("room_url"):
                            continue
                        task = RecorderRoomTask(
                            id=str(item["id"]),
                            room_url=str(item["room_url"]).strip(),
                            platform=str(item.get("platform", "")),
                            anchor_name=str(item.get("anchor_name", "")),
                            custom_name=str(item.get("custom_name", "")),
                            room_note=str(item.get("room_note", ""))
                            .replace("\r\n", "\n")
                            .replace("\r", "\n")[:MAX_ROOM_NOTE_LENGTH],
                            title=str(item.get("title", "")),
                            monitor_enabled=bool(item.get("monitor_enabled", True)),
                            notify_enabled=bool(item.get("notify_enabled", False)),
                            quality=str(item.get("quality", "")),
                            format=str(item.get("format", "")),
                            auto_remux_mp4=item.get("auto_remux_mp4")
                            if isinstance(item.get("auto_remux_mp4"), bool)
                            else None,
                            split_seconds=int(item["split_seconds"])
                            if isinstance(item.get("split_seconds"), int)
                            else None,
                            cookie_override=str(item.get("cookie_override", "")),
                            proxy_override=str(item.get("proxy_override", "")),
                            state="idle",
                            created_at=float(item.get("created_at", 0.0) or 0.0),
                        )
                        self.tasks[task.id] = task
            except (OSError, ValueError):
                pass

    def _parse_settings_dict(self, data: dict[str, Any]) -> RecorderSettings:
        base = RecorderSettings(save_dir=str(self._default_save_dir()))
        if "save_dir" in data and str(data["save_dir"]).strip():
            base.save_dir = str(data["save_dir"]).strip()
        for bool_field in (
            "folder_by_platform",
            "folder_by_author",
            "folder_by_date",
            "folder_by_title",
            "filename_include_title",
            "auto_remux_mp4",
            "remux_reencode_h264",
            "delete_raw_after_remux",
            "split_enabled",
            "generate_subtitles",
            "proxy_enabled",
            "enable_https_recording",
            "desktop_notifications",
        ):
            if bool_field in data:
                setattr(base, bool_field, bool(data[bool_field]))
        if "format" in data:
            base.format = _normalize_format(data["format"], "ts")
        if "quality" in data:
            base.quality = str(data["quality"] or "OD").strip().upper() or "OD"
        if "split_seconds" in data:
            base.split_seconds = _clamp_int(data["split_seconds"], 1800, 60, 86400)
        if "poll_interval_sec" in data:
            base.poll_interval_sec = _clamp_int(data["poll_interval_sec"], 60, 1, 3600)
        if "max_concurrent_tasks" in data:
            base.max_concurrent_tasks = _clamp_int(
                data["max_concurrent_tasks"], 3, 1, MAX_CONCURRENT_TASKS
            )
        if "min_free_gb" in data:
            base.min_free_gb = _clamp_float(data["min_free_gb"], 2.0, 0.1, 500.0)
        if "proxy_address" in data:
            base.proxy_address = str(data["proxy_address"] or "").strip()
        if "proxy_platforms" in data and isinstance(data["proxy_platforms"], list):
            base.proxy_platforms = [str(p).strip() for p in data["proxy_platforms"] if str(p).strip()]
        return base

    def _save_settings_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp = self._settings_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(asdict(self.settings), ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self._settings_file)

    def _save_tasks_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp = self._tasks_file.with_suffix(".json.tmp")
        ordered = sorted(self.tasks.values(), key=lambda item: item.created_at)
        payload = [
            {
                "id": item.id,
                "room_url": item.room_url,
                "platform": item.platform,
                "anchor_name": item.anchor_name,
                "custom_name": item.custom_name,
                "room_note": item.room_note,
                "title": item.title,
                "monitor_enabled": item.monitor_enabled,
                "notify_enabled": item.notify_enabled,
                "quality": item.quality,
                "format": item.format,
                "auto_remux_mp4": item.auto_remux_mp4,
                "split_seconds": item.split_seconds,
                "cookie_override": item.cookie_override,
                "proxy_override": item.proxy_override,
                "created_at": item.created_at,
            }
            for item in ordered
        ]
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self._tasks_file)

    def _try_save_tasks_locked(self) -> str | None:
        try:
            self._save_tasks_locked()
            return None
        except OSError as exc:
            return str(exc) or exc.__class__.__name__

    def _new_capture_session_id(self) -> str:
        return uuid.uuid4().hex[:6]

    def log(self, level: str, message: str, room_id: str = "", category: str = "recorder") -> None:
        with self._lock:
            self._log_seq += 1
            self._logs.append({
                "seq": self._log_seq,
                "time": time.time(),
                "level": level,
                "room_id": room_id,
                "category": category,
                "message": message,
            })
            self._logs = self._logs[-160:]

    def emit_event(self, kind: str, title: str, message: str, room_id: str = "", asset_id: str = "") -> None:
        with self._lock:
            self._event_seq += 1
            self._events.append({
                "seq": self._event_seq,
                "time": time.time(),
                "kind": kind,
                "title": title,
                "message": message,
                "room_id": room_id,
                "asset_id": asset_id,
            })
            self._events = self._events[-60:]

    def disk_status(self, target_dir: Path | None = None) -> dict[str, Any]:
        with self._lock:
            save_dir = target_dir if target_dir is not None else self._effective_save_dir()
            threshold_bytes = int(self.settings.min_free_gb * 1024 * 1024 * 1024)
        probe = save_dir
        while not probe.exists() and probe.parent != probe:
            probe = probe.parent
        if not probe.exists():
            return {
                "save_dir": str(save_dir),
                "free_bytes": 0,
                "total_bytes": 0,
                "threshold_bytes": threshold_bytes,
                "disk_low": True,
                "disk_state": "unavailable",
                "disk_error": f"目标路径不可访问：{save_dir}",
            }
        try:
            usage = self._disk_usage_fn(probe)
            free_bytes = int(usage.free)
            total_bytes = int(usage.total)
            disk_low = free_bytes < threshold_bytes
            disk_state = "low" if disk_low else "ok"
            disk_error = ""
        except OSError as exc:
            free_bytes = 0
            total_bytes = 0
            disk_low = True
            disk_state = "unavailable"
            disk_error = str(exc) or "无法读取磁盘剩余空间"
        return {
            "save_dir": str(save_dir),
            "free_bytes": free_bytes,
            "total_bytes": total_bytes,
            "threshold_bytes": threshold_bytes,
            "disk_low": disk_low,
            "disk_state": disk_state,
            "disk_error": disk_error,
        }

    def active_recording_count(self) -> int:
        with self._lock:
            return len(self._active_captures) + len(self._starting_rooms)

    def active_post_process_count(self) -> int:
        with self._lock:
            return max(self._assets.active_processing_count(), len(self._queued_remux_ids))

    def watched_room_count(self) -> int:
        with self._lock:
            return sum(1 for task in self.tasks.values() if task.monitor_enabled or task.notify_enabled)

    def _has_active_watch_tasks_locked(self) -> bool:
        return any(task.monitor_enabled or task.notify_enabled for task in self.tasks.values())

    def _sync_auto_monitor(self) -> None:
        with self._lock:
            if self._shutting_down:
                return
            has_watch = self._has_active_watch_tasks_locked()
            running = self.monitor_running
        if has_watch and not running:
            self.set_monitor(True)
        elif has_watch and running:
            self._monitor_wake.set()
        elif not has_watch and running:
            self.set_monitor(False)

    def try_begin_idle_shutdown(self) -> tuple[bool, int, int]:
        """Atomically enter shutting-down state only when no capture or post-process is active."""
        with self._lock:
            active_rec = len(self._active_captures) + len(self._starting_rooms)
            active_post = self.active_post_process_count()
            if active_rec > 0 or active_post > 0:
                return False, active_rec, active_post
            self._shutting_down = True
            self.monitor_running = False
            self._monitor_wake.set()
            return True, 0, 0

    def reconcile_on_startup(self) -> int:
        with self._lock:
            save_dir = self._effective_save_dir()
            for task in self.tasks.values():
                task.state = "idle"
                task.write_health = "idle"
                task.active_asset_id = ""
                task.started_at = None
                task.duration_sec = 0.0
                task.bytes_written = 0
                task.bitrate_bps = 0
            should_resume = self._has_active_watch_tasks_locked() and not self._shutting_down
        self._assets.set_default_directory(
            save_dir,
            preserve_previous=self._assets._directories_loaded_from_disk,
        )
        recovered = self._assets.reconcile_on_startup(self._assets.all_directory_paths())
        pending_remux_jobs = self._assets.pop_pending_remux_jobs()
        if pending_remux_jobs:
            self._enqueue_remux_jobs(pending_remux_jobs, source="resume")
        if should_resume:
            self.set_monitor(True)
        return recovered

    def snapshot(self) -> dict[str, Any]:
        disk = self.disk_status()
        counts = self._assets.summary_counts()
        notify_summary = self._notifier.get_summary() if self._notifier is not None else None
        with self._lock:
            tasks_list = []
            for task in sorted(self.tasks.values(), key=lambda item: item.created_at):
                item = task.to_public_dict()
                item["last_notified_at"] = (
                    self._notifier.get_room_notified_at(task.id) if self._notifier is not None else None
                )
                tasks_list.append(item)
            active_rec = len(self._active_captures)
            active_post = self.active_post_process_count()
            return {
                "service_id": "oba-video-recorder",
                "protocol_version": 1,
                "instance_id": self._instance_id,
                "monitor_running": self.monitor_running,
                "monitor_heartbeat_at": self._monitor_heartbeat_at,
                "monitor_error": self._monitor_error,
                "active_recordings": active_rec,
                "active_post_processes": active_post,
                "queued_remux_ids": sorted(self._queued_remux_ids),
                "asset_count": self._assets.count(),
                "assets_revision": self._assets.assets_revision(),
                "directory_count": counts["directory_count"],
                "missing_asset_count": counts["missing_asset_count"],
                "disk": disk,
                "settings": asdict(self.settings),
                "shared_cookies": self._cookies.masked_map(),
                "notify": notify_summary,
                "tasks": tasks_list,
                "logs": list(self._logs[-80:]),
                "events": list(self._events[-30:]),
            }

    def update_settings(self, data: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            merged = {**asdict(self.settings), **data}
            next_settings = self._parse_settings_dict(merged)
            self.settings = next_settings
            self._save_settings_locked()
            effective_dir = self._effective_save_dir()
        switch_info = self._assets.set_default_directory(effective_dir)
        self.log("info", "录制设置已保存。")
        self._monitor_wake.set()
        snapshot = self.snapshot()
        snapshot["preserved_directory"] = switch_info.get("preserved_directory")
        snapshot["recording_directory"] = switch_info.get("recording_directory")
        return snapshot

    def set_recording_directory(self, directory_id: str) -> dict[str, Any]:
        cleaned = (directory_id or "").strip()
        if not cleaned:
            raise ValueError("缺少目录 ID。")
        path = self._assets.directory_path_by_id(cleaned)
        snapshot = self.update_settings({"save_dir": path})
        snapshot["directories"] = self._assets.list_directories()
        snapshot["unmanaged_assets"] = self._assets.unmanaged_assets_summary()
        return snapshot

    def add_tasks(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        added = 0
        skipped = 0
        now = time.time()
        with self._lock:
            existing_urls = {task.room_url for task in self.tasks.values()}
            for raw in items:
                url = str(raw.get("room_url", "")).strip()
                if not url:
                    continue
                if url in existing_urls:
                    skipped += 1
                    continue
                platform = str(raw.get("platform") or self._detect_platform_fn(url) or "").strip()
                if not platform:
                    skipped += 1
                    continue
                task = RecorderRoomTask(
                    id=uuid.uuid4().hex[:10],
                    room_url=url,
                    platform=platform,
                    custom_name=str(raw.get("custom_name", "")).strip(),
                    monitor_enabled=bool(raw.get("monitor_enabled", True)),
                    notify_enabled=bool(raw.get("notify_enabled", False)),
                    quality=str(raw.get("quality", "")).strip().upper(),
                    format=_normalize_format(raw["format"], "") if raw.get("format") else "",
                    cookie_override=str(raw.get("cookie_override", "")).strip(),
                    proxy_override=str(raw.get("proxy_override", "")).strip(),
                    state="monitoring" if (self.monitor_running and bool(raw.get("monitor_enabled", True))) else "idle",
                    created_at=now + added * 0.001,
                )
                self.tasks[task.id] = task
                existing_urls.add(url)
                added += 1
            if added:
                self._save_tasks_locked()
        if added:
            self.log("info", f"已添加 {added} 个录制房间。")
            self._sync_auto_monitor()
        return {"added": added, "skipped": skipped, "snapshot": self.snapshot()}

    def update_task(self, task_id: str, data: dict[str, Any]) -> dict[str, Any]:
        newly_enabled_live_task: tuple[str, str, str, str, str] | None = None
        wake_monitor = False
        stop_active_capture = False
        pausing_monitor = False
        room_note: str | None = None
        if "room_note" in data:
            raw_room_note = data["room_note"]
            if not isinstance(raw_room_note, str):
                raise ValueError("房间备注必须是文本。")
            room_note = raw_room_note.replace("\r\n", "\n").replace("\r", "\n")
            if len(room_note) > MAX_ROOM_NOTE_LENGTH:
                raise ValueError(f"房间备注不能超过 {MAX_ROOM_NOTE_LENGTH} 个字符。")
        # Editing notes must not reset backoff or wake the recording monitor.
        if room_note is not None and data.keys() <= {"id", "room_note"}:
            with self._lock:
                task = self.tasks.get(task_id)
                if task is None:
                    raise KeyError(f"找不到房间任务：{task_id}")
                previous_note = task.room_note
                if room_note != previous_note:
                    task.room_note = room_note
                    save_err = self._try_save_tasks_locked()
                    if save_err:
                        task.room_note = previous_note
                else:
                    save_err = None
                stopped = task_id not in self._active_captures and task_id not in self._starting_rooms
            snap = self.snapshot()
            snap["stopped"] = stopped
            snap["settings_saved"] = save_err is None
            snap["config_save_error"] = save_err or ""
            snap["warning"] = ""
            snap["stop_requested"] = False
            return snap
        with self._lock:
            task = self.tasks.get(task_id)
            if task is None:
                raise KeyError(f"找不到房间任务：{task_id}")
            if "room_url" in data and str(data["room_url"]).strip():
                next_url = str(data["room_url"]).strip()
                task.room_url = next_url
                detected = self._detect_platform_fn(next_url)
                if detected:
                    task.platform = detected
            if "custom_name" in data:
                task.custom_name = str(data["custom_name"] or "").strip()
            if room_note is not None:
                task.room_note = room_note
            if "monitor_enabled" in data:
                was_mon = task.monitor_enabled
                task.monitor_enabled = bool(data["monitor_enabled"])
                if not task.monitor_enabled:
                    pausing_monitor = True
                    if task_id in self._active_captures or task_id in self._starting_rooms:
                        stop_active_capture = True
                    elif was_mon or task_id in self._probing_rooms:
                        task.generation += 1
                    if task.state in {"monitoring", "starting"} and task_id not in self._active_captures:
                        task.state = "idle"
                        task.write_health = "idle"
                elif task.monitor_enabled and self.monitor_running and task.state == "idle":
                    task.state = "monitoring"
            self._clear_task_backoff_locked(task_id)
            if "notify_enabled" in data:
                next_notify = bool(data["notify_enabled"])
                was_notify = task.notify_enabled
                task.notify_enabled = next_notify
                if next_notify and not was_notify:
                    if task.is_live or task.state == "recording":
                        newly_enabled_live_task = (
                            task.id,
                            task.custom_name or task.anchor_name or task.platform,
                            task.platform,
                            task.room_url,
                            task.title,
                        )
                    elif self.monitor_running:
                        wake_monitor = True
            if "quality" in data:
                task.quality = str(data["quality"] or "").strip().upper()
            if "format" in data:
                raw_fmt = str(data["format"] or "").strip()
                task.format = _normalize_format(raw_fmt, "") if raw_fmt else ""
            if "auto_remux_mp4" in data:
                val = data["auto_remux_mp4"]
                task.auto_remux_mp4 = bool(val) if isinstance(val, bool) else None
            if "split_seconds" in data:
                val = data["split_seconds"]
                task.split_seconds = _clamp_int(val, 1800, 60, 86400) if isinstance(val, int) and val > 0 else None
            if data.get("clear_cookie"):
                task.cookie_override = ""
            elif "cookie_override" in data and str(data["cookie_override"] or "").strip():
                task.cookie_override = str(data["cookie_override"]).strip()
            if "proxy_override" in data:
                task.proxy_override = str(data["proxy_override"] or "").strip()
            display_name = task.custom_name or task.anchor_name or task.room_url

        if stop_active_capture:
            self.stop_task(task_id, wait=True, timeout=4.0)

        with self._lock:
            save_err = self._try_save_tasks_locked()
            stopped = (task_id not in self._active_captures) and (task_id not in self._starting_rooms)

        if newly_enabled_live_task and self._notifier is not None:
            rid, ranchor, rplat, rurl, rtitle = newly_enabled_live_task
            self._notifier.observe_room_status(
                room_id=rid,
                is_live=True,
                anchor=ranchor,
                platform=rplat,
                url=rurl,
                title=rtitle,
                notify_enabled=True,
            )
        if wake_monitor:
            self._monitor_wake.set()
        self._sync_auto_monitor()
        stop_requested = stop_active_capture or pausing_monitor
        settings_saved = save_err is None
        warning = ""
        if save_err:
            self.log(
                "error",
                f"更新房间 {display_name} 已在运行时生效，但保存任务配置失败（重启后可能恢复原设置）：{save_err}",
                task_id,
            )
            if stop_requested and stopped:
                scope_label = "录制" if stop_active_capture else "巡检"
                warning = f"当前{scope_label}已停止，但保存任务配置失败（重启后可能恢复原设置）：{save_err}"
        else:
            self.log("info", f"已更新房间 {display_name} 的配置。", task_id)

        snap = self.snapshot()
        snap["stopped"] = stopped
        snap["settings_saved"] = settings_saved
        snap["config_save_error"] = save_err or ""
        snap["warning"] = warning
        snap["stop_requested"] = stop_requested
        return snap

    def delete_task(self, task_id: str) -> dict[str, Any]:
        with self._lock:
            task = self.tasks.get(task_id)
            if task is None:
                raise KeyError(f"找不到房间任务：{task_id}")
            is_busy = task_id in self._active_captures or task_id in self._starting_rooms
        if is_busy:
            self.stop_task(task_id, wait=True, timeout=4.0)
        with self._lock:
            removed = self.tasks.pop(task_id, None)
            self._clear_task_backoff_locked(task_id)
            if removed:
                self._save_tasks_locked()
        if removed and self._notifier is not None:
            self._notifier.remove_room(task_id)
        if removed:
            self._sync_auto_monitor()
            self.log("info", f"已删除房间 {removed.custom_name or removed.anchor_name or removed.room_url}。", task_id)
        return self.snapshot()

    def set_monitor(self, running: bool) -> dict[str, Any]:
        target = bool(running)
        with self._lock:
            if self._shutting_down:
                return self.snapshot()
            thread_alive = self._monitor_thread is not None and self._monitor_thread.is_alive()
            if target == self.monitor_running and (not target or thread_alive):
                return self.snapshot()
            self.monitor_running = target
            if target:
                self._monitor_error = ""
                for task in self.tasks.values():
                    self._clear_task_backoff_locked(task.id)
                    if task.monitor_enabled and task.state in {"idle", "error"}:
                        task.state = "monitoring"
                        task.error = ""
                        task.error_code = ""
                started_new_thread = False
                if not thread_alive:
                    self._monitor_thread = threading.Thread(
                        target=self._monitor_loop,
                        name="recorder-monitor",
                        daemon=True,
                    )
                    self._monitor_thread.start()
                    started_new_thread = True
            else:
                started_new_thread = False
                for task in self.tasks.values():
                    if task.id in self._probing_rooms and task.id not in self._active_captures:
                        task.generation += 1
                    if task.id in self._starting_rooms and task.id not in self._active_captures:
                        task.generation += 1
                    if task.state == "monitoring" or (task.state == "starting" and task.id not in self._active_captures):
                        task.state = "idle"
                        task.write_health = "idle"
        self.log("info", "全局直播监控已开启。" if target else "全局直播监控已停止。")
        if not started_new_thread:
            self._monitor_wake.set()
        return self.snapshot()

    def _clear_task_backoff_locked(self, task_id: str) -> None:
        self._room_fail_counts.pop(task_id, None)
        self._room_next_check_at.pop(task_id, None)

    def _update_task_backoff_locked(self, task_id: str, *, transient_error: bool) -> None:
        base = max(1.0, float(self.settings.poll_interval_sec))
        now_mono = _monotonic_clock()
        if not transient_error:
            self._room_fail_counts[task_id] = 0
            self._room_next_check_at[task_id] = now_mono + base
            return
        fails = self._room_fail_counts.get(task_id, 0) + 1
        self._room_fail_counts[task_id] = fails
        max_delay = max(base * 4.0, 300.0)
        delay = min(base * (2 ** min(fails - 1, 4)), max_delay)
        self._room_next_check_at[task_id] = now_mono + delay

    def _ensure_poll_executor(self) -> ThreadPoolExecutor:
        with self._lock:
            if self._poll_executor is None:
                self._poll_executor = ThreadPoolExecutor(
                    max_workers=6,
                    thread_name_prefix="recorder-poll",
                )
            return self._poll_executor

    def control_task(self, task_id: str, action: str) -> dict[str, Any]:
        normalized = (action or "").strip().lower()
        if normalized == "start":
            with self._lock:
                if task_id not in self.tasks:
                    raise KeyError(f"找不到房间任务：{task_id}")
                self._clear_task_backoff_locked(task_id)
            outcome = self.start_task_capture_detailed(task_id, wait_resolve=True)
            snap = self.snapshot()
            snap.update(outcome)
            return snap
        if normalized == "stop":
            with self._lock:
                task = self.tasks.get(task_id)
                if task is None:
                    raise KeyError(f"找不到房间任务：{task_id}")
                self._clear_task_backoff_locked(task_id)
                if task.monitor_enabled:
                    task.monitor_enabled = False
                if task_id not in self._active_captures:
                    task.generation += 1
                    if task.state == "starting":
                        task.state = "idle"
                        task.write_health = "idle"
            self.stop_task(task_id, wait=True, timeout=4.0)
            with self._lock:
                save_err = self._try_save_tasks_locked()
                stopped = (task_id not in self._active_captures) and (task_id not in self._starting_rooms)
            self._sync_auto_monitor()
            warning = ""
            if save_err:
                self.log(
                    "error",
                    f"已停止当前录制，但保存任务配置失败（重启后可能恢复自动录制）：{save_err}",
                    task_id,
                )
                if stopped:
                    warning = f"当前录制已停止，但保存任务配置失败（重启后可能恢复自动录制）：{save_err}"
            snap = self.snapshot()
            snap["stopped"] = stopped
            snap["settings_saved"] = save_err is None
            snap["config_save_error"] = save_err or ""
            snap["warning"] = warning
            snap["action_status"] = "stopped" if stopped else "stop_timeout"
            snap["action_message"] = "已停止当前录制。" if stopped else "已发送停止信号，进程尚未完全退出。"
            return snap
        raise ValueError("房间控制动作仅支持 start 或 stop。")

    def _effective_cookie(self, task: RecorderRoomTask, platform: str) -> str:
        if task.cookie_override:
            return task.cookie_override
        return self._cookies.get_cookie(platform or task.platform)

    def _effective_proxy(self, task: RecorderRoomTask, platform: str) -> str:
        if task.proxy_override:
            return _normalize_proxy(task.proxy_override)
        with self._lock:
            if not self.settings.proxy_enabled or not self.settings.proxy_address:
                return ""
            if platform in self.settings.proxy_platforms or task.platform in self.settings.proxy_platforms:
                return _normalize_proxy(self.settings.proxy_address)
        return ""

    def _emit_disk_low_alert(self, room_id: str, room_name: str, message: str) -> None:
        if self._notifier is None:
            return
        now = time.time()
        with self._lock:
            if (now - self._last_disk_alert_at) < 1800.0:
                return
            self._last_disk_alert_at = now
        self._notifier.emit_alert(
            event_type="disk_low",
            title="【录制告警】磁盘可用空间不足",
            message=message,
            room_id=room_id,
            room_name=room_name,
        )

    def _probe_room_notify_only(self, task_id: str) -> None:
        """Resolve a room solely to update PushPlus live-start notification state."""
        if self._notifier is None:
            return
        probe = _InFlightProbe()
        with self._lock:
            if self._shutting_down or not self.monitor_running:
                return
            task = self.tasks.get(task_id)
            if task is None or not task.notify_enabled:
                return
            if (
                task_id in self._active_captures
                or task_id in self._starting_rooms
                or task_id in self._probing_rooms
            ):
                return
            self._probing_rooms.add(task_id)
            self._active_probes[task_id] = probe
            task.last_checked_at = time.time()
            room_url = task.room_url
            platform_hint = task.platform
            quality = task.quality or self.settings.quality
            cookie = self._effective_cookie(task, platform_hint)
            proxy_addr = self._effective_proxy(task, platform_hint)
            fallback_anchor = task.custom_name or task.anchor_name or platform_hint or room_url

        try:
            try:
                resolve_result = self._resolve_fn(room_url, quality, cookie, proxy_addr)
                probe.result = resolve_result
            except Exception as exc:
                probe.error = exc
                err_str = str(exc)
                should_log = False
                with self._lock:
                    self._update_task_backoff_locked(task_id, transient_error=True)
                    if self._room_last_probe_err.get(task_id) != err_str:
                        self._room_last_probe_err[task_id] = err_str
                        should_log = True
                if should_log:
                    self.log("warn", f"[仅通知巡检] {fallback_anchor} 检测异常：{err_str}", task_id, category="notify")
                self._notifier.observe_room_status(
                    room_id=task_id,
                    is_live=None,
                    anchor=fallback_anchor,
                    platform=platform_hint,
                    url=room_url,
                    title="",
                    notify_enabled=True,
                    resolve_error=err_str,
                )
                return

            tri_live = _resolve_to_tristate_live(resolve_result)
            probe_warn_msg = ""
            save_err: str | None = None
            with self._lock:
                current = self.tasks.get(task_id)
                if current is None or self._shutting_down:
                    return
                platform = getattr(resolve_result, "platform", "") or current.platform or "自定义直播源"
                raw_anchor = str(getattr(resolve_result, "anchor_name", "") or "").strip()
                if raw_anchor in {platform, current.room_url}:
                    raw_anchor = ""
                anchor = raw_anchor or current.anchor_name or platform
                title = getattr(resolve_result, "title", "") or current.title or ""
                current.platform = platform
                current.anchor_name = anchor
                current.title = title
                if tri_live is not None:
                    current.is_live = tri_live
                    self._room_last_probe_err.pop(task_id, None)
                else:
                    err_str = str(getattr(resolve_result, "error", "") or "状态解析失败")
                    if self._room_last_probe_err.get(task_id) != err_str:
                        self._room_last_probe_err[task_id] = err_str
                        probe_warn_msg = err_str
                current.codec = getattr(resolve_result, "codec", "") or current.codec
                current.selected_type = getattr(resolve_result, "selected_type", "") or current.selected_type
                notify_enabled = current.notify_enabled
                display_anchor = current.custom_name or anchor
                self._update_task_backoff_locked(task_id, transient_error=(tri_live is None))
                save_err = self._try_save_tasks_locked()

            if save_err:
                self.log("warn", f"巡检保存房间元数据失败（已保留内存状态）：{save_err}", task_id)
            if probe_warn_msg:
                self.log("warn", f"[仅通知巡检] {display_anchor} 检测异常：{probe_warn_msg}", task_id, category="notify")

            self._notifier.observe_room_status(
                room_id=task_id,
                is_live=tri_live,
                anchor=display_anchor,
                platform=platform,
                url=room_url,
                title=title,
                notify_enabled=notify_enabled,
                resolve_error=str(getattr(resolve_result, "error", "") or "") if tri_live is None else "",
            )
        finally:
            with self._lock:
                current = self.tasks.get(task_id)
                if current is not None:
                    current.last_check_completed_at = time.time()
                self._probing_rooms.discard(task_id)
                if self._active_probes.get(task_id) is probe:
                    self._active_probes.pop(task_id, None)
            probe.done.set()

    def start_task_capture_detailed(self, task_id: str, *, wait_resolve: bool = True) -> dict[str, Any]:
        """Start capture for a room and return explicit disposition status and message."""
        probe_to_wait: _InFlightProbe | None = None
        with self._lock:
            if self._shutting_down:
                return {"started": False, "action_status": "failed", "action_message": "后台录制服务正在退出。"}
            if task_id not in self.tasks:
                if wait_resolve:
                    raise KeyError(f"找不到房间任务：{task_id}")
                return {"started": False, "action_status": "failed", "action_message": f"找不到房间任务：{task_id}"}
            if task_id in self._active_captures:
                return {"started": False, "action_status": "already_recording", "action_message": "该房间当前已在录制中。"}
            if task_id in self._starting_rooms:
                return {"started": False, "action_status": "starting", "action_message": "该房间正在启动录制，请稍候。"}
            if wait_resolve and task_id in self._probing_rooms:
                probe_to_wait = self._active_probes.get(task_id)
                if probe_to_wait is None:
                    return {"started": False, "action_status": "probing", "action_message": "该房间正在巡检解析中，请稍后再试。"}

        if probe_to_wait is not None:
            if not probe_to_wait.done.wait(timeout=15.0):
                return {"started": False, "action_status": "probing", "action_message": "该房间正在巡检解析中，请稍后再试。"}
            with self._lock:
                if task_id in self._active_captures:
                    return {"started": True, "action_status": "started", "action_message": "已开始录制。"}
                if task_id in self._starting_rooms:
                    return {"started": False, "action_status": "starting", "action_message": "该房间正在启动录制，请稍候。"}
            if probe_to_wait.error is not None:
                return {"started": False, "action_status": "failed", "action_message": f"解析直播间状态失败：{probe_to_wait.error}"}
            if probe_to_wait.result is not None:
                tri = _resolve_to_tristate_live(probe_to_wait.result)
                if tri is True:
                    started, _, status, msg = self._start_task_capture_with_probe_info(
                        task_id, wait_resolve=True, prefetched_resolve=probe_to_wait.result
                    )
                    return {"started": started, "action_status": status, "action_message": msg}
                if tri is False:
                    err = str(getattr(probe_to_wait.result, "error", "") or "直播间未开播。")
                    return {"started": False, "action_status": "offline", "action_message": err}
                err = str(getattr(probe_to_wait.result, "error", "") or "直播间状态解析失败。")
                return {"started": False, "action_status": "failed", "action_message": err}

        started, _, status, msg = self._start_task_capture_with_probe_info(task_id, wait_resolve=wait_resolve)
        return {"started": started, "action_status": status, "action_message": msg}

    def start_task_capture(self, task_id: str, *, wait_resolve: bool = False) -> bool:
        """Start capture for a room while preventing concurrent resolve/spawn races."""
        started, _, _, _ = self._start_task_capture_with_probe_info(task_id, wait_resolve=wait_resolve)
        return started

    def _start_task_capture_with_probe_info(
        self,
        task_id: str,
        *,
        wait_resolve: bool = False,
        prefetched_resolve: Any = None,
    ) -> tuple[bool, bool, str, str]:
        """Resolve stream state without consuming capture slots, then admit live captures up to limit."""
        disk = self.disk_status() if wait_resolve else None
        probe: _InFlightProbe | None = _InFlightProbe() if prefetched_resolve is None else None
        with self._lock:
            if self._shutting_down:
                return False, False, "failed", "后台录制服务正在退出。"
            task = self.tasks.get(task_id)
            if task is None:
                if wait_resolve:
                    raise KeyError(f"找不到房间任务：{task_id}")
                return False, False, "failed", f"找不到房间任务：{task_id}"
            if task_id in self._active_captures:
                return False, False, "already_recording", "该房间当前已在录制中。"
            if task_id in self._starting_rooms:
                return False, False, "starting", "该房间正在启动录制，请稍候。"
            if task_id in self._probing_rooms:
                return False, False, "probing", "该房间正在巡检解析中，请稍后再试。"
            if wait_resolve:
                if len(self._active_captures) + len(self._starting_rooms) >= self.settings.max_concurrent_tasks:
                    msg = f"当前录制并发已达上限（{self.settings.max_concurrent_tasks} 路）。"
                    task.error = msg
                    task.error_code = "concurrency_limit"
                    return False, False, "concurrency_limit", msg
                assert disk is not None
                if disk["disk_low"] or disk["disk_state"] == "unavailable":
                    task.state = "error"
                    if disk["disk_state"] == "unavailable":
                        task.error = disk["disk_error"] or "录制存储目录不可访问，已暂停开始录制。"
                        task.error_code = "disk_unavailable"
                    else:
                        task.error = "磁盘可用空间低于阈值，已暂停开始录制。"
                        task.error_code = "disk_low"
                    room_name = task.custom_name or task.anchor_name or task.room_url
                    self.emit_event("disk_low", "磁盘空间或路径异常", task.error, room_id=task_id)
                    self.log("error", task.error, task_id)
                    self._emit_disk_low_alert(task_id, room_name, task.error)
                    return False, False, "disk_low", task.error

            if probe is not None:
                self._probing_rooms.add(task_id)
                self._active_probes[task_id] = probe
                task.last_checked_at = time.time()
            task.generation += 1
            generation = task.generation
            if wait_resolve:
                self._starting_rooms.add(task_id)
                task.state = "starting"
                task.write_health = "idle"
                task.error = ""
                task.error_code = ""
            room_url = task.room_url
            platform_hint = task.platform
            quality = task.quality or self.settings.quality
            cookie = self._effective_cookie(task, platform_hint)
            proxy_addr = self._effective_proxy(task, platform_hint)
            fallback_anchor = task.custom_name or task.anchor_name or platform_hint or room_url
            fallback_notify = task.notify_enabled

        transferred = False
        reserved_to_release: list[Path] = []
        created_session_dir: Path | None = None
        try:
            if prefetched_resolve is not None:
                resolve_result = prefetched_resolve
            else:
                try:
                    resolve_result = self._resolve_fn(room_url, quality, cookie, proxy_addr)
                    if probe is not None:
                        probe.result = resolve_result
                except Exception as exc:
                    if probe is not None:
                        probe.error = exc
                    with self._lock:
                        current = self.tasks.get(task_id)
                        if current and current.generation == generation:
                            current.state = "error" if wait_resolve else ("monitoring" if self.monitor_running and current.monitor_enabled else "idle")
                            current.error = str(exc)
                            current.error_code = "resolve_failed"
                            fallback_notify = current.notify_enabled
                        self._update_task_backoff_locked(task_id, transient_error=True)
                    if self._notifier is not None:
                        self._notifier.observe_room_status(
                            room_id=task_id,
                            is_live=None,
                            anchor=fallback_anchor,
                            platform=platform_hint,
                            url=room_url,
                            title="",
                            notify_enabled=fallback_notify,
                            resolve_error=str(exc),
                        )
                    self.log("error", f"解析直播间失败：{exc}", task_id)
                    return False, True, "failed", f"解析直播间失败：{exc}"

            tri_live = _resolve_to_tristate_live(resolve_result)
            save_err: str | None = None
            with self._lock:
                current = self.tasks.get(task_id)
                if current is None or current.generation != generation or self._shutting_down:
                    return False, True, "failed", "任务已被取消或正在停止。"
                if current.state == "stopping":
                    current.state = "monitoring" if self.monitor_running and current.monitor_enabled else "idle"
                    return False, True, "failed", "任务正在停止。"

                platform = getattr(resolve_result, "platform", "") or current.platform or "自定义直播源"
                raw_anchor = str(getattr(resolve_result, "anchor_name", "") or "").strip()
                if raw_anchor in {platform, current.room_url}:
                    raw_anchor = ""
                anchor = raw_anchor or current.anchor_name or platform
                title = getattr(resolve_result, "title", "") or current.title or ""
                current.platform = platform
                current.anchor_name = anchor
                current.title = title
                if tri_live is not None:
                    current.is_live = tri_live
                current.codec = getattr(resolve_result, "codec", "") or current.codec
                current.selected_type = getattr(resolve_result, "selected_type", "") or current.selected_type
                display_anchor = current.custom_name or anchor
                notify_enabled = current.notify_enabled
                self._update_task_backoff_locked(task_id, transient_error=(tri_live is None))
                save_err = self._try_save_tasks_locked()

            if save_err:
                self.log("warn", f"保存房间元数据失败（继续处理当前结果）：{save_err}", task_id)

            if self._notifier is not None and prefetched_resolve is None:
                self._notifier.observe_room_status(
                    room_id=task_id,
                    is_live=tri_live,
                    anchor=display_anchor,
                    platform=platform,
                    url=room_url,
                    title=title,
                    notify_enabled=notify_enabled,
                    resolve_error=str(getattr(resolve_result, "error", "") or "") if tri_live is None else "",
                )

            with self._lock:
                current = self.tasks.get(task_id)
                if current is None or current.generation != generation or self._shutting_down:
                    return False, True, "failed", "任务已被取消或正在停止。"
                if current.state == "stopping":
                    current.state = "idle"
                    return False, True, "failed", "任务正在停止。"
                if not wait_resolve and (not self.monitor_running or not current.monitor_enabled):
                    current.state = "idle"
                    return False, True, "failed", "巡检已暂停。"

                if tri_live is not True:
                    err = getattr(resolve_result, "error", "") or "直播间未开播。"
                    err_code = getattr(resolve_result, "error_code", "") or ("offline" if tri_live is False else "resolve_failed")
                    if tri_live is False or err_code == "offline":
                        current.error = ""
                        current.error_code = ""
                    else:
                        current.error = err
                        current.error_code = err_code
                    current.state = (
                        "monitoring"
                        if (self.monitor_running and current.monitor_enabled)
                        else ("error" if (wait_resolve and tri_live is None) else "idle")
                    )
                    if wait_resolve and err:
                        self.log("info" if err_code == "offline" else "error", f"{anchor}: {err}", task_id)
                    status_key = "offline" if (tri_live is False or err_code == "offline") else "failed"
                    return False, True, status_key, err

                if (
                    task_id in self._active_captures
                    or (not wait_resolve and task_id in self._starting_rooms)
                    or len(self._active_captures)
                    + len([r for r in self._starting_rooms if r != task_id])
                    >= self.settings.max_concurrent_tasks
                ):
                    msg = f"当前录制并发已达上限（{self.settings.max_concurrent_tasks} 路）。"
                    current.error = msg
                    current.error_code = "concurrency_limit"
                    current.state = "monitoring" if (self.monitor_running and current.monitor_enabled) else "idle"
                    return False, True, "concurrency_limit", msg

                target_dir, _, _ = self._resolve_capture_target_dir(current)
                target_disk = self.disk_status(target_dir)
                if target_disk["disk_low"] or target_disk["disk_state"] == "unavailable":
                    current.state = "error" if wait_resolve else ("monitoring" if self.monitor_running and current.monitor_enabled else "idle")
                    current.error = (
                        target_disk["disk_error"] or "目标存储路径不可访问，取消启动录制。"
                        if target_disk["disk_state"] == "unavailable"
                        else "磁盘空间低于阈值，取消启动 FFmpeg 录制。"
                    )
                    current.error_code = "disk_unavailable" if target_disk["disk_state"] == "unavailable" else "disk_low"
                    self.emit_event("disk_low", "磁盘空间或路径异常", current.error, room_id=task_id)
                    self.log("error", current.error, task_id)
                    self._emit_disk_low_alert(task_id, display_anchor, current.error)
                    return False, True, "disk_low", current.error

                try:
                    command, capture_ctx, primary_path, srt_path, final_fmt = self._build_capture_plan(
                        current, resolve_result, proxy_addr
                    )
                except OSError as exc:
                    current.state = "error"
                    current.error = f"无法创建独占录制会话目录：{exc}"
                    current.error_code = "path_collision"
                    self.log("error", current.error, task_id)
                    return False, True, "failed", current.error
                created_session_dir = capture_ctx.session_dir
                reserved_to_release = list(capture_ctx.reserved_paths)

                self._probing_rooms.discard(task_id)
                self._starting_rooms.add(task_id)
                current.state = "starting"
                current.error = ""
                current.error_code = ""

                try:
                    primary_path.parent.mkdir(parents=True, exist_ok=True)
                    process = subprocess.Popen(
                        command,
                        stdin=subprocess.PIPE,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,
                        **_hidden_subprocess_kwargs(),
                    )
                except Exception as exc:
                    current.state = "error"
                    current.error = f"启动 FFmpeg 失败：{exc}"
                    current.error_code = "ffmpeg_spawn_failed"
                    self.log("error", current.error, task_id)
                    if self._notifier is not None:
                        self._notifier.emit_alert(
                            event_type="recording_error",
                            title=f"【录制告警】{display_anchor} 启动录制失败",
                            message=current.error,
                            room_id=task_id,
                            room_name=display_anchor,
                        )
                    return False, True, "failed", current.error

                asset: MediaAsset | None = None
                try:
                    remux_pref = (
                        current.auto_remux_mp4
                        if current.auto_remux_mp4 is not None
                        else self.settings.auto_remux_mp4
                    )
                    initial_pending_remux = (
                        {
                            "reencode_h264": bool(self.settings.remux_reencode_h264),
                            "delete_raw": bool(self.settings.delete_raw_after_remux),
                        }
                        if (remux_pref and final_fmt.lower() in REMUXABLE_CONTAINERS)
                        else None
                    )
                    asset = self._assets.begin_writing_asset(
                        room_id=task_id,
                        platform=platform,
                        anchor_name=current.custom_name or anchor,
                        title=title,
                        file_path=primary_path,
                        container=final_fmt,
                        subtitle_path=srt_path,
                        pending_remux=initial_pending_remux,
                    )
                    capture_ctx.asset_id = asset.id
                    capture_ctx.process = process
                    capture_ctx.started_mono = _monotonic_clock()
                    self._active_captures[task_id] = capture_ctx
                    self._starting_rooms.discard(task_id)
                    transferred = True

                    current.state = "recording"
                    current.write_health = "connecting"
                    current.active_asset_id = asset.id
                    current.started_at = time.time()
                    current.duration_sec = 0.0
                    current.bytes_written = 0
                    current.bitrate_bps = 0
                    current.error = ""
                    current.error_code = ""

                    if capture_ctx.subtitle_enabled:
                        capture_ctx.srt_thread = threading.Thread(
                            target=self._subtitle_writer_loop,
                            args=(capture_ctx,),
                            daemon=True,
                        )
                        capture_ctx.srt_thread.start()

                    worker = threading.Thread(
                        target=self._watch_capture_worker,
                        args=(task_id, capture_ctx),
                        name=f"recorder-worker-{task_id}",
                        daemon=True,
                    )
                    self._capture_threads[task_id] = worker
                    worker.start()
                except Exception as exc:
                    self._active_captures.pop(task_id, None)
                    self._capture_threads.pop(task_id, None)
                    capture_ctx.stop_event.set()
                    self._graceful_terminate_process(process, timeout=2.0)
                    for pipe in (process.stdin, process.stderr):
                        if pipe is not None:
                            try:
                                pipe.close()
                            except (OSError, ValueError):
                                pass
                    if asset is not None:
                        try:
                            self._assets.finish_writing_asset(asset.id, [])
                        except Exception:
                            pass
                    current.state = "error"
                    current.write_health = "idle"
                    current.active_asset_id = ""
                    current.error = f"初始化录制任务失败：{exc}"
                    current.error_code = "recorder_init_failed"
                    self.log("error", current.error, task_id)
                    return False, True, "failed", current.error

            display = current.custom_name or current.anchor_name or current.room_url
            self.log("info", f"开始录制 {display} ({final_fmt.upper()})。", task_id)
            self.emit_event("recording_started", "开始录制", f"{display} 已开播，开始录制。", room_id=task_id, asset_id=asset.id)
            return True, True, "started", "已开始录制。"
        finally:
            if not transferred and reserved_to_release:
                self._assets.release_reserved_paths(reserved_to_release)
            if not transferred and created_session_dir is not None:
                self._assets.cleanup_capture_session_dir(created_session_dir)
            with self._lock:
                if probe is not None:
                    cur = self.tasks.get(task_id)
                    if cur is not None:
                        cur.last_check_completed_at = time.time()
                    self._probing_rooms.discard(task_id)
                    if self._active_probes.get(task_id) is probe:
                        self._active_probes.pop(task_id, None)
                if not transferred:
                    self._starting_rooms.discard(task_id)
            if probe is not None:
                probe.done.set()

    def _resolve_capture_target_dir(self, task: RecorderRoomTask) -> tuple[Path, str, str]:
        platform = task.platform or "自定义直播源"
        anchor = _sanitize_filename(task.custom_name or task.anchor_name or platform, "room")
        live_title = _sanitize_filename(task.title, "") if task.title else ""
        now_dt = datetime.datetime.now(BEIJING_TZ)
        date_str = now_dt.strftime("%Y-%m-%d")

        target_dir = self._effective_save_dir()
        if self.settings.folder_by_platform:
            target_dir = target_dir / _sanitize_filename(platform, "platform")
        if self.settings.folder_by_author:
            target_dir = target_dir / anchor
        if self.settings.folder_by_date:
            target_dir = target_dir / date_str
        if self.settings.folder_by_title and live_title:
            target_dir = target_dir / f"{date_str}_{live_title}"
        return target_dir, anchor, live_title

    def _apply_stream_scheme(self, url: str, platform: str) -> str:
        if not url or platform == "自定义直播源":
            return url
        if self.settings.enable_https_recording and url.startswith("http://"):
            url = "https://" + url[7:]
        if platform in {"Shopee直播", "咪咕直播"} and url.startswith("https://"):
            url = "http://" + url[8:]
        return url

    def _build_fallback_stream_candidates(
        self,
        *,
        primary_url: str,
        raw_primary_url: str,
        flv_url: str,
        m3u8_url: str,
        platform: str,
    ) -> list[tuple[str, str]]:
        seen = {primary_url}
        candidates: list[tuple[str, str]] = []

        def _add(label: str, candidate: str) -> None:
            if candidate and candidate not in seen and len(candidates) < 2:
                seen.add(candidate)
                candidates.append((label, candidate))

        if platform != "自定义直播源":
            if m3u8_url and platform not in ONLY_FLV_PLATFORMS:
                _add("HLS 备用流", self._apply_stream_scheme(m3u8_url, platform))
            if flv_url:
                _add("FLV 备用流", self._apply_stream_scheme(flv_url, platform))
            if (
                raw_primary_url
                and raw_primary_url.startswith("http://")
                and primary_url.startswith("https://")
            ):
                _add("HTTP 回退流", raw_primary_url)
            if (
                m3u8_url
                and platform not in ONLY_FLV_PLATFORMS
                and m3u8_url.startswith("http://")
            ):
                _add("HTTP HLS 备用流", m3u8_url)
        return candidates

    def _clear_empty_capture_stubs(self, ctx: _ActiveCapture) -> None:
        if ctx.session_dir is None:
            return
        for candidate in self._collect_produced_files(ctx):
            try:
                if (
                    _is_within_dir(candidate, ctx.session_dir)
                    and candidate.is_file()
                    and candidate.stat().st_size == 0
                ):
                    candidate.unlink(missing_ok=True)
            except OSError:
                pass

    def _build_capture_plan(
        self,
        task: RecorderRoomTask,
        resolve_result: Any,
        proxy_addr: str,
    ) -> tuple[list[str], _ActiveCapture, Path, Path | None, str]:
        ffmpeg = self._ffmpeg_finder()
        platform = task.platform or "自定义直播源"
        now_dt = datetime.datetime.now(BEIJING_TZ)
        ts_str = now_dt.strftime("%Y-%m-%d_%H-%M-%S")
        target_dir, anchor, live_title = self._resolve_capture_target_dir(task)

        session_id = self._new_capture_session_id()
        title_prefix = f"{live_title}_" if (self.settings.filename_include_title and live_title) else ""
        base_stem = f"{anchor}_{title_prefix}{ts_str}_{task.id[:4]}_{session_id}"

        chosen_fmt = _normalize_format(task.format or self.settings.format, "ts")
        flv_url = getattr(resolve_result, "flv_url", "") or ""
        m3u8_url = getattr(resolve_result, "m3u8_url", "") or ""
        selected_url = getattr(resolve_result, "selected_url", "") or flv_url or m3u8_url
        codec = str(getattr(resolve_result, "codec", "") or "").lower()

        if platform in ONLY_AUDIO_PLATFORMS and chosen_fmt not in {"mp3", "m4a"}:
            chosen_fmt = "mp3"
        elif platform in ONLY_FLV_PLATFORMS:
            chosen_fmt = "flv"
        elif chosen_fmt == "flv" and codec == "h265":
            chosen_fmt = "ts"
            self.log("warn", f"{anchor} 上游为 H.265 编码，已自动切换 TS 格式防花屏。", task.id)

        stream_url = selected_url
        if chosen_fmt == "flv" and flv_url:
            stream_url = flv_url
        elif chosen_fmt == "ts" and m3u8_url and codec == "h265":
            stream_url = m3u8_url
        elif flv_url and chosen_fmt != "mp3":
            stream_url = flv_url

        raw_stream_url = stream_url
        stream_url = self._apply_stream_scheme(raw_stream_url, platform)

        is_overseas = platform in OVERSEAS_PLATFORMS
        rw_timeout = "50000000" if is_overseas else "15000000"
        analyzeduration = "40000000" if is_overseas else "20000000"
        probesize = "20000000" if is_overseas else "10000000"

        command: list[str] = [
            ffmpeg,
            "-n",
            "-hide_banner",
            "-loglevel",
            "error",
        ]
        if proxy_addr:
            command.extend(["-http_proxy", proxy_addr])
        command.extend([
            "-rw_timeout",
            rw_timeout,
            "-user_agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36",
            "-headers",
            self._referer_headers_fn(task.room_url),
            "-thread_queue_size",
            "1024",
            "-analyzeduration",
            analyzeduration,
            "-probesize",
            probesize,
            "-fflags",
            "+discardcorrupt",
            "-reconnect_delay_max",
            "60",
            "-reconnect_streamed",
            "1",
            "-i",
            stream_url,
        ])
        stream_url_index = len(command) - 1
        command.extend([
            "-sn",
            "-dn",
        ])

        split_sec = task.split_seconds if task.split_seconds else (
            self.settings.split_seconds if self.settings.split_enabled else 0
        )
        is_split = bool(split_sec and split_sec > 0)
        session_dir = self._assets.create_capture_session_dir(target_dir, session_id)
        stem = base_stem
        if is_split:
            primary_path = session_dir / f"{stem}_000.{chosen_fmt}"
        else:
            primary_path = session_dir / f"{stem}.{chosen_fmt}"
        srt_path = primary_path.with_suffix(".srt") if self.settings.generate_subtitles else None

        if is_split:
            pattern_path = session_dir / f"{stem}_%03d.{chosen_fmt}"
            glob_pattern = session_dir / f"{stem}_*.{chosen_fmt}"
            single_file = None
            out_arg = str(pattern_path)
            seg_fmt_map = {"ts": "mpegts", "mp4": "mp4", "flv": "flv", "mkv": "matroska", "mp3": "mp3", "m4a": "ipod"}
            if chosen_fmt in {"mp3", "m4a"}:
                command.extend([
                    "-map",
                    "0:a",
                    "-c:a",
                    "libmp3lame" if chosen_fmt == "mp3" else "aac",
                    "-ab",
                    "320k",
                    "-f",
                    "segment",
                    "-segment_time",
                    str(split_sec),
                    "-segment_format",
                    seg_fmt_map[chosen_fmt],
                    "-reset_timestamps",
                    "1",
                ])
                if chosen_fmt == "m4a":
                    command.extend(["-segment_format_options", "movflags=+frag_keyframe+empty_moov"])
                command.append(out_arg)
            else:
                command.extend([
                    "-map",
                    "0:v?",
                    "-map",
                    "0:a?",
                    "-c",
                    "copy",
                    "-f",
                    "segment",
                    "-segment_time",
                    str(split_sec),
                    "-segment_format",
                    seg_fmt_map[chosen_fmt],
                    "-reset_timestamps",
                    "1",
                ])
                if chosen_fmt == "mp4":
                    command.extend([
                        "-segment_format_options",
                        "movflags=+frag_keyframe+empty_moov+default_base_moof",
                    ])
                command.append(out_arg)
        else:
            glob_pattern = None
            single_file = primary_path
            out_arg = str(primary_path)
            if chosen_fmt == "mp3":
                command.extend(["-map", "0:a", "-c:a", "libmp3lame", "-ab", "320k", out_arg])
            elif chosen_fmt == "m4a":
                command.extend(["-map", "0:a", "-c:a", "aac", "-ab", "320k", "-movflags", "+frag_keyframe+empty_moov", out_arg])
            elif chosen_fmt == "mp4":
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-movflags", "+frag_keyframe+empty_moov+faststart", "-f", "mp4", out_arg])
            elif chosen_fmt == "ts":
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-f", "mpegts", out_arg])
            elif chosen_fmt == "flv":
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-f", "flv", out_arg])
            else:
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-f", "matroska", out_arg])

        fallback_commands: list[tuple[str, list[str]]] = []
        for fb_label, fb_url in self._build_fallback_stream_candidates(
            primary_url=stream_url,
            raw_primary_url=raw_stream_url,
            flv_url=flv_url,
            m3u8_url=m3u8_url,
            platform=platform,
        ):
            fb_cmd = list(command)
            fb_cmd[stream_url_index] = fb_url
            fallback_commands.append((fb_label, fb_cmd))

        ctx = _ActiveCapture(
            room_id=task.id,
            generation=task.generation,
            asset_id="",
            output_dir=session_dir,
            glob_pattern=glob_pattern,
            segment_prefix=f"{stem}_" if is_split else "",
            segment_suffix=f".{chosen_fmt}" if is_split else "",
            single_file=single_file,
            subtitle_enabled=bool(self.settings.generate_subtitles),
            reserved_paths=[],
            publish_dir=target_dir,
            session_dir=session_dir,
            fallback_commands=fallback_commands,
        )
        return command, ctx, primary_path, srt_path, chosen_fmt

    def _iter_segment_files(self, ctx: _ActiveCapture) -> list[Path]:
        if ctx.single_file is not None:
            return [ctx.single_file] if ctx.single_file.is_file() else []
        if ctx.output_dir is not None and ctx.segment_prefix:
            try:
                entries = [
                    p
                    for p in ctx.output_dir.iterdir()
                    if p.is_file()
                    and p.name.startswith(ctx.segment_prefix)
                    and p.name.endswith(ctx.segment_suffix)
                ]
                return sorted(entries, key=lambda p: p.name)
            except OSError:
                return []
        return []

    def _subtitle_writer_loop(self, ctx: _ActiveCapture) -> None:
        index = 0
        elapsed = 0.0
        active_seg: Path | None = None
        active_srt: Path | None = ctx.single_file.with_suffix(".srt") if ctx.single_file is not None else None
        while not ctx.stop_event.wait(1.0):
            if ctx.single_file is None:
                segs = self._iter_segment_files(ctx)
                if not segs:
                    continue
                latest = segs[-1]
                if latest != active_seg:
                    active_seg = latest
                    active_srt = latest.with_suffix(".srt")
                    index = 0
                    elapsed = 0.0
            if active_srt is None:
                continue
            index += 1
            start_tc = _format_srt_ms(elapsed)
            elapsed += 1.0
            end_tc = _format_srt_ms(elapsed)
            now_str = datetime.datetime.now(BEIJING_TZ).strftime("%Y-%m-%d %H:%M:%S")
            block = f"{index}\n{start_tc} --> {end_tc}\n{now_str}\n\n"
            try:
                mode = "x" if index == 1 else "a"
                with active_srt.open(mode, encoding="utf-8") as fp:
                    fp.write(block)
            except FileExistsError:
                break
            except OSError:
                break

    def _measure_capture_bytes(self, ctx: _ActiveCapture) -> int:
        if ctx.single_file is not None:
            try:
                return ctx.single_file.stat().st_size if ctx.single_file.is_file() else 0
            except OSError:
                return 0
        total = 0
        for path in self._iter_segment_files(ctx):
            try:
                total += path.stat().st_size
            except OSError:
                pass
        return total

    def _collect_produced_files(self, ctx: _ActiveCapture) -> list[Path]:
        if ctx.single_file is not None:
            return [ctx.single_file]
        return self._iter_segment_files(ctx)

    def _graceful_terminate_process(self, proc: subprocess.Popen[bytes], timeout: float = 4.0) -> None:
        if proc.poll() is not None:
            return
        if proc.stdin is not None:
            try:
                if not proc.stdin.closed:
                    proc.stdin.write(b"q\n")
                    proc.stdin.flush()
                    proc.stdin.close()
            except (OSError, ValueError):
                pass
        try:
            proc.wait(timeout=timeout)
            return
        except subprocess.TimeoutExpired:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=1.5)
        except (OSError, subprocess.TimeoutExpired):
            try:
                proc.kill()
                proc.wait(timeout=1.5)
            except (OSError, subprocess.TimeoutExpired):
                pass

    def stop_task(self, task_id: str, *, wait: bool = True, timeout: float = 4.0) -> None:
        with self._lock:
            task = self.tasks.get(task_id)
            in_active = task_id in self._active_captures
            if task:
                if in_active:
                    if task.state in {"starting", "recording"}:
                        task.state = "stopping"
                else:
                    task.generation += 1
                    if task.state == "starting":
                        task.state = "idle"
                        task.write_health = "idle"
            ctx = self._active_captures.get(task_id)
            worker = self._capture_threads.get(task_id)
        if ctx:
            ctx.stop_requested = True
            ctx.stop_event.set()
            if ctx.process:
                self._graceful_terminate_process(ctx.process, timeout=timeout)
        if wait and worker and worker.is_alive():
            worker.join(timeout=max(1.0, timeout + 1.0))

    def stop_all(
        self,
        *,
        wait: bool = True,
        timeout: float = 4.5,
        shutdown: bool = False,
        pause_monitors: bool = False,
    ) -> dict[str, Any]:
        deadline = _monotonic_clock() + max(1.0, float(timeout))
        paused_any = False
        with self._lock:
            if shutdown:
                self._shutting_down = True
            else:
                for task in self.tasks.values():
                    if pause_monitors:
                        if task.monitor_enabled:
                            task.monitor_enabled = False
                            paused_any = True
                    elif task.id in self._active_captures or task.id in self._starting_rooms or task.state in {"starting", "recording"}:
                        if task.monitor_enabled:
                            task.monitor_enabled = False
                            paused_any = True
            self.monitor_running = False
            for task in self.tasks.values():
                if task.id in self._active_captures:
                    if task.state in {"starting", "recording"}:
                        task.state = "stopping"
                elif task.id in self._starting_rooms or task.id in self._probing_rooms or task.state == "starting":
                    task.generation += 1
                    task.state = "idle"
                    task.write_health = "idle"
                elif task.state == "monitoring":
                    task.state = "idle"
                    task.write_health = "idle"
            captures = list(self._active_captures.values())
            workers = list(self._capture_threads.values())
            post_threads = list(self._post_threads)
        self._monitor_wake.set()

        for ctx in captures:
            ctx.stop_requested = True
            ctx.stop_event.set()

        if captures:
            remaining_for_procs = max(0.5, deadline - _monotonic_clock())
            per_proc_wait = max(0.5, min(2.8, remaining_for_procs * 0.6))
            killers = [
                threading.Thread(
                    target=self._graceful_terminate_process,
                    args=(ctx.process, per_proc_wait),
                    daemon=True,
                )
                for ctx in captures
                if ctx.process is not None
            ]
            for thread in killers:
                thread.start()
            join_wait = max(0.2, min(per_proc_wait + 0.5, deadline - _monotonic_clock()))
            for thread in killers:
                thread.join(timeout=max(0.05, min(join_wait, deadline - _monotonic_clock())))

        if wait:
            for worker in workers:
                rem = deadline - _monotonic_clock()
                if worker.is_alive() and rem > 0.05:
                    worker.join(timeout=min(1.5, rem))
            if shutdown:
                with self._lock:
                    post_threads = list(set(post_threads) | self._post_threads)
                current_thread = threading.current_thread()
                soft_post_deadline = max(_monotonic_clock(), deadline - 0.85)
                for post_t in post_threads:
                    if post_t is current_thread or not post_t.is_alive():
                        continue
                    rem = soft_post_deadline - _monotonic_clock()
                    if rem > 0.02:
                        post_t.join(timeout=rem)
                still_alive = [
                    post_t for post_t in post_threads if post_t is not current_thread and post_t.is_alive()
                ]
                if still_alive:
                    self._assets.cancel_active_post_processes()
                    for post_t in still_alive:
                        rem = deadline - _monotonic_clock()
                        if rem > 0.02 and post_t.is_alive():
                            post_t.join(timeout=rem)

        self._assets.purge_part_files(self._assets.all_directory_paths())
        save_err: str | None = None
        if not shutdown and paused_any:
            with self._lock:
                save_err = self._try_save_tasks_locked()
        if shutdown:
            self._assets.stop_background_workers()
            with self._lock:
                executor = self._poll_executor
                self._poll_executor = None
            if executor is not None:
                executor.shutdown(wait=False)
            if self._notifier is not None:
                self._notifier.stop()
        else:
            self._sync_auto_monitor()

        with self._lock:
            remaining_ids = sorted(set(self._active_captures.keys()) | set(self._starting_rooms))
            auto_record_remaining = sum(1 for task in self.tasks.values() if task.monitor_enabled)
        if save_err:
            self.log("error", f"停止全部录制时保存任务配置失败（重启后可能恢复原设置）：{save_err}")
        if remaining_ids:
            self.log("warn", f"停止所有录制后仍有 {len(remaining_ids)} 个任务未退出。")
            return {
                "ok": False,
                "stopped": False,
                "active_recordings": len(remaining_ids),
                "remaining_task_ids": remaining_ids,
                "settings_saved": save_err is None,
                "config_save_error": save_err or "",
                "paused_monitors": bool(pause_monitors),
                "auto_record_remaining": auto_record_remaining,
                "warning": "",
                "error": f"仍有 {len(remaining_ids)} 个录制任务未能及时停止，请稍后重试。",
            }
        self.log("info", "已停止所有后台录制任务。")
        warning = (
            f"已停止当前录制，但保存任务配置失败（重启后可能恢复原设置）：{save_err}"
            if save_err
            else ""
        )
        return {
            "ok": True,
            "stopped": True,
            "active_recordings": 0,
            "remaining_task_ids": [],
            "settings_saved": save_err is None,
            "config_save_error": save_err or "",
            "paused_monitors": bool(pause_monitors),
            "auto_record_remaining": auto_record_remaining,
            "warning": warning,
            "error": "",
        }

    def _watch_capture_worker(self, task_id: str, ctx: _ActiveCapture) -> None:
        proc = ctx.process
        assert proc is not None
        last_bytes = 0
        last_sample = _monotonic_clock()
        last_growth_mono = last_sample
        disk_check_at = 0.0

        produced: list[Path] = []
        published: list[MediaAsset] = []
        finish_exc: Exception | None = None
        returncode = 0
        stderr_text = ""

        try:
            while True:
                stderr_chunks: list[bytes] = []
                current_proc = proc

                def read_stderr(target_proc: subprocess.Popen[bytes] = current_proc) -> None:
                    if target_proc.stderr is None:
                        return
                    try:
                        data = target_proc.stderr.read()
                        if data:
                            stderr_chunks.append(data)
                    except OSError:
                        pass

                stderr_thread = threading.Thread(target=read_stderr, daemon=True)
                stderr_thread.start()
                try:
                    while current_proc.poll() is None:
                        if ctx.stop_event.wait(0.8):
                            self._graceful_terminate_process(current_proc, timeout=3.5)
                            break
                        now_mono = _monotonic_clock()
                        size_now = self._measure_capture_bytes(ctx)
                        dt = max(0.2, now_mono - last_sample)
                        if size_now > last_bytes:
                            last_growth_mono = now_mono
                            write_health = "writing"
                        elif now_mono - last_growth_mono >= 20.0:
                            write_health = "stalled"
                        elif size_now == 0:
                            write_health = "connecting"
                        else:
                            write_health = "writing"
                        bps = max(0, int((size_now - last_bytes) / dt))
                        last_bytes = size_now
                        last_sample = now_mono
                        with self._lock:
                            task = self.tasks.get(task_id)
                            if task and task.generation == ctx.generation:
                                task.bytes_written = size_now
                                task.duration_sec = round(now_mono - ctx.started_mono, 1)
                                task.bitrate_bps = bps
                                task.write_health = write_health

                        if now_mono - disk_check_at >= 2.0:
                            disk_check_at = now_mono
                            disk_now = self.disk_status(ctx.publish_dir or ctx.output_dir)
                            if disk_now["disk_low"] or disk_now["disk_state"] == "unavailable":
                                ctx.skip_remux = True
                                ctx.stop_event.set()
                                msg = (
                                    disk_now["disk_error"] or "录制过程中目标磁盘不可访问，已安全停止写入。"
                                    if disk_now["disk_state"] == "unavailable"
                                    else "录制过程中磁盘可用空间低于阈值，已安全停止写入。"
                                )
                                self.log("error", msg, task_id)
                                self.emit_event(
                                    "disk_low",
                                    "磁盘空间或路径异常",
                                    msg,
                                    room_id=task_id,
                                    asset_id=ctx.asset_id,
                                )
                                self._graceful_terminate_process(current_proc, timeout=3.5)
                                break
                finally:
                    stderr_thread.join(timeout=1.0)
                    for pipe in (current_proc.stdin, current_proc.stderr):
                        if pipe is not None:
                            try:
                                pipe.close()
                            except (OSError, ValueError):
                                pass
                    returncode = current_proc.returncode if current_proc.returncode is not None else 0
                    stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="ignore").strip()

                if (
                    ctx.fallback_commands
                    and not ctx.stop_requested
                    and not ctx.stop_event.is_set()
                    and not ctx.skip_remux
                    and not self._shutting_down
                    and self._measure_capture_bytes(ctx) == 0
                    and _is_recoverable_startup_failure(returncode, stderr_text)
                ):
                    disk_retry = self.disk_status(ctx.publish_dir or ctx.output_dir)
                    if not disk_retry["disk_low"] and disk_retry["disk_state"] != "unavailable":
                        fb_label, fb_cmd = ctx.fallback_commands.pop(0)
                        self._clear_empty_capture_stubs(ctx)
                        next_proc: subprocess.Popen[bytes] | None = None
                        spawn_err: Exception | None = None
                        with self._lock:
                            task = self.tasks.get(task_id)
                            can_retry = (
                                not self._shutting_down
                                and not ctx.stop_requested
                                and not ctx.stop_event.is_set()
                                and self._active_captures.get(task_id) is ctx
                                and task is not None
                                and task.generation == ctx.generation
                            )
                            if can_retry:
                                try:
                                    next_proc = subprocess.Popen(
                                        fb_cmd,
                                        stdin=subprocess.PIPE,
                                        stdout=subprocess.DEVNULL,
                                        stderr=subprocess.PIPE,
                                        **_hidden_subprocess_kwargs(),
                                    )
                                except Exception as exc:
                                    spawn_err = exc
                                else:
                                    ctx.process = next_proc
                                    ctx.started_mono = _monotonic_clock()
                                    task.write_health = "connecting"
                                    task.bytes_written = 0
                                    task.duration_sec = 0.0
                                    task.bitrate_bps = 0
                        if next_proc is not None:
                            short_reason = (
                                stderr_text.splitlines()[0][:120]
                                if stderr_text
                                else f"code {returncode}"
                            )
                            self.log(
                                "warn",
                                f"主流启动失败（{short_reason}），已自动切换至{fb_label}重试录制。",
                                task_id,
                            )
                            proc = next_proc
                            last_bytes = 0
                            last_sample = _monotonic_clock()
                            last_growth_mono = last_sample
                            continue
                        if spawn_err is not None:
                            stderr_text = f"{stderr_text} | 启动{fb_label}失败：{spawn_err}".strip(" |")
                break
        finally:
            ctx.stop_event.set()
            if ctx.srt_thread and ctx.srt_thread.is_alive():
                ctx.srt_thread.join(timeout=1.0)

            produced = self._collect_produced_files(ctx)
            try:
                published = self._assets.finish_writing_asset(
                    ctx.asset_id,
                    produced,
                    publish_dir=ctx.publish_dir,
                    session_dir=ctx.session_dir,
                )
            except Exception as exc:
                finish_exc = exc
                published = []
            finally:
                if ctx.reserved_paths:
                    self._assets.release_reserved_paths(ctx.reserved_paths)
                if ctx.session_dir is not None and finish_exc is not None:
                    self._assets.cleanup_capture_session_dir(ctx.session_dir)

        ready_assets = [item for item in published if item.status == "ready"]
        corrupted_assets = [item for item in published if item.status == "corrupted"]

        should_remux = False
        keep_pending_remux = False
        reencode_h264 = False
        delete_raw = True
        preserved_hint = (
            ", ".join(str(p) for p in produced[:2] if p.is_file())
            or str(ctx.publish_dir or ctx.single_file or ctx.output_dir or "")
        )
        with self._lock:
            self._active_captures.pop(task_id, None)
            self._capture_threads.pop(task_id, None)
            task = self.tasks.get(task_id)
            if task and task.generation == ctx.generation:
                task.active_asset_id = ""
                task.started_at = None
                task.bitrate_bps = 0
                task.write_health = "idle"
                if finish_exc is not None:
                    task.error = f"素材索引写入失败，录制文件已保留（{preserved_hint}）：{finish_exc}"
                    task.error_code = "index_save_failed"
                    task.state = "error"
                elif ready_assets:
                    task.bytes_written = sum(item.size_bytes for item in ready_assets)
                    task.duration_sec = round(sum(item.duration_sec for item in ready_assets), 1)
                    task.error = ""
                    task.error_code = ""
                    task.state = (
                        "monitoring"
                        if (not self._shutting_down and self.monitor_running and task.monitor_enabled)
                        else "idle"
                    )
                elif corrupted_assets:
                    task.bytes_written = sum(item.size_bytes for item in corrupted_assets)
                    task.error = stderr_text[:240] or "录制产物已损坏，无法解析有效音视频流。"
                    task.error_code = "corrupted_output"
                    task.state = "error"
                elif returncode != 0 or stderr_text:
                    task.error = stderr_text[:240] or f"FFmpeg 异常退出 (code {returncode})"
                    task.error_code = "ffmpeg_error"
                    task.state = (
                        "error"
                        if (not ctx.stop_requested)
                        else (
                            "monitoring"
                            if (not self._shutting_down and self.monitor_running and task.monitor_enabled)
                            else "idle"
                        )
                    )
                else:
                    task.error = ""
                    task.error_code = ""
                    task.state = (
                        "monitoring"
                        if (not self._shutting_down and self.monitor_running and task.monitor_enabled)
                        else "idle"
                    )
            remux_pref = (
                task.auto_remux_mp4
                if (task is not None and task.auto_remux_mp4 is not None)
                else self.settings.auto_remux_mp4
            )
            reencode_h264 = bool(self.settings.remux_reencode_h264)
            delete_raw = bool(self.settings.delete_raw_after_remux)
            keep_pending_remux = bool(
                finish_exc is None
                and ready_assets
                and remux_pref
                and not ctx.skip_remux
            )
            disk_after = self.disk_status(ctx.publish_dir or ctx.output_dir)
            should_remux = bool(
                keep_pending_remux
                and not self._shutting_down
                and not disk_after["disk_low"]
                and disk_after["disk_state"] != "unavailable"
            )

        if finish_exc is not None:
            err_msg = f"保存素材索引失败，原视频文件已保留（{preserved_hint}）：{finish_exc}"
            self.log("error", err_msg, task_id)
            self.emit_event("recording_error", "素材索引保存失败", err_msg[:180], room_id=task_id)
            return

        if ready_assets:
            partial_note = f"（其中 {len(corrupted_assets)} 个分段损坏）" if corrupted_assets else ""
            unexpected_exit = (not ctx.stop_requested) and (returncode != 0)
            if unexpected_exit:
                self.log(
                    "warn",
                    f"录制意外中断 (code {returncode})，已保存 {len(ready_assets)} 个可用素材{partial_note}。",
                    task_id,
                )
            elif corrupted_assets:
                self.log("warn", f"录制完成，生成 {len(ready_assets)} 个可用素材{partial_note}。", task_id)
            else:
                self.log("info", f"录制完成，生成 {len(ready_assets)} 个素材文件。", task_id)
            first = ready_assets[0]
            event_prefix = f"意外中断 (code {returncode})，" if unexpected_exit else ""
            self.emit_event(
                "recording_finished",
                "录制完成" if not unexpected_exit else "录制意外中断（已保存片段）",
                f"{first.anchor_name} {event_prefix}已保存 {len(ready_assets)} 个视频片段{partial_note}。",
                room_id=task_id,
                asset_id=first.id,
            )
            ready_ids = [item.id for item in ready_assets]
            remux_targets = [
                item.id
                for item in ready_assets
                if (item.container or "").strip().lower() in REMUXABLE_CONTAINERS
            ]
            if keep_pending_remux and remux_targets:
                self._assets.set_assets_pending_remux(
                    remux_targets,
                    {
                        "reencode_h264": reencode_h264,
                        "delete_raw": delete_raw,
                    },
                )
            else:
                self._assets.set_assets_pending_remux(ready_ids, None)
            if should_remux and remux_targets:
                self._enqueue_remux_jobs(
                    [(aid, reencode_h264, delete_raw) for aid in remux_targets],
                    room_id=task_id,
                    source="auto",
                )
        elif corrupted_assets or (
            not ctx.skip_remux
            and not self._shutting_down
            and (stderr_text or (not ctx.stop_requested and returncode != 0))
        ):
            err_msg = stderr_text[:200] if stderr_text else (
                "录制文件损坏，无法解析有效音视频流。"
                if corrupted_assets
                else f"录制进程异常退出 (code {returncode})。"
            )
            self.log("error", f"录制未产出可用文件：{err_msg}", task_id)
            self.emit_event(
                "recording_error",
                "录制失败",
                err_msg[:140],
                room_id=task_id,
                asset_id=corrupted_assets[0].id if corrupted_assets else "",
            )
            if self._notifier is not None:
                task_name = ""
                with self._lock:
                    task = self.tasks.get(task_id)
                    if task:
                        task_name = task.custom_name or task.anchor_name or task.room_url
                self._notifier.emit_alert(
                    event_type="recording_error",
                    title=f"【录制告警】{task_name or task_id} 录制异常结束",
                    message=err_msg[:180],
                    room_id=task_id,
                    room_name=task_name,
                )

    def _enqueue_remux_jobs(
        self,
        jobs: list[tuple[str, bool, bool]],
        *,
        room_id: str = "",
        source: str = "auto",
    ) -> list[str]:
        added_ids: list[str] = []
        with self._lock:
            if self._shutting_down:
                return []
            for asset_id, reencode_h264, delete_raw in jobs:
                aid = str(asset_id or "").strip()
                if not aid or aid in self._queued_remux_ids:
                    continue
                self._queued_remux_ids.add(aid)
                self._remux_queue.append(
                    _RemuxJob(
                        asset_id=aid,
                        reencode_h264=bool(reencode_h264),
                        delete_raw=bool(delete_raw),
                        room_id=room_id,
                        source=source,
                    )
                )
                added_ids.append(aid)
            if added_ids and (self._remux_worker is None or not self._remux_worker.is_alive()):
                worker = threading.Thread(
                    target=self._remux_worker_loop,
                    name="recorder-remux-worker",
                    daemon=True,
                )
                self._remux_worker = worker
                self._post_threads.add(worker)
                worker.start()
        return added_ids

    def _remux_worker_loop(self) -> None:
        current = threading.current_thread()
        try:
            while True:
                with self._lock:
                    if self._shutting_down or not self._remux_queue:
                        if self._shutting_down:
                            while self._remux_queue:
                                dropped = self._remux_queue.popleft()
                                self._queued_remux_ids.discard(dropped.asset_id)
                        if self._remux_worker is current:
                            self._remux_worker = None
                        self._post_threads.discard(current)
                        return
                    job = self._remux_queue.popleft()
                try:
                    self._execute_remux_job(job)
                finally:
                    with self._lock:
                        self._queued_remux_ids.discard(job.asset_id)
        finally:
            with self._lock:
                if self._remux_worker is current:
                    self._remux_worker = None
                self._post_threads.discard(current)

    def _execute_remux_job(self, job: _RemuxJob) -> None:
        with self._lock:
            if self._shutting_down:
                return
        target_dir = self._assets.get_asset_output_dir(job.asset_id)
        if target_dir is None:
            return
        disk_now = self.disk_status(target_dir)
        if disk_now["disk_low"] or disk_now["disk_state"] == "unavailable":
            if job.source == "resume":
                self.log("warn", f"目标磁盘 ({target_dir}) 空间不足或暂不可用，暂缓恢复未完成的 MP4 转封装任务。")
            else:
                self.log(
                    "warn",
                    f"目标磁盘 ({target_dir}) 空间不足或暂不可用，跳过自动转封装并保留原文件。",
                    job.room_id,
                )
            return
        try:
            result = self._assets.remux_asset_to_mp4(
                job.asset_id,
                reencode_h264=job.reencode_h264,
                delete_raw=job.delete_raw,
            )
            file_name = Path(result["file_path"]).name
            if job.source == "resume":
                self.log("info", f"已自动续传完成 MP4 转封装：{file_name}。")
            elif job.source == "manual":
                self.log("info", f"已完成批量 MP4 转封装：{file_name}。", job.room_id)
            else:
                self.log("info", f"已自动转封装为 MP4：{file_name}。", job.room_id)
            self.emit_event(
                "remux_finished",
                "MP4 转封装完成",
                f"{result.get('anchor_name', '')} 已生成可剪辑 MP4。",
                room_id=job.room_id or str(result.get("room_id", "")),
                asset_id=job.asset_id,
            )
        except Exception as exc:
            if job.source == "resume":
                self.log("warn", f"自动恢复 MP4 转封装未完成，已保留原文件：{exc}")
            else:
                self.log("error", f"MP4 转封装失败，已保留原文件：{exc}", job.room_id)

    def enqueue_remux_batch(
        self,
        asset_ids: list[str],
        *,
        reencode_h264: bool = False,
        delete_raw: bool = True,
    ) -> dict[str, Any]:
        with self._lock:
            if self._shutting_down:
                raise AssetBusyError("录制服务正在退出，无法新建转封装任务。")
            result = self._assets.prepare_remux_batch(
                asset_ids,
                reencode_h264=reencode_h264,
                delete_raw=delete_raw,
                already_queued=set(self._queued_remux_ids),
            )
            queued_ids = list(result["queued_ids"])
            if queued_ids:
                self._enqueue_remux_jobs(
                    [(aid, bool(reencode_h264), bool(delete_raw)) for aid in queued_ids],
                    source="manual",
                )
        if queued_ids or result["already_queued_ids"] or result["skipped"]:
            self.log(
                "info",
                f"批量转封装入队：新增 {len(queued_ids)} 个，已在队列 {len(result['already_queued_ids'])} 个，跳过 {len(result['skipped'])} 个。",
            )
        return result

    def resume_pending_remux_jobs(self) -> int:
        jobs = self._assets.collect_resumable_pending_remux_jobs()
        if not jobs:
            return 0
        queued = self._enqueue_remux_jobs(jobs, source="resume")
        return len(queued)

    def _run_remux_batch(
        self,
        asset_ids: list[str],
        reencode_h264: bool,
        delete_raw: bool,
        room_id: str,
    ) -> None:
        try:
            for asset_id in asset_ids:
                with self._lock:
                    if self._shutting_down:
                        return
                self._execute_remux_job(
                    _RemuxJob(
                        asset_id=asset_id,
                        reencode_h264=reencode_h264,
                        delete_raw=delete_raw,
                        room_id=room_id,
                        source="auto",
                    )
                )
        finally:
            current = threading.current_thread()
            with self._lock:
                self._post_threads.discard(current)

    def _poll_single_task(self, task_id: str) -> None:
        try:
            with self._lock:
                if not self.monitor_running or self._shutting_down:
                    return
                task = self.tasks.get(task_id)
                if task is None:
                    return
                mon_enabled = task.monitor_enabled
                notif_enabled = task.notify_enabled
            resolved = False
            if mon_enabled:
                _, resolved, _, _ = self._start_task_capture_with_probe_info(task_id, wait_resolve=False)
            if not resolved and notif_enabled:
                self._probe_room_notify_only(task_id)
        except Exception as exc:
            err_msg = f"轮询房间 {task_id} 异常：{exc}"
            with self._lock:
                self._monitor_error = err_msg
                if task_id in self.tasks:
                    self._update_task_backoff_locked(task_id, transient_error=True)
            self.log("error", err_msg, task_id)

    def _monitor_loop(self) -> None:
        max_probe_workers = 6
        in_flight: dict[Future[None], str] = {}
        while True:
            self._monitor_wake.clear()
            for fut in [f for f in list(in_flight) if f.done()]:
                in_flight.pop(fut, None)
                try:
                    fut.result()
                except Exception as exc:
                    with self._lock:
                        self._monitor_error = str(exc)
                    self.log("error", f"监控调度线程异常：{exc}")

            now_mono = _monotonic_clock()
            with self._lock:
                if not self.monitor_running or self._shutting_down:
                    return
                self._monitor_heartbeat_at = time.time()
                interval = max(1.0, float(self.settings.poll_interval_sec))
                in_flight_ids = set(in_flight.values())
                due_tasks: list[RecorderRoomTask] = []
                soonest_due = now_mono + interval
                for task in self.tasks.values():
                    if not (task.monitor_enabled or task.notify_enabled):
                        continue
                    if (
                        task.id in self._active_captures
                        or task.id in self._starting_rooms
                        or task.id in self._probing_rooms
                        or task.id in in_flight_ids
                    ):
                        continue
                    next_due = self._room_next_check_at.get(task.id, 0.0)
                    if now_mono >= next_due:
                        due_tasks.append(task)
                    elif next_due < soonest_due:
                        soonest_due = next_due

                due_tasks.sort(
                    key=lambda item: (
                        item.last_checked_at is not None,
                        item.last_checked_at or 0.0,
                        item.created_at,
                    )
                )
                free_slots = max(0, max_probe_workers - len(in_flight))
                dispatch_ids = [item.id for item in due_tasks[:free_slots]]
                has_backlog = len(due_tasks) > len(dispatch_ids)

            if dispatch_ids:
                executor = self._ensure_poll_executor()
                for tid in dispatch_ids:
                    fut = executor.submit(self._poll_single_task, tid)
                    in_flight[fut] = tid
                    fut.add_done_callback(lambda _f: self._monitor_wake.set())

            if has_backlog:
                wait_sec = 0.25
            else:
                remaining = soonest_due - _monotonic_clock()
                wait_sec = max(0.25, min(interval, max(0.05, remaining)))
            if self._monitor_wake.wait(timeout=wait_sec):
                with self._lock:
                    if not self.monitor_running or self._shutting_down:
                        return
