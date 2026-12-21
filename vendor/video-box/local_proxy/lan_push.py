from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from local_proxy.assets import SCAN_MEDIA_EXTENSIONS


PUSH_CHUNK_SIZE = 16 * 1024 * 1024
PUSH_SESSION_TTL_SEC = 30 * 60
MAX_PUSH_CHUNK_BYTES = 16 * 1024 * 1024
MAX_PUSH_TOTAL_BYTES = 64 * 1024 * 1024 * 1024
PUSH_PART_GLOB = ".oba-push-*.oba.part"
PUSH_RECV_BUFFER_BYTES = 2 * 1024 * 1024
PUSH_MANIFEST_FLUSH_SEC = 30.0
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
    """Chunked LAN push sessions with persisted temp-file ownership."""

    def __init__(self, data_dir: Path | None = None) -> None:
        self._lock = threading.RLock()
        self._session_locks: dict[str, threading.Lock] = {}
        self._sessions: dict[str, dict[str, Any]] = {}
        self._data_dir = Path(data_dir) if data_dir else None
        self._library_dirs: list[Path] = []
        self._list_library_dirs: Callable[[], list[Path]] | None = None
        self._last_manifest_flush_at: float = 0.0

    def rebind(
        self,
        data_dir: Path | None = None,
        library_dirs: list[Path] | None = None,
        list_library_dirs: Callable[[], list[Path]] | None = None,
    ) -> None:
        with self._lock:
            if data_dir is not None:
                self._data_dir = Path(data_dir)
            if library_dirs is not None:
                self._library_dirs = [Path(item) for item in library_dirs]
            if list_library_dirs is not None:
                self._list_library_dirs = list_library_dirs
            self._sessions = {}
            self._session_locks = {}
            self._last_manifest_flush_at = 0.0
        self.sweep_orphaned_parts()

    def cleanup_expired(self, now: float | None = None, *, sweep_orphans: bool = True) -> int:
        stamp = time.time() if now is None else now
        removed = 0
        with self._lock:
            expired = [
                session_id
                for session_id, session in self._sessions.items()
                if stamp - float(session.get("updated_at") or 0.0) >= PUSH_SESSION_TTL_SEC
            ]
        for session_id in expired:
            session_lock = self._session_lock_for(session_id)
            if not session_lock.acquire(blocking=False):
                continue
            try:
                with self._lock:
                    session = self._sessions.get(session_id)
                    if session is None:
                        continue
                    if stamp - float(session.get("updated_at") or 0.0) < PUSH_SESSION_TTL_SEC:
                        continue
                    self._drop_session_locked(session_id)
                    removed += 1
                    self._persist_locked()
            finally:
                session_lock.release()
        if sweep_orphans or removed > 0:
            self.sweep_orphaned_parts()
        return removed

    def cleanup_all(self) -> None:
        with self._lock:
            session_ids = list(self._sessions)
        for session_id in session_ids:
            session_lock = self._session_lock_for(session_id)
            with session_lock:
                with self._lock:
                    self._drop_session_locked(session_id)
        with self._lock:
            self._persist_locked()
            self._session_locks = {}
        self.sweep_orphaned_parts()

    def sweep_orphaned_parts(self) -> int:
        removed = 0
        with self._lock:
            active_parts = {
                str(Path(str(session.get("part_path") or "")).resolve())
                for session in self._sessions.values()
                if session.get("part_path")
            }
            persisted = self._load_manifest_locked()
            candidates: set[Path] = set()
            for item in persisted:
                part = Path(str(item.get("part_path") or ""))
                if part.name:
                    candidates.add(part)
                target = Path(str(item.get("target_dir") or ""))
                if target.is_dir():
                    candidates.update(target.glob(PUSH_PART_GLOB))
            for directory in self._iter_library_dirs_locked():
                if directory.is_dir():
                    candidates.update(directory.glob(PUSH_PART_GLOB))
            for part_path in candidates:
                try:
                    resolved = str(part_path.resolve())
                except OSError:
                    resolved = str(part_path)
                if resolved in active_parts:
                    continue
                try:
                    if part_path.is_file():
                        part_path.unlink()
                        removed += 1
                except OSError:
                    pass
            if not self._sessions:
                self._write_manifest_locked([])
        return removed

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
            self._persist_locked()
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
        return self.append_chunk_from_reader(
            session_id,
            client_id=client_id,
            offset=offset,
            content_length=len(data),
            reader=_BytesReader(data),
        )

    def append_chunk_from_reader(
        self,
        session_id: str,
        *,
        client_id: str,
        offset: int,
        content_length: int,
        reader: Any,
    ) -> dict[str, Any]:
        self.cleanup_expired(sweep_orphans=False)
        length = int(content_length)
        if length < 0 or length > MAX_PUSH_CHUNK_BYTES:
            raise LanPushError("单个分片过大。")
        session_lock = self._session_lock_for(session_id)
        with session_lock:
            with self._lock:
                session = self._require_session_locked(session_id, client_id)
                part_path = Path(str(session["part_path"]))
                current = part_path.stat().st_size if part_path.is_file() else 0
                if int(offset) != current:
                    raise LanPushConflict("上传偏移与已接收大小不一致，请按当前进度续传。", current)
                total = int(session["total_bytes"])
                if current + length > total:
                    raise LanPushError("分片超出声明的文件大小。")
            remaining = length
            try:
                with part_path.open("ab") as handle:
                    while remaining > 0:
                        chunk = reader.read(min(PUSH_RECV_BUFFER_BYTES, remaining))
                        if not chunk:
                            raise LanPushError("分片读取不完整。")
                        handle.write(chunk)
                        remaining -= len(chunk)
            except Exception:
                with self._lock:
                    if str(session_id) not in self._sessions:
                        self._unlink_part_file(part_path)
                        raise LanPushNotFound("推送会话不存在或已过期。") from None
                raise
            with self._lock:
                session = self._sessions.get(str(session_id or "").strip())
                if session is None or str(session.get("client_id") or "") != str(client_id or ""):
                    self._unlink_part_file(part_path)
                    raise LanPushNotFound("推送会话不存在或已过期。")
                uploaded = part_path.stat().st_size if part_path.is_file() else current + length
                session["updated_at"] = time.time()
                if time.monotonic() - self._last_manifest_flush_at >= PUSH_MANIFEST_FLUSH_SEC:
                    self._persist_locked()
                return {"ok": True, "uploaded_bytes": uploaded}

    def commit_session(self, session_id: str, *, client_id: str) -> dict[str, Any]:
        self.cleanup_expired()
        session_lock = self._session_lock_for(session_id)
        with session_lock:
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
                self._persist_locked()
                return payload

    def cancel_session(self, session_id: str, *, client_id: str) -> dict[str, Any]:
        self.cleanup_expired()
        session_lock = self._session_lock_for(session_id)
        with session_lock:
            with self._lock:
                self._require_session_locked(session_id, client_id)
                self._drop_session_locked(session_id)
                self._persist_locked()
        return {"ok": True, "session_id": session_id}

    def uploaded_bytes(self, session_id: str, *, client_id: str) -> int:
        with self._lock:
            session = self._require_session_locked(session_id, client_id)
            part_path = Path(str(session["part_path"]))
            return part_path.stat().st_size if part_path.is_file() else 0

    def _session_lock_for(self, session_id: str) -> threading.Lock:
        key = str(session_id or "").strip()
        with self._lock:
            lock = self._session_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._session_locks[key] = lock
            return lock

    def _unlink_part_file(self, part_path: Path) -> None:
        try:
            if part_path.is_file():
                part_path.unlink()
        except OSError:
            pass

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

    def _manifest_path(self) -> Path | None:
        if self._data_dir is None:
            return None
        return self._data_dir / "recorder" / "lan_push_sessions.json"

    def _persist_locked(self) -> None:
        self._write_manifest_locked(list(self._sessions.values()))

    def _write_manifest_locked(self, sessions: list[dict[str, Any]]) -> None:
        path = self._manifest_path()
        if path is None:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = [
            {
                "session_id": str(item.get("session_id") or ""),
                "part_path": str(item.get("part_path") or ""),
                "target_dir": str(item.get("target_dir") or ""),
                "updated_at": float(item.get("updated_at") or 0.0),
            }
            for item in sessions
        ]
        tmp_path = path.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_path, path)
        self._last_manifest_flush_at = time.monotonic()

    def _load_manifest_locked(self) -> list[dict[str, Any]]:
        path = self._manifest_path()
        if path is None or not path.is_file():
            return []
        try:
            raw = json.loads(path.read_text(encoding="utf-8") or "[]")
        except (OSError, ValueError):
            return []
        if not isinstance(raw, list):
            return []
        return [item for item in raw if isinstance(item, dict)]

    def _iter_library_dirs_locked(self) -> list[Path]:
        dirs = list(self._library_dirs)
        if self._list_library_dirs is not None:
            try:
                dirs.extend(Path(item) for item in self._list_library_dirs())
            except Exception:
                pass
        unique: list[Path] = []
        seen: set[str] = set()
        for item in dirs:
            key = str(item)
            if not key or key in seen:
                continue
            seen.add(key)
            unique.append(item)
        return unique


class _BytesReader:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._offset = 0

    def read(self, size: int) -> bytes:
        if size <= 0 or self._offset >= len(self._data):
            return b""
        end = min(len(self._data), self._offset + size)
        chunk = self._data[self._offset : end]
        self._offset = end
        return chunk
