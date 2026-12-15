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
from dataclasses import asdict, dataclass, field
from pathlib import Path
from time import monotonic as _monotonic_clock
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

from local_proxy.assets import AssetStore, MediaAsset, _hidden_subprocess_kwargs, _sanitize_filename
from local_proxy.cookies import PlatformCookieStore
from local_proxy.notifier import PushPlusNotifier


SUPPORTED_FORMATS = {"ts", "mp4", "flv", "mkv", "mp3", "m4a"}
MAX_CONCURRENT_TASKS = 64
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
    generation: int = 0
    created_at: float = 0.0

    def to_public_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["cookie_override"] = "configured" if self.cookie_override else ""
        return data


@dataclass
class _ActiveCapture:
    room_id: str
    generation: int
    asset_id: str
    process: subprocess.Popen[bytes] | None = None
    stop_event: threading.Event = field(default_factory=threading.Event)
    glob_pattern: Path | None = None
    single_file: Path | None = None
    srt_thread: threading.Thread | None = None
    started_mono: float = 0.0
    skip_remux: bool = False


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
        self._starting_rooms: set[str] = set()
        self._active_captures: dict[str, _ActiveCapture] = {}
        self._capture_threads: dict[str, threading.Thread] = {}
        self._post_threads: set[threading.Thread] = set()

        self._log_seq = 0
        self._logs: list[dict[str, Any]] = []
        self._event_seq = 0
        self._events: list[dict[str, Any]] = []

        self._load_all_locked()
        self._assets.set_default_directory(self._effective_save_dir())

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
            self._starting_rooms.clear()
            self._active_captures.clear()
            self._logs = []
            self._events = []
            self._load_all_locked()
            self._assets.set_default_directory(self._effective_save_dir())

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

    def log(self, level: str, message: str, room_id: str = "") -> None:
        with self._lock:
            self._log_seq += 1
            self._logs.append({
                "seq": self._log_seq,
                "time": time.time(),
                "level": level,
                "room_id": room_id,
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

    def disk_status(self) -> dict[str, Any]:
        with self._lock:
            save_dir = self._effective_save_dir()
            threshold_bytes = int(self.settings.min_free_gb * 1024 * 1024 * 1024)
        probe = save_dir
        while not probe.exists() and probe.parent != probe:
            probe = probe.parent
        try:
            usage = self._disk_usage_fn(probe)
            free_bytes = int(usage.free)
            total_bytes = int(usage.total)
            disk_low = free_bytes < threshold_bytes
        except OSError:
            free_bytes = 0
            total_bytes = 0
            disk_low = False
        return {
            "save_dir": str(save_dir),
            "free_bytes": free_bytes,
            "total_bytes": total_bytes,
            "threshold_bytes": threshold_bytes,
            "disk_low": disk_low,
        }

    def active_recording_count(self) -> int:
        with self._lock:
            return len(self._active_captures) + len(self._starting_rooms)

    def reconcile_on_startup(self) -> int:
        with self._lock:
            save_dir = self._effective_save_dir()
            for task in self.tasks.values():
                task.state = "idle"
                task.active_asset_id = ""
                task.started_at = None
                task.duration_sec = 0.0
                task.bytes_written = 0
                task.bitrate_bps = 0
        self._assets.set_default_directory(save_dir)
        return self._assets.reconcile_on_startup(self._assets.all_directory_paths())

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
            active_post = self._assets.active_processing_count()
            return {
                "service_id": "oba-video-recorder",
                "protocol_version": 1,
                "monitor_running": self.monitor_running,
                "active_recordings": active_rec,
                "active_post_processes": active_post,
                "asset_count": self._assets.count(),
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
        self._assets.set_default_directory(effective_dir)
        self.log("info", "录制设置已保存。")
        self._monitor_wake.set()
        return self.snapshot()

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
            if self.monitor_running:
                self._monitor_wake.set()
        return {"added": added, "skipped": skipped, "snapshot": self.snapshot()}

    def update_task(self, task_id: str, data: dict[str, Any]) -> dict[str, Any]:
        newly_enabled_live_task: tuple[str, str, str, str, str] | None = None
        wake_monitor = False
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
            if "monitor_enabled" in data:
                task.monitor_enabled = bool(data["monitor_enabled"])
                if not task.monitor_enabled and task.state == "monitoring":
                    task.state = "idle"
                elif task.monitor_enabled and self.monitor_running and task.state == "idle":
                    task.state = "monitoring"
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
            self._save_tasks_locked()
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
        self.log("info", f"已更新房间 {task.custom_name or task.anchor_name or task.room_url} 的配置。", task_id)
        return self.snapshot()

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
            if removed:
                self._save_tasks_locked()
        if removed and self._notifier is not None:
            self._notifier.remove_room(task_id)
        if removed:
            self.log("info", f"已删除房间 {removed.custom_name or removed.anchor_name or removed.room_url}。", task_id)
        return self.snapshot()

    def set_monitor(self, running: bool) -> dict[str, Any]:
        with self._lock:
            if self._shutting_down:
                return self.snapshot()
            self.monitor_running = bool(running)
            if running:
                for task in self.tasks.values():
                    if task.monitor_enabled and task.state in {"idle", "error"}:
                        task.state = "monitoring"
                        task.error = ""
                        task.error_code = ""
                started_new_thread = False
                if self._monitor_thread is None or not self._monitor_thread.is_alive():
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
                    if task.state == "monitoring":
                        task.state = "idle"
        self.log("info", "全局直播监控已开启。" if running else "全局直播监控已停止。")
        if not started_new_thread:
            self._monitor_wake.set()
        return self.snapshot()

    def control_task(self, task_id: str, action: str) -> dict[str, Any]:
        normalized = (action or "").strip().lower()
        if normalized == "start":
            self.start_task_capture(task_id, wait_resolve=True)
        elif normalized == "stop":
            self.stop_task(task_id, wait=True, timeout=4.0)
        else:
            raise ValueError("房间控制动作仅支持 start 或 stop。")
        return self.snapshot()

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
        with self._lock:
            if self._shutting_down or not self.monitor_running:
                return
            task = self.tasks.get(task_id)
            if task is None or not task.notify_enabled:
                return
            if task_id in self._active_captures or task_id in self._starting_rooms:
                return
            task.last_checked_at = time.time()
            room_url = task.room_url
            platform_hint = task.platform
            quality = task.quality or self.settings.quality
            cookie = self._effective_cookie(task, platform_hint)
            proxy_addr = self._effective_proxy(task, platform_hint)
            fallback_anchor = task.custom_name or task.anchor_name or platform_hint or room_url

        try:
            resolve_result = self._resolve_fn(room_url, quality, cookie, proxy_addr)
        except Exception as exc:
            self._notifier.observe_room_status(
                room_id=task_id,
                is_live=None,
                anchor=fallback_anchor,
                platform=platform_hint,
                url=room_url,
                title="",
                notify_enabled=True,
                resolve_error=str(exc),
            )
            return

        with self._lock:
            current = self.tasks.get(task_id)
            if current is None or self._shutting_down:
                return
            platform = getattr(resolve_result, "platform", "") or current.platform or "自定义直播源"
            anchor = getattr(resolve_result, "anchor_name", "") or current.anchor_name or platform
            title = getattr(resolve_result, "title", "") or ""
            actual_live = bool(getattr(resolve_result, "ok", False) and getattr(resolve_result, "is_live", False))
            current.platform = platform
            current.anchor_name = anchor
            current.title = title
            current.is_live = actual_live
            current.codec = getattr(resolve_result, "codec", "") or ""
            current.selected_type = getattr(resolve_result, "selected_type", "") or ""
            notify_enabled = current.notify_enabled
            display_anchor = current.custom_name or anchor
            self._save_tasks_locked()

        self._notifier.observe_room_status(
            room_id=task_id,
            is_live=actual_live,
            anchor=display_anchor,
            platform=platform,
            url=room_url,
            title=title,
            notify_enabled=notify_enabled,
        )

    def start_task_capture(self, task_id: str, *, wait_resolve: bool = False) -> bool:
        """Start capture for a room while preventing concurrent resolve/spawn races."""
        started, _ = self._start_task_capture_with_probe_info(task_id, wait_resolve=wait_resolve)
        return started

    def _start_task_capture_with_probe_info(self, task_id: str, *, wait_resolve: bool = False) -> tuple[bool, bool]:
        """Start capture for a room and report (started, resolved) for single-flight notify probing."""
        disk = self.disk_status()
        with self._lock:
            if self._shutting_down:
                return False, False
            task = self.tasks.get(task_id)
            if task is None:
                raise KeyError(f"找不到房间任务：{task_id}")
            if task_id in self._active_captures or task_id in self._starting_rooms:
                return False, False
            if len(self._active_captures) + len(self._starting_rooms) >= self.settings.max_concurrent_tasks:
                task.error = f"当前录制并发已达上限（{self.settings.max_concurrent_tasks} 路）。"
                task.error_code = "concurrency_limit"
                return False, False
            if disk["disk_low"]:
                task.state = "error" if wait_resolve else task.state
                task.error = "磁盘可用空间低于阈值，已暂停开始录制。"
                task.error_code = "disk_low"
                room_name = task.custom_name or task.anchor_name or task.room_url
                self.emit_event("disk_low", "磁盘空间不足", task.error, room_id=task_id)
                self.log("error", task.error, task_id)
                self._emit_disk_low_alert(task_id, room_name, task.error)
                return False, False

            self._starting_rooms.add(task_id)
            task.generation += 1
            generation = task.generation
            task.state = "starting"
            task.error = ""
            task.error_code = ""
            task.last_checked_at = time.time()
            room_url = task.room_url
            platform_hint = task.platform
            quality = task.quality or self.settings.quality
            cookie = self._effective_cookie(task, platform_hint)
            proxy_addr = self._effective_proxy(task, platform_hint)
            fallback_anchor = task.custom_name or task.anchor_name or platform_hint or room_url
            fallback_notify = task.notify_enabled

        try:
            resolve_result = self._resolve_fn(room_url, quality, cookie, proxy_addr)
        except Exception as exc:
            with self._lock:
                self._starting_rooms.discard(task_id)
                current = self.tasks.get(task_id)
                if current and current.generation == generation:
                    current.state = "error" if wait_resolve else ("monitoring" if self.monitor_running and current.monitor_enabled else "idle")
                    current.error = str(exc)
                    current.error_code = "resolve_failed"
                    fallback_notify = current.notify_enabled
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
            return False, True

        with self._lock:
            self._starting_rooms.discard(task_id)
            current = self.tasks.get(task_id)
            if current is None or current.generation != generation or self._shutting_down:
                return False, True
            if current.state == "stopping":
                current.state = "monitoring" if self.monitor_running and current.monitor_enabled else "idle"
                return False, True

            platform = getattr(resolve_result, "platform", "") or current.platform or "自定义直播源"
            anchor = getattr(resolve_result, "anchor_name", "") or current.anchor_name or platform
            title = getattr(resolve_result, "title", "") or ""
            actual_live = bool(getattr(resolve_result, "ok", False) and getattr(resolve_result, "is_live", False))
            current.platform = platform
            current.anchor_name = anchor
            current.title = title
            current.is_live = actual_live
            current.codec = getattr(resolve_result, "codec", "") or ""
            current.selected_type = getattr(resolve_result, "selected_type", "") or ""
            display_anchor = current.custom_name or anchor
            notify_enabled = current.notify_enabled
            self._save_tasks_locked()

        if self._notifier is not None:
            self._notifier.observe_room_status(
                room_id=task_id,
                is_live=actual_live,
                anchor=display_anchor,
                platform=platform,
                url=room_url,
                title=title,
                notify_enabled=notify_enabled,
            )

        with self._lock:
            current = self.tasks.get(task_id)
            if current is None or current.generation != generation or self._shutting_down:
                return False, True

            if not getattr(resolve_result, "ok", False) or not current.is_live:
                err = getattr(resolve_result, "error", "") or "直播间未开播。"
                err_code = getattr(resolve_result, "error_code", "") or "offline"
                current.error = err if err_code not in {"offline"} else ""
                current.error_code = err_code if err_code not in {"offline"} else ""
                current.state = "monitoring" if (self.monitor_running and current.monitor_enabled) else "idle"
                if wait_resolve and err:
                    self.log("info" if err_code == "offline" else "error", f"{anchor}: {err}", task_id)
                return False, True

            if self.disk_status()["disk_low"]:
                current.state = "error"
                current.error = "磁盘空间低于阈值，取消启动 FFmpeg 录制。"
                current.error_code = "disk_low"
                self._emit_disk_low_alert(task_id, display_anchor, current.error)
                return False, True

            if task_id in self._active_captures:
                return False, True

            command, capture_ctx, primary_path, srt_path, final_fmt = self._build_capture_plan(
                current, resolve_result, proxy_addr
            )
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
                return False, True

            asset = self._assets.begin_writing_asset(
                room_id=task_id,
                platform=platform,
                anchor_name=current.custom_name or anchor,
                title=title,
                file_path=primary_path,
                container=final_fmt,
                subtitle_path=srt_path,
            )
            capture_ctx.asset_id = asset.id
            capture_ctx.process = process
            capture_ctx.started_mono = _monotonic_clock()
            self._active_captures[task_id] = capture_ctx

            current.state = "recording"
            current.active_asset_id = asset.id
            current.started_at = time.time()
            current.duration_sec = 0.0
            current.bytes_written = 0
            current.bitrate_bps = 0
            current.error = ""
            current.error_code = ""

            if srt_path and capture_ctx.glob_pattern is None:
                capture_ctx.srt_thread = threading.Thread(
                    target=self._subtitle_writer_loop,
                    args=(srt_path, capture_ctx.stop_event),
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

        display = current.custom_name or current.anchor_name or current.room_url
        self.log("info", f"开始录制 {display} ({final_fmt.upper()})。", task_id)
        self.emit_event("recording_started", "开始录制", f"{display} 已开播，开始录制。", room_id=task_id, asset_id=asset.id)
        return True, True

    def _build_capture_plan(
        self,
        task: RecorderRoomTask,
        resolve_result: Any,
        proxy_addr: str,
    ) -> tuple[list[str], _ActiveCapture, Path, Path | None, str]:
        ffmpeg = self._ffmpeg_finder()
        platform = task.platform or "自定义直播源"
        anchor = _sanitize_filename(task.custom_name or task.anchor_name or platform, "room")
        live_title = _sanitize_filename(task.title, "") if task.title else ""
        now_dt = datetime.datetime.now()
        date_str = now_dt.strftime("%Y-%m-%d")
        ts_str = now_dt.strftime("%Y-%m-%d_%H-%M-%S")

        save_dir = self._effective_save_dir()
        target_dir = save_dir
        if self.settings.folder_by_platform:
            target_dir = target_dir / _sanitize_filename(platform, "platform")
        if self.settings.folder_by_author:
            target_dir = target_dir / anchor
        if self.settings.folder_by_date:
            target_dir = target_dir / date_str
        if self.settings.folder_by_title and live_title:
            target_dir = target_dir / f"{date_str}_{live_title}"

        title_prefix = f"{live_title}_" if (self.settings.filename_include_title and live_title) else ""
        stem = f"{anchor}_{title_prefix}{ts_str}_{task.id[:4]}"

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

        if platform != "自定义直播源":
            if self.settings.enable_https_recording and stream_url.startswith("http://"):
                stream_url = "https://" + stream_url[7:]
            if platform in {"Shopee直播", "咪咕直播"} and stream_url.startswith("https://"):
                stream_url = "http://" + stream_url[8:]

        is_overseas = platform in OVERSEAS_PLATFORMS
        rw_timeout = "50000000" if is_overseas else "15000000"
        analyzeduration = "40000000" if is_overseas else "20000000"
        probesize = "20000000" if is_overseas else "10000000"

        command: list[str] = [
            ffmpeg,
            "-y",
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
            "-sn",
            "-dn",
        ])

        split_sec = task.split_seconds if task.split_seconds else (
            self.settings.split_seconds if self.settings.split_enabled else 0
        )

        if split_sec and split_sec > 0:
            pattern_path = target_dir / f"{stem}_%03d.{chosen_fmt}"
            primary_path = target_dir / f"{stem}_000.{chosen_fmt}"
            glob_pattern = target_dir / f"{stem}_*.{chosen_fmt}"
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
                    out_arg,
                ])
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
                    out_arg,
                ])
        else:
            primary_path = target_dir / f"{stem}.{chosen_fmt}"
            glob_pattern = None
            single_file = primary_path
            out_arg = str(primary_path)
            if chosen_fmt == "mp3":
                command.extend(["-map", "0:a", "-c:a", "libmp3lame", "-ab", "320k", out_arg])
            elif chosen_fmt == "m4a":
                command.extend(["-map", "0:a", "-c:a", "aac", "-ab", "320k", "-movflags", "+faststart", out_arg])
            elif chosen_fmt == "mp4":
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-movflags", "+frag_keyframe+empty_moov+faststart", "-f", "mp4", out_arg])
            elif chosen_fmt == "ts":
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-f", "mpegts", out_arg])
            elif chosen_fmt == "flv":
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-f", "flv", out_arg])
            else:
                command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-f", "matroska", out_arg])

        srt_path = primary_path.with_suffix(".srt") if self.settings.generate_subtitles else None
        ctx = _ActiveCapture(
            room_id=task.id,
            generation=task.generation,
            asset_id="",
            glob_pattern=glob_pattern,
            single_file=single_file,
        )
        return command, ctx, primary_path, srt_path, chosen_fmt

    def _subtitle_writer_loop(self, srt_path: Path, stop_event: threading.Event) -> None:
        index = 0
        elapsed = 0.0
        while not stop_event.wait(1.0):
            index += 1
            start_tc = _format_srt_ms(elapsed)
            elapsed += 1.0
            end_tc = _format_srt_ms(elapsed)
            now_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            block = f"{index}\n{start_tc} --> {end_tc}\n{now_str}\n\n"
            try:
                with srt_path.open("a", encoding="utf-8") as fp:
                    fp.write(block)
            except OSError:
                break

    def _measure_capture_bytes(self, ctx: _ActiveCapture) -> int:
        if ctx.single_file is not None:
            try:
                return ctx.single_file.stat().st_size if ctx.single_file.is_file() else 0
            except OSError:
                return 0
        if ctx.glob_pattern is not None:
            total = 0
            for path in ctx.glob_pattern.parent.glob(ctx.glob_pattern.name):
                try:
                    total += path.stat().st_size
                except OSError:
                    pass
            return total
        return 0

    def _collect_produced_files(self, ctx: _ActiveCapture) -> list[Path]:
        if ctx.single_file is not None:
            return [ctx.single_file]
        if ctx.glob_pattern is not None:
            return sorted(ctx.glob_pattern.parent.glob(ctx.glob_pattern.name))
        return []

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
            if task and task.state in {"starting", "recording"}:
                task.state = "stopping"
            ctx = self._active_captures.get(task_id)
            worker = self._capture_threads.get(task_id)
        if ctx:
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
    ) -> dict[str, Any]:
        with self._lock:
            if shutdown:
                self._shutting_down = True
            self.monitor_running = False
            for task in self.tasks.values():
                if task.state in {"monitoring", "starting", "recording"}:
                    task.state = "stopping" if task.state in {"starting", "recording"} else "idle"
            captures = list(self._active_captures.values())
            workers = list(self._capture_threads.values())
            save_dir = self._effective_save_dir()
        self._monitor_wake.set()

        for ctx in captures:
            ctx.skip_remux = True
            ctx.stop_event.set()

        if captures:
            per_proc_wait = max(1.0, min(3.5, timeout))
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
            for thread in killers:
                thread.join(timeout=per_proc_wait + 1.0)

        if wait:
            for worker in workers:
                if worker.is_alive():
                    worker.join(timeout=2.0)

        self._assets.purge_part_files(self._assets.all_directory_paths())
        if shutdown and self._notifier is not None:
            self._notifier.stop()
        self.log("info", "已停止所有后台录制任务。")
        return {"ok": True, "active_recordings": self.active_recording_count()}

    def _watch_capture_worker(self, task_id: str, ctx: _ActiveCapture) -> None:
        proc = ctx.process
        assert proc is not None
        last_bytes = 0
        last_sample = _monotonic_clock()
        disk_check_at = 0.0
        stderr_chunks: list[bytes] = []

        def read_stderr() -> None:
            if proc.stderr is None:
                return
            try:
                data = proc.stderr.read()
                if data:
                    stderr_chunks.append(data)
            except OSError:
                pass

        stderr_thread = threading.Thread(target=read_stderr, daemon=True)
        stderr_thread.start()

        while proc.poll() is None:
            if ctx.stop_event.wait(0.8):
                self._graceful_terminate_process(proc, timeout=3.5)
                break
            now_mono = _monotonic_clock()
            size_now = self._measure_capture_bytes(ctx)
            dt = max(0.2, now_mono - last_sample)
            bps = max(0, int((size_now - last_bytes) / dt))
            last_bytes = size_now
            last_sample = now_mono
            with self._lock:
                task = self.tasks.get(task_id)
                if task and task.generation == ctx.generation:
                    task.bytes_written = size_now
                    task.duration_sec = round(now_mono - ctx.started_mono, 1)
                    task.bitrate_bps = bps

            if now_mono - disk_check_at >= 2.0:
                disk_check_at = now_mono
                if self.disk_status()["disk_low"]:
                    ctx.skip_remux = True
                    ctx.stop_event.set()
                    msg = "录制过程中磁盘可用空间低于阈值，已安全停止写入。"
                    self.log("error", msg, task_id)
                    self.emit_event("disk_low", "磁盘空间不足", msg, room_id=task_id, asset_id=ctx.asset_id)
                    self._graceful_terminate_process(proc, timeout=3.5)
                    break

        ctx.stop_event.set()
        if ctx.srt_thread and ctx.srt_thread.is_alive():
            ctx.srt_thread.join(timeout=1.0)
        stderr_thread.join(timeout=1.0)
        for pipe in (proc.stdin, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except (OSError, ValueError):
                    pass
        returncode = proc.returncode if proc.returncode is not None else 0
        stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="ignore").strip()

        produced = self._collect_produced_files(ctx)
        published = self._assets.finish_writing_asset(ctx.asset_id, produced)

        should_remux = False
        reencode_h264 = False
        delete_raw = True
        with self._lock:
            self._active_captures.pop(task_id, None)
            self._capture_threads.pop(task_id, None)
            task = self.tasks.get(task_id)
            if task and task.generation == ctx.generation:
                task.active_asset_id = ""
                task.started_at = None
                task.bitrate_bps = 0
                if published:
                    task.bytes_written = sum(item.size_bytes for item in published)
                    task.duration_sec = round(sum(item.duration_sec for item in published), 1)
                    task.error = ""
                    task.error_code = ""
                elif returncode != 0 or stderr_text:
                    task.error = stderr_text[:240] or f"FFmpeg 异常退出 (code {returncode})"
                    task.error_code = "ffmpeg_error"
                task.state = (
                    "monitoring"
                    if (not self._shutting_down and self.monitor_running and task.monitor_enabled)
                    else ("error" if not published and task.error else "idle")
                )
                remux_pref = task.auto_remux_mp4 if task.auto_remux_mp4 is not None else self.settings.auto_remux_mp4
                reencode_h264 = self.settings.remux_reencode_h264
                delete_raw = self.settings.delete_raw_after_remux
                should_remux = bool(
                    remux_pref
                    and not ctx.skip_remux
                    and not self._shutting_down
                    and not self.disk_status()["disk_low"]
                )

        if published:
            self.log("info", f"录制完成，生成 {len(published)} 个素材文件。", task_id)
            first = published[0]
            self.emit_event(
                "recording_finished",
                "录制完成",
                f"{first.anchor_name} 已保存 {len(published)} 个视频片段。",
                room_id=task_id,
                asset_id=first.id,
            )
            if should_remux:
                remux_targets = [
                    item.id
                    for item in published
                    if item.status == "ready" and item.container in {"ts", "flv", "mkv"}
                ]
                if remux_targets:
                    t = threading.Thread(
                        target=self._run_remux_batch,
                        args=(remux_targets, reencode_h264, delete_raw, task_id),
                        daemon=True,
                    )
                    self._post_threads.add(t)
                    t.start()
        elif not ctx.skip_remux and stderr_text:
            self.log("error", f"录制未产出有效文件：{stderr_text[:200]}", task_id)
            self.emit_event("recording_error", "录制失败", stderr_text[:140], room_id=task_id)
            if self._notifier is not None:
                task_name = ""
                with self._lock:
                    task = self.tasks.get(task_id)
                    if task:
                        task_name = task.custom_name or task.anchor_name or task.room_url
                self._notifier.emit_alert(
                    event_type="recording_error",
                    title=f"【录制告警】{task_name or task_id} 录制异常结束",
                    message=stderr_text[:180],
                    room_id=task_id,
                    room_name=task_name,
                )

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
                try:
                    result = self._assets.remux_asset_to_mp4(
                        asset_id,
                        reencode_h264=reencode_h264,
                        delete_raw=delete_raw,
                    )
                    self.log("info", f"已自动转封装为 MP4：{Path(result['file_path']).name}。", room_id)
                    self.emit_event(
                        "remux_finished",
                        "MP4 转封装完成",
                        f"{result.get('anchor_name', '')} 已生成可剪辑 MP4。",
                        room_id=room_id,
                        asset_id=asset_id,
                    )
                except Exception as exc:
                    self.log("error", f"MP4 转封装失败，已保留原文件：{exc}", room_id)
        finally:
            current = threading.current_thread()
            self._post_threads.discard(current)

    def _monitor_loop(self) -> None:
        while True:
            self._monitor_wake.clear()
            with self._lock:
                if not self.monitor_running or self._shutting_down:
                    return
                candidates = [
                    (task.id, task.monitor_enabled, task.notify_enabled)
                    for task in sorted(self.tasks.values(), key=lambda item: item.created_at)
                    if (task.monitor_enabled or task.notify_enabled)
                    and task.id not in self._active_captures
                    and task.id not in self._starting_rooms
                ]
                interval = self.settings.poll_interval_sec

            for task_id, mon_enabled, notif_enabled in candidates:
                with self._lock:
                    if not self.monitor_running or self._shutting_down:
                        return
                resolved = False
                if mon_enabled:
                    _, resolved = self._start_task_capture_with_probe_info(task_id, wait_resolve=False)
                if not resolved and notif_enabled:
                    self._probe_room_notify_only(task_id)

            if self._monitor_wake.wait(timeout=interval):
                with self._lock:
                    if not self.monitor_running or self._shutting_down:
                        return
