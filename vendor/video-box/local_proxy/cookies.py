from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any


class PlatformCookieStore:
    """Thread-safe atomic storage for per-platform cookies shared by Relay and Recorder."""

    def __init__(self, config_dir: Path) -> None:
        self._lock = threading.RLock()
        self._config_dir = config_dir
        self._cookies_file = config_dir / "platform_cookies.json"
        self._cookies: dict[str, str] = {}
        self._load_locked()

    def rebind(self, config_dir: Path) -> None:
        with self._lock:
            self._config_dir = config_dir
            self._cookies_file = config_dir / "platform_cookies.json"
            self._cookies = {}
            self._load_locked()

    def _load_locked(self) -> None:
        if not self._cookies_file.is_file():
            return
        try:
            raw = json.loads(self._cookies_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, dict):
            return
        cleaned: dict[str, str] = {}
        for key, value in raw.items():
            if isinstance(key, str) and isinstance(value, str):
                text = value.strip()
                if key.strip() and text:
                    cleaned[key.strip()] = text
        self._cookies = cleaned

    def _save_locked(self) -> None:
        self._config_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._cookies_file.with_suffix(".json.tmp")
        payload = json.dumps(self._cookies, ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._cookies_file)

    def get_cookie(self, platform: str) -> str:
        name = (platform or "").strip()
        if not name:
            return ""
        with self._lock:
            return self._cookies.get(name, "")

    def set_cookie(self, platform: str, value: str) -> None:
        name = (platform or "").strip()
        if not name:
            return
        text = (value or "").strip()
        with self._lock:
            if text:
                self._cookies[name] = text
            else:
                self._cookies.pop(name, None)
            self._save_locked()

    def clear_cookie(self, platform: str) -> None:
        self.set_cookie(platform, "")

    def update_cookies(
        self,
        updates: dict[str, Any] | None = None,
        clear_platforms: list[str] | None = None,
    ) -> list[str]:
        with self._lock:
            if clear_platforms:
                for platform in clear_platforms:
                    if isinstance(platform, str):
                        self._cookies.pop(platform.strip(), None)
            if updates:
                for platform, raw_value in updates.items():
                    if not isinstance(platform, str) or not platform.strip():
                        continue
                    key = platform.strip()
                    if raw_value is None:
                        continue
                    text = str(raw_value).strip()
                    if text:
                        self._cookies[key] = text
            self._save_locked()
            return sorted(self._cookies.keys())

    def configured_platforms(self) -> list[str]:
        with self._lock:
            return sorted(key for key, value in self._cookies.items() if value)

    def masked_map(self) -> dict[str, bool]:
        with self._lock:
            return {key: True for key in sorted(self._cookies) if self._cookies[key]}
