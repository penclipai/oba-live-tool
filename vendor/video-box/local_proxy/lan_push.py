from __future__ import annotations

import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from local_proxy.assets import SCAN_MEDIA_EXTENSIONS


PUSH_CHUNK_SIZE = 4 * 1024 * 1024
PUSH_SESSION_TTL_SEC = 30 * 60
MAX_PUSH_CHUNK_BYTES = 8 * 1024 * 1024
MAX_PUSH_TOTAL_BYTES = 64 * 1024 * 1024 * 1024
_UNSAFE_FILENAME_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


class LanPushError(ValueError):
    """Raised when a LAN push request cannot be accepted."""


class LanPushConflict(RuntimeError):
    def __init__(self, message: str, uploaded_bytes: int) -> None:
        super().__init__(message)
        self.uploaded_bytes = uploaded_bytes


class LanPushNotFound(LookupError):
    """Raised when a push session is missing or expired."""


def sanitize_push_filename(filename: str) -> str:
    raw = str(filename or "").replace("\\", "/").strip()
    name = Path(raw).name.strip()
    name = _UNSAFE_FILENAME_CHARS.sub("_", name).strip(" .")
    if not name or name in {".", ".."}:
        raise LanPushError("文件名无效。")
    suffix = Path(name).suffix.lower()
    if suffix not in SCAN_MEDIA_EXTENSIONS:
        raise LanPushError("不支持的媒体格式。")
    if len(name) > 180:
        stem = Path(name).stem[:160].rstrip(" .") or "clip"
        name = f"{stem}{suffix}"
    return name


def unique_destination_path(directory: Path, filename: str) -> Path:
    ext = Path(filename).suffix
    stem = Path(filename).stem or "clip"
    candidate = directory / f"{stem}{ext}"
    index = 1
    while candidate.exists():
        candidate = directory / f"{stem} ({index}){ext}"
        index += 1
    return candidate


class LanPushStore:
    """In-memory chunked LAN push sessions with TTL cleanup."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._sessions: dict[str, dict[str, Any]] = {}

    def rebind(self) -> None:
        self.cleanup_all()

    def cleanup_expired(self, now: float | None = None) -> int:
        stamp = time.time() if now is None else now
        removed = 0
        with self._lock:
            expired = [
                session_id
                for session_id, session in self._sessions.items()
                if stamp - float(session.get("updated_at") or 0.0) >= PUSH_SESSION_TTL_SEC
            ]
            for session_id in expired:
                self._drop_session_locked(session_id)
                removed += 1
        return removed

    def cleanup_all(self) -> None:
        with self._lock:
            for session_id in list(self._sessions):
                self._drop_session_locked(session_id)

    def init_session(
        self,
        *,
        client_id: str,
        filename: str,
        total_bytes: int,
        target_dir: Path,
        directory_id: str,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.cleanup_expired()
        safe_name = sanitize_push_filename(filename)
        size = int(total_bytes)
        if size <= 0:
            raise LanPushError("推送文件大小无效。")
        if size > MAX_PUSH_TOTAL_BYTES:
            raise LanPushError("推送文件过大。")
        if not target_dir.is_dir():
            raise LanPushError("目标素材目录当前不可用。")
        session_id = uuid.uuid4().hex
        part_path = target_dir / f".oba-push-{session_id}.oba.part"
        part_path.write_bytes(b"")
        now = time.time()
        session = {
            "session_id": session_id,
            "client_id": str(client_id or ""),
            "filename": safe_name,
            "total_bytes": size,
            "directory_id": directory_id,
            "target_dir": str(target_dir),
            "part_path": str(part_path),
            "metadata": dict(metadata or {}),
            "created_at": now,
            "updated_at": now,
        }
        with self._lock:
            self._sessions[session_id] = session
        return {
            "ok": True,
            "session_id": session_id,
            "chunk_size": PUSH_CHUNK_SIZE,
            "uploaded_bytes": 0,
        }

    def append_chunk(
        self,
        session_id: str,
        *,
        client_id: str,
        offset: int,
        data: bytes,
    ) -> dict[str, Any]:
        self.cleanup_expired()
        if len(data) > MAX_PUSH_CHUNK_BYTES:
            raise LanPushError("单个分片过大。")
        with self._lock:
            session = self._require_session_locked(session_id, client_id)
            part_path = Path(str(session["part_path"]))
            current = part_path.stat().st_size if part_path.is_file() else 0
            if int(offset) != current:
                raise LanPushConflict("上传偏移与已接收大小不一致，请按当前进度续传。", current)
            total = int(session["total_bytes"])
            if current + len(data) > total:
                raise LanPushError("分片超出声明的文件大小。")
            with part_path.open("ab") as handle:
                handle.write(data)
            uploaded = current + len(data)
            session["updated_at"] = time.time()
            return {"ok": True, "uploaded_bytes": uploaded}

    def commit_session(self, session_id: str, *, client_id: str) -> dict[str, Any]:
        self.cleanup_expired()
        with self._lock:
            session = self._require_session_locked(session_id, client_id)
            part_path = Path(str(session["part_path"]))
            uploaded = part_path.stat().st_size if part_path.is_file() else 0
            total = int(session["total_bytes"])
            if uploaded != total:
                raise LanPushConflict("文件尚未传完，无法提交。", uploaded)
            target_dir = Path(str(session["target_dir"]))
            final_path = unique_destination_path(target_dir, str(session["filename"]))
            os.replace(part_path, final_path)
            payload = {
                "file_path": str(final_path),
                "directory_id": str(session["directory_id"]),
                "metadata": dict(session.get("metadata") or {}),
                "filename": str(session["filename"]),
            }
            self._sessions.pop(session_id, None)
            return payload

    def cancel_session(self, session_id: str, *, client_id: str) -> dict[str, Any]:
        self.cleanup_expired()
        with self._lock:
            self._require_session_locked(session_id, client_id)
            self._drop_session_locked(session_id)
        return {"ok": True, "session_id": session_id}

    def uploaded_bytes(self, session_id: str, *, client_id: str) -> int:
        with self._lock:
            session = self._require_session_locked(session_id, client_id)
            part_path = Path(str(session["part_path"]))
            return part_path.stat().st_size if part_path.is_file() else 0

    def _require_session_locked(self, session_id: str, client_id: str) -> dict[str, Any]:
        session = self._sessions.get(str(session_id or "").strip())
        if session is None:
            raise LanPushNotFound("推送会话不存在或已过期。")
        if str(session.get("client_id") or "") != str(client_id or ""):
            raise LanPushNotFound("推送会话不存在或已过期。")
        return session

    def _drop_session_locked(self, session_id: str) -> None:
        session = self._sessions.pop(session_id, None)
        if not session:
            return
        part_path = Path(str(session.get("part_path") or ""))
        try:
            if part_path.is_file():
                part_path.unlink()
        except OSError:
            pass
