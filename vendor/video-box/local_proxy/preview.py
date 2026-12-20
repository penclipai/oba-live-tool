from __future__ import annotations

import os
import queue
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from local_proxy.assets import (
    AssetNotFoundError,
    AssetStore,
    _hidden_subprocess_kwargs,
    current_preview_source,
    list_preview_sources,
)

PREVIEW_CONTAINERS = {"ts", "flv", "mkv", "mp4", "mov", "webm", "mp3", "m4a"}
INPUT_FORMAT = {
    "ts": "mpegts",
    "flv": "flv",
    "mkv": "matroska",
    "mp4": "mp4",
    "mov": "mov",
    "webm": "webm",
    "mp3": "mp3",
    "m4a": "mp4",
}
MIN_PREVIEW_BYTES = 8 * 1024
WAIT_FOR_DATA_SEC = 20.0
MAX_PREVIEW_SESSIONS = 4
MAX_LAN_PREVIEW_SESSIONS = 2


def _open_shared_read(path: Path):
    """Open a recording file for concurrent read while FFmpeg still writes."""
    return path.open("rb")


@dataclass
class PreviewSession:
    session_id: str
    asset_id: str
    stop_event: threading.Event = field(default_factory=threading.Event)
    process: subprocess.Popen[bytes] | None = None
    started_at: float = field(default_factory=time.time)


class PreviewManager:
    def __init__(
        self,
        asset_store_fn: Callable[[], AssetStore],
        ffmpeg_finder: Callable[[], str],
        ffprobe_finder: Callable[[], str] | None = None,
        max_sessions: int = MAX_PREVIEW_SESSIONS,
    ) -> None:
        self._asset_store_fn = asset_store_fn
        self._ffmpeg_finder = ffmpeg_finder
        self._ffprobe_finder = ffprobe_finder
        self._max_sessions = max(1, int(max_sessions))
        self._lock = threading.Lock()
        self._sessions: dict[str, PreviewSession] = {}
        self._asset_sessions: dict[str, set[str]] = {}

    def active_session_count(self) -> int:
        with self._lock:
            return len(self._sessions)

    def active_ffmpeg_pids(self) -> list[int]:
        with self._lock:
            pids: list[int] = []
            for session in self._sessions.values():
                proc = session.process
                if proc is not None and proc.poll() is None and proc.pid:
                    pids.append(proc.pid)
            return pids

    def stop_asset(self, asset_id: str) -> None:
        with self._lock:
            session_ids = list(self._asset_sessions.get(asset_id, set()))
        for session_id in session_ids:
            self.stop_session(session_id)

    def stop_session(self, session_id: str) -> None:
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            return
        session.stop_event.set()
        self._terminate_process(session.process)

    def stop_all(self) -> None:
        with self._lock:
            session_ids = list(self._sessions)
        for session_id in session_ids:
            self.stop_session(session_id)

    def describe_asset(self, asset_id: str) -> dict[str, Any]:
        store = self._asset_store_fn()
        asset = store.get_asset(asset_id)
        status = str(asset.get("status") or "")
        file_path = str(asset.get("file_path") or "")
        sources = list_preview_sources(file_path)
        current = sources[-1] if sources else None
        size_bytes = 0
        if current is not None:
            try:
                size_bytes = current.stat().st_size
            except OSError:
                size_bytes = 0
        duration_sec = self._probe_duration(current) if current is not None and size_bytes > 0 else 0.0
        playable = status == "writing" and current is not None and size_bytes >= MIN_PREVIEW_BYTES
        container = str(asset.get("container") or (current.suffix.lstrip(".") if current else "")).lower()
        return {
            "ok": True,
            "id": asset_id,
            "status": status,
            "container": container,
            "playable": playable,
            "size_bytes": size_bytes,
            "duration_sec": duration_sec,
            "segment_index": max(0, len(sources) - 1),
            "segment_count": len(sources),
            "file_name": current.name if current is not None else "",
            "preview_url": f"/api/recorder/preview/{asset_id}" if status == "writing" else "",
        }

    def stream_preview(
        self,
        asset_id: str,
        write_chunk: Callable[[bytes], None],
        *,
        start_sec: float = 0.0,
        send_headers: Callable[[str], None],
        should_continue: Callable[[], bool] | None = None,
    ) -> None:
        store = self._asset_store_fn()
        asset = store.get_asset(asset_id)
        status = str(asset.get("status") or "")
        if status != "writing":
            raise RuntimeError("当前素材不在录制写入中，无法边录边看。")
        container = str(asset.get("container") or "ts").lower()
        if container not in PREVIEW_CONTAINERS:
            raise RuntimeError(f"暂不支持预览该录制格式：{container}")

        session = self._begin_session(asset_id)
        try:
            source = self._wait_for_source(asset_id, session)
            if source is None:
                raise RuntimeError("录制文件尚未写出可预览数据。")
            mime = "audio/mpeg" if container == "mp3" else "video/mp4"
            send_headers(mime)
            if container == "mp3" and start_sec <= 0.05:
                self._stream_passthrough(asset_id, session, write_chunk, should_continue)
                return
            self._stream_remux(asset_id, session, container, start_sec, write_chunk, should_continue)
        finally:
            self._end_session(session.session_id)

    def _begin_session(self, asset_id: str) -> PreviewSession:
        self.stop_asset(asset_id)
        with self._lock:
            if len(self._sessions) >= self._max_sessions:
                oldest_id = min(self._sessions, key=lambda sid: self._sessions[sid].started_at)
            else:
                oldest_id = ""
        if oldest_id:
            self.stop_session(oldest_id)
        session = PreviewSession(session_id=os.urandom(8).hex(), asset_id=asset_id)
        with self._lock:
            self._sessions[session.session_id] = session
            self._asset_sessions.setdefault(asset_id, set()).add(session.session_id)
        return session

    def _end_session(self, session_id: str) -> None:
        with self._lock:
            session = self._sessions.pop(session_id, None)
            if session is None:
                return
            owned = self._asset_sessions.get(session.asset_id)
            if owned is not None:
                owned.discard(session_id)
                if not owned:
                    self._asset_sessions.pop(session.asset_id, None)
        if session is not None:
            session.stop_event.set()
            self._terminate_process(session.process)

    def _wait_for_source(self, asset_id: str, session: PreviewSession) -> Path | None:
        deadline = time.monotonic() + WAIT_FOR_DATA_SEC
        while not session.stop_event.is_set() and time.monotonic() < deadline:
            source = self._current_source_for_asset(asset_id)
            if source is not None:
                try:
                    if source.stat().st_size >= MIN_PREVIEW_BYTES:
                        return source
                except OSError:
                    pass
            if not self._asset_is_writing(asset_id):
                source = self._current_source_for_asset(asset_id)
                if source is not None:
                    try:
                        if source.stat().st_size > 0:
                            return source
                    except OSError:
                        return None
                return None
            time.sleep(0.15)
        return self._current_source_for_asset(asset_id)

    def _asset_snapshot(self, asset_id: str) -> dict[str, Any]:
        return self._asset_store_fn().get_asset(asset_id)

    def _asset_is_writing(self, asset_id: str) -> bool:
        try:
            return str(self._asset_snapshot(asset_id).get("status") or "") == "writing"
        except AssetNotFoundError:
            return False

    def _current_source_for_asset(self, asset_id: str) -> Path | None:
        try:
            asset = self._asset_snapshot(asset_id)
        except AssetNotFoundError:
            return None
        return current_preview_source(str(asset.get("file_path") or ""))

    def _stream_passthrough(
        self,
        asset_id: str,
        session: PreviewSession,
        write_chunk: Callable[[bytes], None],
        should_continue: Callable[[], bool] | None = None,
    ) -> None:
        offset = 0
        current_path: Path | None = None
        handle = None
        try:
            while not session.stop_event.is_set():
                if should_continue is not None and not should_continue():
                    break
                source = self._current_source_for_asset(asset_id)
                if source is None:
                    if not self._asset_is_writing(asset_id):
                        break
                    time.sleep(0.15)
                    continue
                if current_path is not None and current_path != source:
                    # Segment handoff: end this stream so the player can reopen
                    # the new current file without mixing container headers.
                    break
                if current_path != source:
                    if handle is not None:
                        handle.close()
                    handle = _open_shared_read(source)
                    current_path = source
                    offset = 0
                assert handle is not None
                handle.seek(offset)
                chunk = handle.read(65536)
                if chunk:
                    write_chunk(chunk)
                    offset += len(chunk)
                    continue
                if not self._asset_is_writing(asset_id):
                    latest = self._current_source_for_asset(asset_id)
                    if latest == current_path:
                        break
                time.sleep(0.12)
        finally:
            if handle is not None:
                handle.close()

    def _stream_remux(
        self,
        asset_id: str,
        session: PreviewSession,
        container: str,
        start_sec: float,
        write_chunk: Callable[[bytes], None],
        should_continue: Callable[[], bool] | None = None,
    ) -> None:
        ffmpeg = self._ffmpeg_finder()
        command = self._build_remux_command(ffmpeg, container, start_sec)
        proc = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **_hidden_subprocess_kwargs(),
        )
        session.process = proc
        feeder = threading.Thread(
            target=self._feed_source,
            args=(asset_id, session, proc),
            name=f"preview-feed-{asset_id}",
            daemon=True,
        )
        feeder.start()
        assert proc.stdout is not None
        stdout_queue: queue.Queue[bytes | None] = queue.Queue()

        def read_stdout() -> None:
            try:
                while not session.stop_event.is_set():
                    chunk = proc.stdout.read(16384) if proc.stdout is not None else b""
                    if not chunk:
                        break
                    stdout_queue.put(chunk)
            finally:
                stdout_queue.put(None)

        reader = threading.Thread(
            target=read_stdout,
            name=f"preview-read-{asset_id}",
            daemon=True,
        )
        reader.start()
        try:
            while not session.stop_event.is_set():
                if should_continue is not None and not should_continue():
                    break
                try:
                    chunk = stdout_queue.get(timeout=0.2)
                except queue.Empty:
                    if proc.poll() is not None and stdout_queue.empty():
                        break
                    continue
                if chunk is None:
                    break
                write_chunk(chunk)
        finally:
            session.stop_event.set()
            self._terminate_process(proc)
            feeder.join(timeout=1.5)
            reader.join(timeout=1.5)
            for pipe in (proc.stdin, proc.stdout, proc.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except (OSError, ValueError):
                        pass

    def _feed_source(
        self,
        asset_id: str,
        session: PreviewSession,
        proc: subprocess.Popen[bytes],
    ) -> None:
        offset = 0
        current_path: Path | None = None
        handle = None
        try:
            while not session.stop_event.is_set() and proc.poll() is None:
                source = self._current_source_for_asset(asset_id)
                if source is None:
                    if not self._asset_is_writing(asset_id):
                        break
                    time.sleep(0.12)
                    continue
                if current_path is not None and current_path != source:
                    break
                if current_path != source:
                    try:
                        handle = _open_shared_read(source)
                    except OSError:
                        time.sleep(0.12)
                        continue
                    current_path = source
                    offset = 0
                assert handle is not None
                try:
                    handle.seek(offset)
                    chunk = handle.read(65536)
                except OSError:
                    time.sleep(0.12)
                    continue
                if chunk:
                    if proc.stdin is None:
                        break
                    try:
                        proc.stdin.write(chunk)
                        proc.stdin.flush()
                    except (BrokenPipeError, OSError, ValueError):
                        break
                    offset += len(chunk)
                    continue
                writing = self._asset_is_writing(asset_id)
                latest = self._current_source_for_asset(asset_id)
                if latest is not None and latest != current_path:
                    continue
                if not writing:
                    break
                time.sleep(0.12)
        finally:
            if handle is not None:
                try:
                    handle.close()
                except OSError:
                    pass
            if proc.stdin is not None:
                try:
                    proc.stdin.close()
                except (OSError, ValueError):
                    pass

    def _build_remux_command(self, ffmpeg: str, container: str, start_sec: float) -> list[str]:
        input_fmt = INPUT_FORMAT.get(container, container)
        command = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-fflags",
            "+genpts",
            "-analyzeduration",
            "500000",
            "-probesize",
            "500000",
            "-f",
            input_fmt,
            "-i",
            "pipe:0",
        ]
        if start_sec > 0.05:
            command.extend(["-ss", f"{start_sec:.3f}"])
        command.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy"])
        if container == "ts":
            command.extend(["-bsf:a", "aac_adtstoasc"])
        if container == "mp3":
            command.extend(["-flush_packets", "1", "-f", "mp3", "pipe:1"])
            return command
        command.extend(
            [
                "-avoid_negative_ts",
                "disabled",
                "-movflags",
                "frag_keyframe+empty_moov+default_base_moof",
                "-flush_packets",
                "1",
                "-f",
                "mp4",
                "pipe:1",
            ]
        )
        return command

    def _probe_duration(self, path: Path | None) -> float:
        if path is None or self._ffprobe_finder is None:
            return 0.0
        try:
            ffprobe = self._ffprobe_finder()
        except Exception:
            return 0.0
        try:
            proc = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "csv=p=0",
                    str(path),
                ],
                capture_output=True,
                text=True,
                timeout=2.5,
                **_hidden_subprocess_kwargs(),
            )
        except (OSError, subprocess.TimeoutExpired):
            return 0.0
        try:
            value = float((proc.stdout or "").strip() or 0.0)
        except ValueError:
            return 0.0
        return max(0.0, round(value, 2)) if value == value else 0.0

    @staticmethod
    def _terminate_process(proc: subprocess.Popen[bytes] | None) -> None:
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.terminate()
            proc.wait(timeout=1.2)
            return
        except (OSError, subprocess.TimeoutExpired):
            pass
        try:
            proc.kill()
            proc.wait(timeout=1.0)
        except (OSError, subprocess.TimeoutExpired):
            pass
