from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import socket
import threading
import time
import uuid
from pathlib import Path
from typing import Any


PAIRING_CODE_DIGITS = 6
TOKEN_BYTES = 32
PAIR_FAIL_LIMIT = 5
PAIR_FAIL_WINDOW_SEC = 60.0
PROTOCOL_VERSION = 1
CLIENT_PERMISSIONS = {"read", "manage"}
DEFAULT_CLIENT_PERMISSION = "read"


def _default_device_name() -> str:
    try:
        name = socket.gethostname().strip()
    except OSError:
        name = ""
    return name or "OBA 设备"


def _new_pairing_code() -> str:
    return f"{secrets.randbelow(10 ** PAIRING_CODE_DIGITS):0{PAIRING_CODE_DIGITS}d}"


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def tokens_match(token: str, token_hash: str) -> bool:
    if not token or not token_hash:
        return False
    digest = hash_token(token)
    if len(digest) != len(token_hash):
        return False
    return hmac.compare_digest(digest, token_hash)


class LanSharingStore:
    """Persistent opt-in LAN sharing config and paired client tokens."""

    def __init__(self, data_dir: Path, *, auto_persist: bool = True) -> None:
        self._lock = threading.RLock()
        self._pair_failures: dict[str, list[float]] = {}
        self.rebind(data_dir, auto_persist=auto_persist)

    def rebind(self, data_dir: Path, *, auto_persist: bool = True) -> None:
        with self._lock:
            self._data_dir = Path(data_dir)
            self._recorder_dir = self._data_dir / "recorder"
            self._path = self._recorder_dir / "lan_sharing.json"
            self._pair_failures = {}
            self._state = self._load_or_create_locked(auto_persist=auto_persist)

    def _default_state_locked(self) -> dict[str, Any]:
        return {
            "enabled": False,
            "device_id": str(uuid.uuid4()),
            "device_name": _default_device_name(),
            "pairing_code": _new_pairing_code(),
            "allow_remote_manage": False,
            "paired_clients": [],
        }

    def _normalize_state(self, raw: dict[str, Any]) -> dict[str, Any]:
        state = self._default_state_locked()
        state["enabled"] = bool(raw.get("enabled", False))
        device_id = str(raw.get("device_id") or "").strip()
        if device_id:
            state["device_id"] = device_id
        device_name = str(raw.get("device_name") or "").strip()
        if device_name:
            state["device_name"] = device_name[:64]
        pairing_code = str(raw.get("pairing_code") or "").strip()
        if pairing_code.isdigit() and len(pairing_code) == PAIRING_CODE_DIGITS:
            state["pairing_code"] = pairing_code
        state["allow_remote_manage"] = bool(raw.get("allow_remote_manage", False))
        clients: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        for item in raw.get("paired_clients") or []:
            if not isinstance(item, dict):
                continue
            client_id = str(item.get("client_id") or "").strip()
            token_hash = str(item.get("token_hash") or "").strip()
            if not client_id or not token_hash or client_id in seen_ids:
                continue
            seen_ids.add(client_id)
            permission = str(item.get("permission") or DEFAULT_CLIENT_PERMISSION).strip().lower()
            if permission not in CLIENT_PERMISSIONS:
                permission = DEFAULT_CLIENT_PERMISSION
            clients.append({
                "client_id": client_id,
                "client_name": str(item.get("client_name") or "").strip()[:64] or client_id,
                "token_hash": token_hash,
                "permission": permission,
                "created_at": float(item.get("created_at") or 0.0),
                "last_seen_at": float(item.get("last_seen_at") or 0.0),
            })
        state["paired_clients"] = clients
        return state

    def _load_or_create_locked(self, *, auto_persist: bool = True) -> dict[str, Any]:
        if self._path.is_file():
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8") or "{}")
            except (OSError, ValueError):
                raw = {}
            if isinstance(raw, dict):
                state = self._normalize_state(raw)
                self._state = state
                if auto_persist:
                    self._save_locked()
                return state
        state = self._default_state_locked()
        self._state = state
        if auto_persist:
            self._save_locked()
        return state

    def _save_locked(self) -> None:
        self._recorder_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._path.with_suffix(".json.tmp")
        payload = json.dumps(self._state, ensure_ascii=False, indent=2)
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, self._path)

    def is_enabled(self) -> bool:
        with self._lock:
            return bool(self._state.get("enabled"))

    def allow_remote_manage(self) -> bool:
        with self._lock:
            return bool(self._state.get("allow_remote_manage"))

    def device_id(self) -> str:
        with self._lock:
            return str(self._state.get("device_id") or "")

    def device_name(self) -> str:
        with self._lock:
            return str(self._state.get("device_name") or "")

    def public_config(self, *, port: int, lan_urls: list[str]) -> dict[str, Any]:
        with self._lock:
            clients = [
                {
                    "client_id": item["client_id"],
                    "client_name": item["client_name"],
                    "permission": str(item.get("permission") or DEFAULT_CLIENT_PERMISSION),
                    "created_at": item["created_at"],
                    "last_seen_at": item["last_seen_at"],
                }
                for item in self._state.get("paired_clients") or []
            ]
            return {
                "enabled": bool(self._state.get("enabled")),
                "device_id": str(self._state.get("device_id") or ""),
                "device_name": str(self._state.get("device_name") or ""),
                "pairing_code": str(self._state.get("pairing_code") or ""),
                "allow_remote_manage": bool(self._state.get("allow_remote_manage")),
                "port": int(port),
                "lan_urls": list(lan_urls),
                "paired_clients": clients,
            }

    def update_config(
        self,
        *,
        enabled: bool | None = None,
        device_name: str | None = None,
        allow_remote_manage: bool | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            if enabled is not None:
                self._state["enabled"] = bool(enabled)
            if device_name is not None:
                cleaned = str(device_name).strip()[:64]
                if not cleaned:
                    raise ValueError("本机名称不能为空。")
                self._state["device_name"] = cleaned
            if allow_remote_manage is not None:
                self._state["allow_remote_manage"] = bool(allow_remote_manage)
            self._save_locked()
            return dict(self._state)

    def set_client_permission(self, client_id: str, permission: str) -> dict[str, Any]:
        cid = str(client_id or "").strip()
        perm = str(permission or "").strip().lower()
        if not cid:
            raise ValueError("缺少客户端 ID。")
        if perm not in CLIENT_PERMISSIONS:
            raise ValueError("权限只能是只读或可管理。")
        with self._lock:
            for item in self._state.get("paired_clients") or []:
                if item.get("client_id") == cid:
                    item["permission"] = perm
                    self._save_locked()
                    return {
                        "client_id": item["client_id"],
                        "client_name": item["client_name"],
                        "permission": perm,
                    }
            raise ValueError("找不到要更新权限的配对设备。")

    def client_can_manage(self, client: dict[str, Any] | None) -> bool:
        if not client:
            return False
        with self._lock:
            if not bool(self._state.get("enabled")):
                return False
            if not bool(self._state.get("allow_remote_manage")):
                return False
            return str(client.get("permission") or DEFAULT_CLIENT_PERMISSION) == "manage"

    def rotate_pairing_code(self) -> str:
        with self._lock:
            self._state["pairing_code"] = _new_pairing_code()
            self._save_locked()
            return str(self._state["pairing_code"])

    def ping_payload(self) -> dict[str, Any]:
        with self._lock:
            return {
                "ok": True,
                "protocol_version": PROTOCOL_VERSION,
                "device_id": str(self._state.get("device_id") or ""),
                "device_name": str(self._state.get("device_name") or ""),
            }

    def _prune_failures_locked(self, client_ip: str, now: float) -> list[float]:
        window_start = now - PAIR_FAIL_WINDOW_SEC
        stamps = [stamp for stamp in self._pair_failures.get(client_ip, []) if stamp >= window_start]
        if stamps:
            self._pair_failures[client_ip] = stamps
        else:
            self._pair_failures.pop(client_ip, None)
        return stamps

    def pairing_rate_limited(self, client_ip: str) -> bool:
        with self._lock:
            stamps = self._prune_failures_locked(client_ip or "unknown", time.time())
            return len(stamps) >= PAIR_FAIL_LIMIT

    def record_pair_failure(self, client_ip: str) -> None:
        with self._lock:
            now = time.time()
            ip = client_ip or "unknown"
            stamps = self._prune_failures_locked(ip, now)
            stamps.append(now)
            self._pair_failures[ip] = stamps

    def pair_client(self, *, pairing_code: str, client_id: str, client_name: str) -> dict[str, Any]:
        code = str(pairing_code or "").strip()
        cid = str(client_id or "").strip()
        cname = str(client_name or "").strip()[:64] or cid
        if not cid:
            raise ValueError("缺少客户端 ID。")
        with self._lock:
            expected = str(self._state.get("pairing_code") or "")
            code_ok = (
                bool(expected)
                and len(code) == len(expected)
                and hmac.compare_digest(code, expected)
            )
            if not code_ok:
                raise PermissionError("配对码不正确。")
            token = secrets.token_hex(TOKEN_BYTES)
            now = time.time()
            clients = list(self._state.get("paired_clients") or [])
            replaced = False
            for item in clients:
                if item.get("client_id") == cid:
                    item["client_name"] = cname
                    item["token_hash"] = hash_token(token)
                    item["last_seen_at"] = now
                    if str(item.get("permission") or "") not in CLIENT_PERMISSIONS:
                        item["permission"] = DEFAULT_CLIENT_PERMISSION
                    replaced = True
                    break
            if not replaced:
                clients.append({
                    "client_id": cid,
                    "client_name": cname,
                    "token_hash": hash_token(token),
                    "permission": DEFAULT_CLIENT_PERMISSION,
                    "created_at": now,
                    "last_seen_at": now,
                })
            self._state["paired_clients"] = clients
            self._save_locked()
            return {
                "ok": True,
                "token": token,
                "device_id": str(self._state.get("device_id") or ""),
                "device_name": str(self._state.get("device_name") or ""),
            }

    def authenticate(self, token: str) -> dict[str, Any] | None:
        presented = str(token or "").strip()
        if not presented:
            return None
        with self._lock:
            matched: dict[str, Any] | None = None
            for item in self._state.get("paired_clients") or []:
                if tokens_match(presented, str(item.get("token_hash") or "")):
                    matched = item
                    break
            if matched is None:
                return None
            now = time.time()
            previous_seen = float(matched.get("last_seen_at") or 0.0)
            matched["last_seen_at"] = now
            if now - previous_seen >= 15.0:
                self._save_locked()
            permission = str(matched.get("permission") or DEFAULT_CLIENT_PERMISSION)
            if permission not in CLIENT_PERMISSIONS:
                permission = DEFAULT_CLIENT_PERMISSION
            return {
                "client_id": matched["client_id"],
                "client_name": matched["client_name"],
                "permission": permission,
            }

    def revoke_clients(self, client_id: str | None = None, *, revoke_all: bool = False) -> int:
        with self._lock:
            clients = list(self._state.get("paired_clients") or [])
            if revoke_all or not str(client_id or "").strip():
                removed = len(clients)
                self._state["paired_clients"] = []
            else:
                target = str(client_id).strip()
                kept = [item for item in clients if item.get("client_id") != target]
                removed = len(clients) - len(kept)
                if removed == 0:
                    raise ValueError("找不到要移除的配对设备。")
                self._state["paired_clients"] = kept
            self._save_locked()
            return removed
