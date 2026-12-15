"""PushPlus live-start notification store, rate-limited dispatcher, and diagnostics."""

from __future__ import annotations

from collections import deque
from dataclasses import asdict, dataclass, field
from datetime import datetime
import html as html_lib
import json
import os
from pathlib import Path
import re
import threading
import time
from typing import Any
from urllib.parse import urlparse
import uuid

import requests

DEFAULT_PUSHPLUS_URL = "https://www.pushplus.plus/send"
DEFAULT_TITLE_TEMPLATE = "【开播通知】{anchor} 开播了"
DEFAULT_CONTENT_TEMPLATE = (
    "<p><strong>主播：</strong>{anchor}</p>"
    "<p><strong>平台：</strong>{platform}</p>"
    "<p><strong>标题：</strong>{title}</p>"
    "<p><strong>时间：</strong>{time}</p>"
    '<p><strong>链接：</strong><a href="{url}">{url}</a></p>'
)

ALLOWED_CHANNELS = ("wechat", "webhook", "cp", "mail", "sms", "app")
ALLOWED_TEMPLATES = ("html", "txt", "markdown", "json")
CIRCUIT_ERROR_CODES = {"888", "900", "905"}
_TEMPLATE_TOKEN_RE = re.compile(r"\{(anchor|platform|title|url|time)\}")
_HHMM_RE = re.compile(r"^\d{2}:\d{2}$")


def mask_token(token: str) -> str:
    """Return a masked token preview that never reveals the full secret."""
    clean = token.strip()
    if not clean:
        return ""
    if len(clean) <= 8:
        return "*" * len(clean)
    return f"{clean[:4]}****{clean[-4:]}"


def resolve_pushplus_url() -> str:
    """Resolve the PushPlus API URL, allowing localhost overrides for testing only."""
    override = os.environ.get("VIDEO_BOX_PUSHPLUS_URL", "").strip()
    if not override:
        return DEFAULT_PUSHPLUS_URL
    parsed = urlparse(override)
    hostname = (parsed.hostname or "").lower()
    if parsed.scheme in {"http", "https"} and hostname in {"127.0.0.1", "localhost", "::1"}:
        return override
    return DEFAULT_PUSHPLUS_URL


def diagnose_pushplus_code(code: Any, message: str = "") -> tuple[str, bool, bool]:
    """Return (diagnosis, open_circuit, retryable) for a PushPlus response code."""
    code_str = str(code or "").strip()
    msg_lower = message.lower()
    if code_str == "200":
        return "推送成功", False, False
    if code_str == "905":
        return (
            "PushPlus 账号尚未完成实名认证（错误码 905），请前往 pushplus.plus 完成认证后再试，自动推送已暂停 30 分钟",
            True,
            False,
        )
    if code_str == "900":
        return (
            "PushPlus 请求受限或当日额度已达上限（错误码 900），自动推送已暂停 30 分钟",
            True,
            False,
        )
    if code_str == "888":
        return (
            "PushPlus Token 无效、账号被停用或服务异常（错误码 888），请检查 Token 后解除熔断",
            True,
            False,
        )
    if code_str == "999" or "频繁" in message or "rate" in msg_lower or "limit" in msg_lower:
        return "PushPlus 请求过于频繁（错误码 999），系统将自动退避，可稍后重试", False, True
    if code_str == "500":
        return f"PushPlus 服务端或参数错误（错误码 500）：{message or '请检查通道、模板或群组编码'}", False, True
    if code_str == "600":
        return "PushPlus 数据格式错误，请检查推送模板或内容长度", False, True
    if code_str == "network":
        return f"网络请求失败（已直连绕过代理）：{message or '请检查本机网络连通性'}", False, True
    return f"推送失败（状态码 {code_str or 'unknown'}）：{message or '未知错误'}", False, True


def render_template_safe(template: str, fields: dict[str, str], *, escape_html: bool = False) -> str:
    """Safely substitute known placeholders without throwing on stray braces."""
    safe_fields: dict[str, str] = {}
    for key in ("anchor", "platform", "title", "url", "time"):
        value = str(fields.get(key, "") or "")
        safe_fields[key] = html_lib.escape(value) if escape_html else value
    return _TEMPLATE_TOKEN_RE.sub(lambda m: safe_fields.get(m.group(1), ""), template)


def _valid_hhmm(value: str, fallback: str) -> str:
    candidate = str(value or "").strip()
    if not _HHMM_RE.match(candidate):
        return fallback
    hour, minute = candidate.split(":", 1)
    if 0 <= int(hour) <= 23 and 0 <= int(minute) <= 59:
        return candidate
    return fallback


def is_in_quiet_hours(now_dt: datetime, start_hhmm: str, end_hhmm: str) -> bool:
    """Check whether local time falls inside [start_hhmm, end_hhmm), handling overnight spans."""
    start = _valid_hhmm(start_hhmm, "23:00")
    end = _valid_hhmm(end_hhmm, "08:00")
    if start == end:
        return False
    sh, sm = (int(x) for x in start.split(":"))
    eh, em = (int(x) for x in end.split(":"))
    current_min = now_dt.hour * 60 + now_dt.minute
    start_min = sh * 60 + sm
    end_min = eh * 60 + em
    if start_min < end_min:
        return start_min <= current_min < end_min
    return current_min >= start_min or current_min < end_min


def _atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, path)


@dataclass
class PushPlusConfig:
    enabled: bool = True
    token: str = ""
    channel: str = "wechat"
    template: str = "html"
    topic: str = ""
    webhook: str = ""
    cooldown_sec: int = 300
    quiet_hours_enabled: bool = False
    quiet_start: str = "23:00"
    quiet_end: str = "08:00"
    notify_on_live_start: bool = True
    notify_on_live_end: bool = False
    notify_on_disk_low: bool = False
    notify_on_recording_error: bool = False
    title_template: str = DEFAULT_TITLE_TEMPLATE
    content_template: str = DEFAULT_CONTENT_TEMPLATE

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None) -> "PushPlusConfig":
        if not isinstance(raw, dict):
            return cls()
        channel = str(raw.get("channel") or "wechat").strip().lower()
        if channel not in ALLOWED_CHANNELS:
            channel = "wechat"
        template = str(raw.get("template") or "html").strip().lower()
        if template not in ALLOWED_TEMPLATES:
            template = "html"
        try:
            cooldown_sec = max(0, min(86400, int(raw.get("cooldown_sec", 300))))
        except (TypeError, ValueError):
            cooldown_sec = 300
        title_template = str(raw.get("title_template") or DEFAULT_TITLE_TEMPLATE).strip() or DEFAULT_TITLE_TEMPLATE
        content_template = str(raw.get("content_template") or DEFAULT_CONTENT_TEMPLATE).strip() or DEFAULT_CONTENT_TEMPLATE
        return cls(
            enabled=bool(raw.get("enabled", True)),
            token=str(raw.get("token") or "").strip(),
            channel=channel,
            template=template,
            topic=str(raw.get("topic") or "").strip(),
            webhook=str(raw.get("webhook") or "").strip(),
            cooldown_sec=cooldown_sec,
            quiet_hours_enabled=bool(raw.get("quiet_hours_enabled", False)),
            quiet_start=_valid_hhmm(str(raw.get("quiet_start") or "23:00"), "23:00"),
            quiet_end=_valid_hhmm(str(raw.get("quiet_end") or "08:00"), "08:00"),
            notify_on_live_start=bool(raw.get("notify_on_live_start", True)),
            notify_on_live_end=bool(raw.get("notify_on_live_end", False)),
            notify_on_disk_low=bool(raw.get("notify_on_disk_low", False)),
            notify_on_recording_error=bool(raw.get("notify_on_recording_error", False)),
            title_template=title_template,
            content_template=content_template,
        )

    def to_storage_dict(self) -> dict[str, Any]:
        return asdict(self)

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "token_configured": bool(self.token),
            "token_preview": mask_token(self.token),
            "channel": self.channel,
            "template": self.template,
            "topic": self.topic,
            "webhook": self.webhook,
            "cooldown_sec": self.cooldown_sec,
            "quiet_hours_enabled": self.quiet_hours_enabled,
            "quiet_start": self.quiet_start,
            "quiet_end": self.quiet_end,
            "notify_on_live_start": self.notify_on_live_start,
            "notify_on_live_end": self.notify_on_live_end,
            "notify_on_disk_low": self.notify_on_disk_low,
            "notify_on_recording_error": self.notify_on_recording_error,
            "title_template": self.title_template,
            "content_template": self.content_template,
        }


@dataclass
class RoomNotifyState:
    room_id: str
    last_status: str = "unknown"
    offline_streak: int = 0
    notified_current_live: bool = False
    last_notified_at: float = 0.0
    last_live_at: float = 0.0
    last_offline_at: float = 0.0
    anchor: str = ""
    platform: str = ""
    url: str = ""
    title: str = ""

    @classmethod
    def from_dict(cls, room_id: str, raw: dict[str, Any] | None) -> "RoomNotifyState":
        if not isinstance(raw, dict):
            return cls(room_id=room_id)
        last_status = str(raw.get("last_status") or "unknown")
        if last_status not in {"unknown", "live", "offline"}:
            last_status = "unknown"
        return cls(
            room_id=room_id,
            last_status=last_status,
            offline_streak=max(0, int(raw.get("offline_streak") or 0)),
            notified_current_live=bool(raw.get("notified_current_live", False)),
            last_notified_at=float(raw.get("last_notified_at") or 0.0),
            last_live_at=float(raw.get("last_live_at") or 0.0),
            last_offline_at=float(raw.get("last_offline_at") or 0.0),
            anchor=str(raw.get("anchor") or ""),
            platform=str(raw.get("platform") or ""),
            url=str(raw.get("url") or ""),
            title=str(raw.get("title") or ""),
        )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class PushHistoryEntry:
    id: str
    created_at: float
    event_type: str
    title: str
    content: str
    room_ids: list[str] = field(default_factory=list)
    room_names: list[str] = field(default_factory=list)
    status: str = "pending"
    sent_at: float | None = None
    error_code: str = ""
    error_message: str = ""
    diagnosis: str = ""
    retryable: bool = True

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "PushHistoryEntry":
        return cls(
            id=str(raw.get("id") or uuid.uuid4().hex[:12]),
            created_at=float(raw.get("created_at") or time.time()),
            event_type=str(raw.get("event_type") or "live_start"),
            title=str(raw.get("title") or ""),
            content=str(raw.get("content") or ""),
            room_ids=[str(x) for x in (raw.get("room_ids") or [])],
            room_names=[str(x) for x in (raw.get("room_names") or [])],
            status=str(raw.get("status") or "failed"),
            sent_at=float(raw["sent_at"]) if raw.get("sent_at") is not None else None,
            error_code=str(raw.get("error_code") or ""),
            error_message=str(raw.get("error_message") or ""),
            diagnosis=str(raw.get("diagnosis") or ""),
            retryable=bool(raw.get("retryable", True)),
        )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class _PendingBurstItem:
    event_type: str
    room_id: str
    anchor: str
    platform: str
    url: str
    title: str
    created_at: float
    fields: dict[str, str]


class PushPlusNotifier:
    """Thread-safe PushPlus config/state store with rate-limited background dispatch."""

    def __init__(
        self,
        data_dir: str | Path,
        config_dir: str | Path,
        *,
        burst_merge_sec: float = 3.0,
        rate_limit_max: int = 4,
        rate_limit_window_sec: float = 60.0,
        circuit_cooldown_sec: float = 1800.0,
        max_history: int = 50,
    ) -> None:
        self._lock = threading.RLock()
        self._wake = threading.Condition(self._lock)
        self._stop_event = threading.Event()
        self._burst_merge_sec = max(0.0, float(burst_merge_sec))
        self._rate_limit_max = max(1, int(rate_limit_max))
        self._rate_limit_window_sec = max(1.0, float(rate_limit_window_sec))
        self._circuit_cooldown_sec = max(1.0, float(circuit_cooldown_sec))
        self._max_history = max(10, int(max_history))

        self._config = PushPlusConfig()
        self._room_states: dict[str, RoomNotifyState] = {}
        self._history: list[PushHistoryEntry] = []
        self._pending_items: list[_PendingBurstItem] = []
        self._burst_deadline: float | None = None
        self._send_timestamps: deque[float] = deque()
        self._circuit_open_until: float = 0.0
        self._circuit_code: str = ""
        self._circuit_reason: str = ""

        self._data_dir = Path(data_dir)
        self._config_dir = Path(config_dir)
        self.rebind(data_dir, config_dir)

        self._worker = threading.Thread(target=self._dispatch_loop, name="pushplus-dispatcher", daemon=True)
        self._worker.start()

    @property
    def config_path(self) -> Path:
        return self._config_dir / "pushplus.json"

    @property
    def state_path(self) -> Path:
        return self._data_dir / "recorder" / "notify_state.json"

    def rebind(self, data_dir: str | Path, config_dir: str | Path) -> None:
        with self._lock:
            self._data_dir = Path(data_dir)
            self._config_dir = Path(config_dir)
            self._pending_items.clear()
            self._burst_deadline = None
            self._load_locked()

    def _load_locked(self) -> None:
        if self.config_path.exists():
            try:
                raw_cfg = json.loads(self.config_path.read_text(encoding="utf-8"))
                self._config = PushPlusConfig.from_dict(raw_cfg)
            except Exception:
                self._config = PushPlusConfig()
        else:
            self._config = PushPlusConfig()

        self._room_states = {}
        self._history = []
        self._circuit_open_until = 0.0
        self._circuit_code = ""
        self._circuit_reason = ""
        if self.state_path.exists():
            try:
                raw_state = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(raw_state, dict):
                    rooms = raw_state.get("rooms") or {}
                    if isinstance(rooms, dict):
                        for room_id, entry in rooms.items():
                            self._room_states[str(room_id)] = RoomNotifyState.from_dict(str(room_id), entry)
                    history_items = raw_state.get("history") or []
                    if isinstance(history_items, list):
                        self._history = [PushHistoryEntry.from_dict(item) for item in history_items[: self._max_history] if isinstance(item, dict)]
                    circuit = raw_state.get("circuit") or {}
                    if isinstance(circuit, dict):
                        self._circuit_open_until = float(circuit.get("open_until") or 0.0)
                        self._circuit_code = str(circuit.get("code") or "")
                        self._circuit_reason = str(circuit.get("reason") or "")
            except Exception:
                self._room_states = {}
                self._history = []

    def _save_config_locked(self) -> None:
        _atomic_write_json(self.config_path, self._config.to_storage_dict())

    def _save_state_locked(self) -> None:
        payload = {
            "version": 1,
            "updated_at": time.time(),
            "rooms": {room_id: state.to_dict() for room_id, state in self._room_states.items()},
            "history": [entry.to_dict() for entry in self._history[: self._max_history]],
            "circuit": {
                "open_until": self._circuit_open_until,
                "code": self._circuit_code,
                "reason": self._circuit_reason,
            },
        }
        _atomic_write_json(self.state_path, payload)

    def _refresh_circuit_locked(self, now: float) -> bool:
        if self._circuit_open_until > 0 and now >= self._circuit_open_until:
            self._circuit_open_until = 0.0
            self._circuit_code = ""
            self._circuit_reason = ""
            self._save_state_locked()
        return self._circuit_open_until > now

    def get_public_config(self) -> dict[str, Any]:
        with self._lock:
            return self._config.to_public_dict()

    def get_summary(self) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            circuit_open = self._refresh_circuit_locked(now)
            recent_failed = sum(1 for item in self._history[:10] if item.status in {"failed", "circuit_open"})
            last_entry = self._history[0].to_dict() if self._history else None
            return {
                "enabled": self._config.enabled,
                "token_configured": bool(self._config.token),
                "token_preview": mask_token(self._config.token),
                "channel": self._config.channel,
                "circuit_open": circuit_open,
                "circuit_open_until": self._circuit_open_until if circuit_open else 0.0,
                "circuit_code": self._circuit_code if circuit_open else "",
                "circuit_reason": self._circuit_reason if circuit_open else "",
                "pending_count": len(self._pending_items),
                "history_count": len(self._history),
                "recent_failed_count": recent_failed,
                "last_entry": last_entry,
            }

    def get_history(self) -> list[dict[str, Any]]:
        with self._lock:
            return [entry.to_dict() for entry in self._history]

    def get_room_notified_at(self, room_id: str) -> float | None:
        with self._lock:
            state = self._room_states.get(room_id)
            if state and state.last_notified_at > 0:
                return state.last_notified_at
            return None

    def clear_history(self) -> dict[str, Any]:
        with self._lock:
            self._history = []
            self._save_state_locked()
            return self.get_summary()

    def reset_circuit(self) -> dict[str, Any]:
        with self._lock:
            self._circuit_open_until = 0.0
            self._circuit_code = ""
            self._circuit_reason = ""
            self._save_state_locked()
            return self.get_summary()

    def remove_room(self, room_id: str) -> None:
        with self._lock:
            if room_id in self._room_states:
                del self._room_states[room_id]
                self._save_state_locked()

    def update_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            current = self._config.to_storage_dict()
            merged = dict(current)
            for key in (
                "enabled",
                "channel",
                "template",
                "topic",
                "webhook",
                "cooldown_sec",
                "quiet_hours_enabled",
                "quiet_start",
                "quiet_end",
                "notify_on_live_start",
                "notify_on_live_end",
                "notify_on_disk_low",
                "notify_on_recording_error",
                "title_template",
                "content_template",
            ):
                if key in payload and payload[key] is not None:
                    merged[key] = payload[key]

            token_updated = False
            if bool(payload.get("clear_token")):
                merged["token"] = ""
                token_updated = True
            elif "token" in payload and payload["token"] is not None:
                candidate = str(payload["token"]).strip()
                if candidate:
                    merged["token"] = candidate
                    token_updated = True

            self._config = PushPlusConfig.from_dict(merged)
            self._save_config_locked()
            if token_updated:
                self._circuit_open_until = 0.0
                self._circuit_code = ""
                self._circuit_reason = ""
                self._save_state_locked()
            return {
                "config": self._config.to_public_dict(),
                "summary": self.get_summary(),
            }

    def _record_history_locked(self, entry: PushHistoryEntry) -> None:
        self._history.insert(0, entry)
        if len(self._history) > self._max_history:
            self._history = self._history[: self._max_history]
        self._save_state_locked()

    def observe_room_status(
        self,
        *,
        room_id: str,
        is_live: bool | None,
        anchor: str,
        platform: str,
        url: str,
        title: str = "",
        notify_enabled: bool = False,
        resolve_error: str = "",
    ) -> str | None:
        """Update per-room edge state and enqueue PushPlus notifications when triggered."""
        now = time.time()
        with self._lock:
            state = self._room_states.get(room_id)
            if state is None:
                state = RoomNotifyState(room_id=room_id)
                self._room_states[room_id] = state

            if anchor:
                state.anchor = anchor
            if platform:
                state.platform = platform
            if url:
                state.url = url
            if title:
                state.title = title

            if is_live is None:
                # Transient resolve failures must keep the current live/offline session state intact.
                self._save_state_locked()
                return None

            if is_live:
                state.offline_streak = 0
                state.last_live_at = now
                state.last_status = "live"

                if not notify_enabled or not self._config.notify_on_live_start:
                    self._save_state_locked()
                    return None

                if state.notified_current_live:
                    self._save_state_locked()
                    return None

                if not self._config.enabled or not self._config.token:
                    self._save_state_locked()
                    return "skipped:not_configured"

                state.notified_current_live = True
                if state.last_notified_at > 0 and (now - state.last_notified_at) < self._config.cooldown_sec:
                    self._record_history_locked(
                        PushHistoryEntry(
                            id=uuid.uuid4().hex[:12],
                            created_at=now,
                            event_type="live_start",
                            title=f"{state.anchor or url} 开播（冷却跳过）",
                            content="",
                            room_ids=[room_id],
                            room_names=[state.anchor or url],
                            status="suppressed",
                            diagnosis=f"距离上次推送不足 {self._config.cooldown_sec} 秒，已按冷却策略跳过",
                            retryable=False,
                        )
                    )
                    return "suppressed:cooldown"

                if self._config.quiet_hours_enabled and is_in_quiet_hours(
                    datetime.now(), self._config.quiet_start, self._config.quiet_end
                ):
                    self._record_history_locked(
                        PushHistoryEntry(
                            id=uuid.uuid4().hex[:12],
                            created_at=now,
                            event_type="live_start",
                            title=f"{state.anchor or url} 开播（免打扰跳过）",
                            content="",
                            room_ids=[room_id],
                            room_names=[state.anchor or url],
                            status="suppressed",
                            diagnosis=f"当前处于免打扰时段（{self._config.quiet_start}-{self._config.quiet_end}）",
                            retryable=False,
                        )
                    )
                    return "suppressed:quiet_hours"

                if self._refresh_circuit_locked(now):
                    state.last_notified_at = now
                    self._record_history_locked(
                        PushHistoryEntry(
                            id=uuid.uuid4().hex[:12],
                            created_at=now,
                            event_type="live_start",
                            title=f"{state.anchor or url} 开播（熔断未发）",
                            content="",
                            room_ids=[room_id],
                            room_names=[state.anchor or url],
                            status="circuit_open",
                            error_code=self._circuit_code,
                            diagnosis=self._circuit_reason or "PushPlus 自动推送熔断中",
                            retryable=True,
                        )
                    )
                    return "circuit_open"

                state.last_notified_at = now
                self._enqueue_burst_item_locked(
                    event_type="live_start",
                    room_id=room_id,
                    anchor=state.anchor or url,
                    platform=state.platform or "未知平台",
                    url=state.url or url,
                    title=state.title or "正在直播",
                    now=now,
                )
                self._save_state_locked()
                return "queued:live_start"

            # is_live is False
            state.last_offline_at = now
            if state.last_status == "live":
                state.offline_streak += 1
                if state.offline_streak < 2:
                    self._save_state_locked()
                    return "debouncing:offline"

                state.last_status = "offline"
                state.offline_streak = 0
                state.notified_current_live = False

                if (
                    notify_enabled
                    and self._config.notify_on_live_end
                    and self._config.enabled
                    and self._config.token
                    and not (
                        self._config.quiet_hours_enabled
                        and is_in_quiet_hours(datetime.now(), self._config.quiet_start, self._config.quiet_end)
                    )
                    and not self._refresh_circuit_locked(now)
                ):
                    self._enqueue_burst_item_locked(
                        event_type="live_end",
                        room_id=room_id,
                        anchor=state.anchor or url,
                        platform=state.platform or "未知平台",
                        url=state.url or url,
                        title=state.title or "直播已结束",
                        now=now,
                    )
                    self._save_state_locked()
                    return "queued:live_end"

                self._save_state_locked()
                return "rearmed:offline"

            state.last_status = "offline"
            state.offline_streak = 0
            state.notified_current_live = False
            self._save_state_locked()
            return None

    def emit_alert(
        self,
        *,
        event_type: str,
        title: str,
        message: str,
        room_id: str = "",
        room_name: str = "",
    ) -> PushHistoryEntry | None:
        """Emit an operational alert (disk_low or recording_error) when opted in."""
        now = time.time()
        with self._lock:
            if event_type == "disk_low" and not self._config.notify_on_disk_low:
                return None
            if event_type == "recording_error" and not self._config.notify_on_recording_error:
                return None
            if not self._config.enabled or not self._config.token:
                return None
            if self._refresh_circuit_locked(now):
                return None

            entry = PushHistoryEntry(
                id=uuid.uuid4().hex[:12],
                created_at=now,
                event_type=event_type,
                title=title,
                content=self._format_alert_content(title, message),
                room_ids=[room_id] if room_id else [],
                room_names=[room_name] if room_name else [],
                status="pending",
            )

        return self._send_entry(entry)

    def send_test(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Send an immediate verification notification, optionally overriding unsaved fields."""
        with self._lock:
            override = payload or {}
            merged = self._config.to_storage_dict()
            for key in ("channel", "template", "topic", "webhook", "title_template", "content_template"):
                if key in override and override[key] is not None:
                    merged[key] = override[key]
            if "token" in override and str(override.get("token") or "").strip():
                merged["token"] = str(override["token"]).strip()
            effective_cfg = PushPlusConfig.from_dict(merged)

        if not effective_cfg.token:
            return {
                "ok": False,
                "entry": PushHistoryEntry(
                    id=uuid.uuid4().hex[:12],
                    created_at=time.time(),
                    event_type="test",
                    title="【开播通知】测试推送",
                    content="",
                    status="failed",
                    error_code="missing_token",
                    error_message="请先填写 PushPlus Token",
                    diagnosis="尚未填写 PushPlus Token，请粘贴你的 Token 后重试",
                    retryable=False,
                ).to_dict(),
                "summary": self.get_summary(),
            }

        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        fields = {
            "anchor": "示例主播",
            "platform": "抖音",
            "title": "PushPlus 推送通道连通性测试",
            "url": "https://live.douyin.com/example",
            "time": now_str,
        }
        escape_html = effective_cfg.template == "html"
        rendered_title = render_template_safe(effective_cfg.title_template, fields, escape_html=False)
        rendered_content = render_template_safe(effective_cfg.content_template, fields, escape_html=escape_html)
        entry = PushHistoryEntry(
            id=uuid.uuid4().hex[:12],
            created_at=time.time(),
            event_type="test",
            title=f"[测试] {rendered_title}",
            content=rendered_content,
            room_names=["连通性测试"],
            status="pending",
        )
        sent_entry = self._send_entry(entry, config_override=effective_cfg, bypass_rate_limit=True)
        return {
            "ok": sent_entry.status == "sent",
            "entry": sent_entry.to_dict(),
            "summary": self.get_summary(),
        }

    def retry_entry(self, entry_id: str) -> dict[str, Any]:
        with self._lock:
            target = next((item for item in self._history if item.id == entry_id), None)
            if target is None:
                raise KeyError(f"History entry not found: {entry_id}")
            if not self._config.token:
                raise ValueError("请先配置 PushPlus Token")
            cloned = PushHistoryEntry(
                id=uuid.uuid4().hex[:12],
                created_at=time.time(),
                event_type=target.event_type,
                title=target.title,
                content=target.content,
                room_ids=list(target.room_ids),
                room_names=list(target.room_names),
                status="pending",
            )
            # Manual retry clears active circuit so the user can re-verify after fixing PushPlus settings.
            self._circuit_open_until = 0.0
            self._circuit_code = ""
            self._circuit_reason = ""
            self._save_state_locked()

        sent_entry = self._send_entry(cloned, bypass_rate_limit=True)
        return {
            "ok": sent_entry.status == "sent",
            "entry": sent_entry.to_dict(),
            "summary": self.get_summary(),
        }

    def _format_alert_content(self, title: str, message: str) -> str:
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        if self._config.template == "html":
            return (
                f"<p><strong>{html_lib.escape(title)}</strong></p>"
                f"<p>{html_lib.escape(message)}</p>"
                f"<p>时间：{now_str}</p>"
            )
        return f"{title}\n{message}\n时间：{now_str}"

    def _enqueue_burst_item_locked(
        self,
        *,
        event_type: str,
        room_id: str,
        anchor: str,
        platform: str,
        url: str,
        title: str,
        now: float,
    ) -> None:
        now_str = datetime.fromtimestamp(now).strftime("%Y-%m-%d %H:%M:%S")
        fields = {
            "anchor": anchor,
            "platform": platform,
            "title": title,
            "url": url,
            "time": now_str,
        }
        self._pending_items.append(
            _PendingBurstItem(
                event_type=event_type,
                room_id=room_id,
                anchor=anchor,
                platform=platform,
                url=url,
                title=title,
                created_at=now,
                fields=fields,
            )
        )
        if self._burst_deadline is None:
            self._burst_deadline = now + self._burst_merge_sec
        self._wake.notify_all()

    def _build_entry_from_batch(self, items: list[_PendingBurstItem], cfg: PushPlusConfig) -> PushHistoryEntry:
        escape_html = cfg.template == "html"
        room_ids = [item.room_id for item in items]
        room_names = [item.anchor for item in items]
        event_type = items[0].event_type

        if len(items) == 1:
            item = items[0]
            if item.event_type == "live_end":
                msg_title = f"【下播通知】{item.anchor} 已下播"
                if cfg.template == "html":
                    msg_content = (
                        f"<p><strong>主播：</strong>{html_lib.escape(item.anchor)}</p>"
                        f"<p><strong>平台：</strong>{html_lib.escape(item.platform)}</p>"
                        f"<p><strong>时间：</strong>{item.fields['time']}</p>"
                        f'<p><strong>链接：</strong><a href="{html_lib.escape(item.url)}">{html_lib.escape(item.url)}</a></p>'
                    )
                else:
                    msg_content = (
                        f"主播：{item.anchor}\n平台：{item.platform}\n时间：{item.fields['time']}\n链接：{item.url}"
                    )
            else:
                msg_title = render_template_safe(cfg.title_template, item.fields, escape_html=False)
                msg_content = render_template_safe(cfg.content_template, item.fields, escape_html=escape_html)
            return PushHistoryEntry(
                id=uuid.uuid4().hex[:12],
                created_at=time.time(),
                event_type=event_type,
                title=msg_title,
                content=msg_content,
                room_ids=room_ids,
                room_names=room_names,
                status="pending",
            )

        lead = items[0].anchor
        if event_type == "live_end":
            msg_title = f"【下播通知】{lead} 等 {len(items)} 个直播间已下播"
        else:
            msg_title = f"【开播通知】{lead} 等 {len(items)} 个直播间开播了"

        if cfg.template == "html":
            rows = []
            for item in items:
                rows.append(
                    "<li>"
                    f"<strong>{html_lib.escape(item.anchor)}</strong> ({html_lib.escape(item.platform)})"
                    f" - {html_lib.escape(item.title)} "
                    f'<a href="{html_lib.escape(item.url)}">打开直播间</a>'
                    "</li>"
                )
            msg_content = f"<p>共 {len(items)} 个直播间状态更新：</p><ul>{''.join(rows)}</ul>"
        elif cfg.template == "json":
            msg_content = json.dumps(
                [
                    {
                        "anchor": item.anchor,
                        "platform": item.platform,
                        "title": item.title,
                        "url": item.url,
                        "time": item.fields["time"],
                    }
                    for item in items
                ],
                ensure_ascii=False,
            )
        else:
            lines = [f"{item.anchor} ({item.platform}) - {item.title} | {item.url}" for item in items]
            msg_content = "\n".join(lines)

        return PushHistoryEntry(
            id=uuid.uuid4().hex[:12],
            created_at=time.time(),
            event_type=event_type,
            title=msg_title,
            content=msg_content,
            room_ids=room_ids,
            room_names=room_names,
            status="pending",
        )

    def _dispatch_loop(self) -> None:
        while not self._stop_event.is_set():
            batch: list[_PendingBurstItem] = []
            cfg_snapshot: PushPlusConfig | None = None
            with self._lock:
                if not self._pending_items:
                    self._wake.wait(timeout=0.5)
                    continue
                now = time.time()
                deadline = self._burst_deadline or now
                if now < deadline:
                    self._wake.wait(timeout=min(0.5, deadline - now))
                    continue

                if self._refresh_circuit_locked(now):
                    self._pending_items.clear()
                    self._burst_deadline = None
                    continue

                cutoff = now - self._rate_limit_window_sec
                while self._send_timestamps and self._send_timestamps[0] < cutoff:
                    self._send_timestamps.popleft()
                if len(self._send_timestamps) >= self._rate_limit_max:
                    wait_for = max(0.05, self._send_timestamps[0] + self._rate_limit_window_sec - now)
                    self._wake.wait(timeout=min(0.5, wait_for))
                    continue

                first_type = self._pending_items[0].event_type
                batch = [item for item in self._pending_items if item.event_type == first_type]
                remaining = [item for item in self._pending_items if item.event_type != first_type]
                self._pending_items = remaining
                self._burst_deadline = time.time() + self._burst_merge_sec if remaining else None
                cfg_snapshot = PushPlusConfig.from_dict(self._config.to_storage_dict())

            if batch and cfg_snapshot is not None:
                entry = self._build_entry_from_batch(batch, cfg_snapshot)
                self._send_entry(entry, config_override=cfg_snapshot, bypass_rate_limit=True)

    def _send_entry(
        self,
        entry: PushHistoryEntry,
        *,
        config_override: PushPlusConfig | None = None,
        bypass_rate_limit: bool = False,
    ) -> PushHistoryEntry:
        with self._lock:
            cfg = config_override or PushPlusConfig.from_dict(self._config.to_storage_dict())
            if not bypass_rate_limit:
                now = time.time()
                cutoff = now - self._rate_limit_window_sec
                while self._send_timestamps and self._send_timestamps[0] < cutoff:
                    self._send_timestamps.popleft()
                if len(self._send_timestamps) >= self._rate_limit_max:
                    entry.status = "failed"
                    entry.error_code = "local_rate_limit"
                    entry.error_message = "触发本地每分钟最多 4 次限流保护"
                    entry.diagnosis = "已触发本地 4 次/分钟防封流控，请稍后重试"
                    entry.retryable = True
                    self._record_history_locked(entry)
                    return entry

            self._send_timestamps.append(time.time())

        payload: dict[str, Any] = {
            "token": cfg.token,
            "title": entry.title[:100],
            "content": entry.content,
            "template": cfg.template,
            "channel": cfg.channel,
        }
        if cfg.topic:
            payload["topic"] = cfg.topic
        if cfg.webhook:
            payload["webhook"] = cfg.webhook

        endpoint = resolve_pushplus_url()
        try:
            response = requests.post(
                endpoint,
                json=payload,
                timeout=10,
                proxies={"http": None, "https": None},
            )
            data: dict[str, Any] = {}
            try:
                parsed = response.json()
                if isinstance(parsed, dict):
                    data = parsed
            except Exception:
                data = {}

            code = data.get("code")
            if code is None:
                code = str(response.status_code)
            code_str = str(code)
            msg = str(data.get("msg") or response.text[:200] or "").strip()
            diagnosis, open_circuit, retryable = diagnose_pushplus_code(code_str, msg)

            if response.status_code == 200 and code_str == "200":
                entry.status = "sent"
                entry.sent_at = time.time()
                entry.error_code = "200"
                entry.error_message = ""
                entry.diagnosis = diagnosis
                entry.retryable = False
            else:
                entry.status = "circuit_open" if open_circuit else "failed"
                entry.error_code = code_str
                entry.error_message = msg
                entry.diagnosis = diagnosis
                entry.retryable = retryable
                if open_circuit:
                    with self._lock:
                        self._circuit_open_until = time.time() + self._circuit_cooldown_sec
                        self._circuit_code = code_str
                        self._circuit_reason = diagnosis
        except Exception as exc:
            diagnosis, _, retryable = diagnose_pushplus_code("network", str(exc))
            entry.status = "failed"
            entry.error_code = "network"
            entry.error_message = str(exc)
            entry.diagnosis = diagnosis
            entry.retryable = retryable

        with self._lock:
            self._record_history_locked(entry)
        return entry

    def stop(self) -> None:
        self._stop_event.set()
        with self._lock:
            self._wake.notify_all()
        if self._worker.is_alive():
            self._worker.join(timeout=2.0)
