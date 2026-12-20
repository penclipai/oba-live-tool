from __future__ import annotations

import json
import subprocess
import tempfile
import threading
import time
import unittest
from http import HTTPStatus
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import urlopen

import local_proxy.server as server_module
from local_proxy.assets import AssetStore, current_preview_source, list_preview_sources
from local_proxy.preview import PreviewManager
from local_proxy.server import LocalProxyHandler


def _start_server():
    server = server_module.ThreadingHTTPServer(("127.0.0.1", 0), LocalProxyHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    return server, f"http://127.0.0.1:{port}"


def _write_mp3(ffmpeg: str, target: Path, duration_sec: int = 6) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:duration={duration_sec}",
            "-c:a",
            "libmp3lame",
            "-ab",
            "320k",
            str(target),
        ],
        check=True,
        capture_output=True,
        timeout=20,
    )
    return target


def _write_ts(ffmpeg: str, target: Path, duration_sec: int = 4, gop: int = 15) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"testsrc=size=320x180:rate=15:duration={duration_sec}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:duration={duration_sec}",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-g",
            str(gop),
            "-c:a",
            "aac",
            "-f",
            "mpegts",
            str(target),
        ],
        check=True,
        capture_output=True,
        timeout=20,
    )
    return target


def _write_container(
    ffmpeg: str,
    target: Path,
    container: str,
    duration_sec: int = 12,
    gop: int = 30,
) -> Path:
    fmt = {"ts": "mpegts", "flv": "flv", "mkv": "matroska", "mp4": "mp4"}[container]
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"testsrc=size=320x180:rate=15:duration={duration_sec}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:duration={duration_sec}",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-g",
            str(gop),
            "-c:a",
            "aac",
            "-f",
            fmt,
            str(target),
        ],
        check=True,
        capture_output=True,
        timeout=20,
    )
    return target


def _probe_stream_times(ffprobe: str, media_path: Path, stream: str) -> list[float]:
    probe = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-select_streams",
            stream,
            "-show_entries",
            "frame=pts_time",
            "-of",
            "csv=p=0",
            str(media_path),
        ],
        capture_output=True,
        text=True,
        timeout=8,
    )
    times: list[float] = []
    for line in (probe.stdout or "").splitlines():
        raw = line.split(",")[0].strip()
        if not raw:
            continue
        try:
            times.append(float(raw))
        except ValueError:
            continue
    return times


def _probe_format_start(ffprobe: str, media_path: Path) -> float:
    probe = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-show_entries",
            "format=start_time",
            "-of",
            "csv=p=0",
            str(media_path),
        ],
        capture_output=True,
        text=True,
        timeout=8,
    )
    try:
        return float((probe.stdout or "0").strip() or 0)
    except ValueError:
        return 0.0


def _read_preview_stream(resp, min_bytes: int, timeout_sec: float) -> bytes:
    deadline = time.monotonic() + timeout_sec
    data = b""
    while time.monotonic() < deadline and len(data) < min_bytes:
        try:
            chunk = resp.read(4096)
        except TimeoutError:
            if data:
                break
            continue
        if not chunk:
            break
        data += chunk
    return data


class PreviewPlaybackTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._data_dir = Path(self._tmp.name)
        server_module.configure_data_dir(str(self._data_dir))
        self.ffmpeg = server_module.find_ffmpeg()
        self.ffprobe = server_module.find_ffprobe()

    def tearDown(self) -> None:
        server_module.PREVIEW.stop_all()
        server_module.RECORDER.stop_all(wait=True, timeout=3.0, shutdown=False)
        self._tmp.cleanup()

    def test_list_preview_sources_prefers_latest_split_segment(self) -> None:
        session = self._data_dir / ".oba_session_abcd"
        session.mkdir()
        first = session / "anchor_000.ts"
        second = session / "anchor_001.ts"
        first.write_bytes(b"a" * 32)
        second.write_bytes(b"b" * 64)
        sources = list_preview_sources(str(first))
        self.assertEqual([first, second], sources)
        self.assertEqual(second, current_preview_source(str(first)))

    def test_writing_asset_exposes_preview_url_and_ready_keeps_media_url(self) -> None:
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        raw = _write_ts(self.ffmpeg, self._data_dir / "live.ts", duration_sec=2)
        writing = store.begin_writing_asset(
            room_id="room1",
            platform="自定义直播源",
            anchor_name="主播",
            title="直播",
            file_path=raw,
            container="ts",
        )
        public = store.get_asset(writing.id)
        self.assertEqual("", public["media_url"])
        self.assertEqual(f"/api/recorder/preview/{writing.id}", public["preview_url"])
        store.finish_writing_asset(writing.id, [raw])
        ready = store.get_asset(writing.id)
        self.assertEqual("ready", ready["status"])
        self.assertEqual(f"/api/recorder/media/{writing.id}", ready["media_url"])
        self.assertEqual("", ready["preview_url"])

    def test_preview_status_and_stream_growing_ts_then_cleanup(self) -> None:
        raw = self._data_dir / "growing.ts"
        complete = _write_ts(self.ffmpeg, self._data_dir / "complete.ts", duration_sec=4)
        payload = complete.read_bytes()
        raw.write_bytes(payload[: max(16 * 1024, len(payload) // 2)])

        store = server_module.ASSET_STORE
        asset = store.begin_writing_asset(
            room_id="room-preview",
            platform="自定义直播源",
            anchor_name="预览主播",
            title="边录边看",
            file_path=raw,
            container="ts",
        )

        proxy_srv, proxy_base = _start_server()
        writer_stop = threading.Event()

        def grow() -> None:
            offset = raw.stat().st_size
            with raw.open("ab") as fp:
                while offset < len(payload) and not writer_stop.is_set():
                    nxt = min(len(payload), offset + 4096)
                    fp.write(payload[offset:nxt])
                    fp.flush()
                    offset = nxt
                    time.sleep(0.05)

        writer = threading.Thread(target=grow, daemon=True)
        writer.start()
        try:
            with urlopen(f"{proxy_base}/api/recorder/preview/{asset.id}/status", timeout=5) as resp:
                status = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(status["playable"])
            self.assertEqual(asset.id, status["id"])
            self.assertGreater(float(status["duration_sec"]), 1.0)

            parsed = urlparse(proxy_base)
            conn = HTTPConnection(parsed.hostname, parsed.port, timeout=12)
            conn.request("GET", f"/api/recorder/preview/{asset.id}")
            resp = conn.getresponse()
            self.assertEqual(200, resp.status)
            self.assertEqual("video/mp4", resp.getheader("Content-Type"))
            chunks = []
            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                buf = resp.read(8192)
                if not buf:
                    break
                chunks.append(buf)
                if sum(len(item) for item in chunks) > 24 * 1024:
                    break
            preview_bytes = b"".join(chunks)
            self.assertGreater(len(preview_bytes), 1000)
            self.assertTrue(preview_bytes[4:8] == b"ftyp" or b"ftyp" in preview_bytes[:64])

            pids_during = server_module.PREVIEW.active_ffmpeg_pids()
            self.assertTrue(pids_during, "preview remux ffmpeg should be running")
            if conn.sock is not None:
                try:
                    conn.sock.shutdown(2)
                except OSError:
                    pass
            conn.close()
            with urlopen(f"{proxy_base}/api/recorder/preview/{asset.id}/stop", timeout=5) as stop_resp:
                self.assertEqual(HTTPStatus.OK, stop_resp.status)

            deadline = time.monotonic() + 6.0
            while time.monotonic() < deadline and server_module.PREVIEW.active_session_count() > 0:
                time.sleep(0.1)
            self.assertEqual(0, server_module.PREVIEW.active_session_count())
            self.assertEqual([], server_module.PREVIEW.active_ffmpeg_pids())

            recording_stat = raw.stat()
            self.assertGreater(recording_stat.st_size, 0)
        finally:
            writer_stop.set()
            writer.join(timeout=2)
            proxy_srv.shutdown()
            proxy_srv.server_close()

    def test_preview_does_not_mutate_recording_file(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "locked.ts", duration_sec=6)
        before = raw.read_bytes()
        store = server_module.ASSET_STORE
        asset = store.begin_writing_asset(
            room_id="room-safe",
            platform="自定义直播源",
            anchor_name="安全主播",
            title="只读预览",
            file_path=raw,
            container="ts",
        )
        manager = PreviewManager(lambda: store, lambda: self.ffmpeg, lambda: self.ffprobe)
        collected = bytearray()
        finished = threading.Event()

        def write_chunk(chunk: bytes) -> None:
            collected.extend(chunk)
            if len(collected) > 12 * 1024:
                manager.stop_asset(asset.id)

        def run_preview() -> None:
            try:
                manager.stream_preview(
                    asset.id,
                    write_chunk,
                    send_headers=lambda _mime: None,
                )
            finally:
                finished.set()

        worker = threading.Thread(target=run_preview, daemon=True)
        worker.start()
        self.assertTrue(finished.wait(timeout=12), "preview remux did not emit playable bytes in time")
        worker.join(timeout=2)
        self.assertGreater(len(collected), 500)
        self.assertEqual(before, raw.read_bytes())
        self.assertEqual(0, manager.active_session_count())

    def test_preview_rejects_ready_asset(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "done.ts", duration_sec=2)
        store = server_module.ASSET_STORE
        asset = store.begin_writing_asset(
            room_id="room-ready",
            platform="自定义直播源",
            anchor_name="完成主播",
            title="已完成",
            file_path=raw,
            container="ts",
        )
        store.finish_writing_asset(asset.id, [raw])
        proxy_srv, proxy_base = _start_server()
        try:
            parsed = urlparse(proxy_base)
            conn = HTTPConnection(parsed.hostname, parsed.port, timeout=5)
            conn.request("GET", f"/api/recorder/preview/{asset.id}")
            resp = conn.getresponse()
            self.assertEqual(409, resp.status)
            conn.close()
        finally:
            proxy_srv.shutdown()
            proxy_srv.server_close()

    def test_preview_seek_query_still_returns_fragmented_mp4(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "seek.ts", duration_sec=6)
        store = server_module.ASSET_STORE
        asset = store.begin_writing_asset(
            room_id="room-seek",
            platform="自定义直播源",
            anchor_name="定位主播",
            title="定位预览",
            file_path=raw,
            container="ts",
        )
        proxy_srv, proxy_base = _start_server()
        try:
            parsed = urlparse(proxy_base)
            conn = HTTPConnection(parsed.hostname, parsed.port, timeout=10)
            conn.request("GET", f"/api/recorder/preview/{asset.id}?t=1.5")
            resp = conn.getresponse()
            self.assertEqual(200, resp.status)
            deadline = time.monotonic() + 8.0
            data = b""
            while time.monotonic() < deadline and len(data) < 8 * 1024:
                chunk = resp.read(4096)
                if not chunk:
                    break
                data += chunk
            conn.close()
            self.assertGreater(len(data), 500)
            out = self._data_dir / "seek-preview.mp4"
            out.write_bytes(data)
            probe = subprocess.run(
                [self.ffprobe, "-v", "error", "-show_entries", "format=format_name", "-of", "csv=p=0", str(out)],
                capture_output=True,
                text=True,
                timeout=8,
            )
            self.assertEqual(0, probe.returncode, probe.stderr)
        finally:
            server_module.PREVIEW.stop_all()
            proxy_srv.shutdown()
            proxy_srv.server_close()

    def test_preview_seek_keeps_first_frames_continuous_and_tails_growth(self) -> None:
        complete = _write_ts(self.ffmpeg, self._data_dir / "seek-complete.ts", duration_sec=20, gop=30)
        payload = complete.read_bytes()
        raw = self._data_dir / "seek-growing.ts"
        initial = max(48 * 1024, len(payload) // 3)
        raw.write_bytes(payload[:initial])

        store = server_module.ASSET_STORE
        asset = store.begin_writing_asset(
            room_id="room-seek-gap",
            platform="自定义直播源",
            anchor_name="定位主播",
            title="定位时间戳",
            file_path=raw,
            container="ts",
        )
        proxy_srv, proxy_base = _start_server()
        writer_stop = threading.Event()

        def grow() -> None:
            offset = raw.stat().st_size
            with raw.open("ab") as fp:
                while offset < len(payload) and not writer_stop.is_set():
                    nxt = min(len(payload), offset + 2048)
                    fp.write(payload[offset:nxt])
                    fp.flush()
                    offset = nxt
                    time.sleep(0.05)

        writer = threading.Thread(target=grow, daemon=True)
        writer.start()
        try:
            command = server_module.PREVIEW._build_remux_command(self.ffmpeg, "ts", 5.0)
            self.assertIn("-avoid_negative_ts", command)
            self.assertEqual("disabled", command[command.index("-avoid_negative_ts") + 1])

            parsed = urlparse(proxy_base)
            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                with urlopen(f"{proxy_base}/api/recorder/preview/{asset.id}/status", timeout=5) as status_resp:
                    status = json.loads(status_resp.read().decode("utf-8"))
                if float(status.get("duration_sec") or 0) >= 6.0:
                    break
                time.sleep(0.1)

            conn = HTTPConnection(parsed.hostname, parsed.port, timeout=2)
            conn.request("GET", f"/api/recorder/preview/{asset.id}?t=5")
            resp = conn.getresponse()
            self.assertEqual(200, resp.status)
            first = _read_preview_stream(resp, 24 * 1024, 8.0)
            self.assertGreater(len(first), 8 * 1024)
            grown = first + _read_preview_stream(resp, 12 * 1024, 8.0)
            conn.close()
            server_module.PREVIEW.stop_all()
            self.assertGreater(
                len(grown),
                len(first),
                "preview stream should keep emitting newly appended recording data",
            )

            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                with urlopen(f"{proxy_base}/api/recorder/preview/{asset.id}/status", timeout=5) as status_resp:
                    status = json.loads(status_resp.read().decode("utf-8"))
                if float(status.get("duration_sec") or 0) >= 11.0:
                    break
                time.sleep(0.1)

            for start in (5, 10):
                conn = HTTPConnection(parsed.hostname, parsed.port, timeout=2)
                conn.request("GET", f"/api/recorder/preview/{asset.id}?t={start}")
                resp = conn.getresponse()
                self.assertEqual(200, resp.status)
                data = _read_preview_stream(resp, 48 * 1024, 10.0)
                conn.close()
                server_module.PREVIEW.stop_all()
                self.assertGreater(len(data), 8 * 1024)
                out = self._data_dir / f"seek-preview-t{start}.mp4"
                out.write_bytes(data)
                video_times = _probe_stream_times(self.ffprobe, out, "v:0")
                audio_times = _probe_stream_times(self.ffprobe, out, "a:0")
                self.assertGreaterEqual(len(video_times), 2, f"?t={start} did not emit two video frames")
                gap = video_times[1] - video_times[0]
                self.assertLess(
                    gap,
                    0.25,
                    f"?t={start} first video frame gap {gap:.3f}s should stay under 0.25s",
                )
                start_time = _probe_format_start(self.ffprobe, out)
                self.assertLess(abs(start_time), 0.25, f"?t={start} start_time {start_time} should be near 0")
                self.assertGreaterEqual(len(audio_times), 1, f"?t={start} missing audio frames")
                self.assertLess(
                    abs(audio_times[0] - video_times[0]),
                    0.35,
                    f"?t={start} audio/video start times drifted apart",
                )
        finally:
            writer_stop.set()
            writer.join(timeout=2)
            server_module.PREVIEW.stop_all()
            proxy_srv.shutdown()
            proxy_srv.server_close()

    def test_preview_seek_gap_stays_small_for_flv_and_mkv(self) -> None:
        proxy_srv, proxy_base = _start_server()
        parsed = urlparse(proxy_base)
        try:
            for container in ("flv", "mkv"):
                raw = _write_container(
                    self.ffmpeg,
                    self._data_dir / f"seek.{container}",
                    container,
                    duration_sec=20,
                    gop=30,
                )
                store = server_module.ASSET_STORE
                asset = store.begin_writing_asset(
                    room_id=f"room-seek-{container}",
                    platform="自定义直播源",
                    anchor_name="封装主播",
                    title=f"{container}定位",
                    file_path=raw,
                    container=container,
                )
                for start in (5, 10):
                    conn = HTTPConnection(parsed.hostname, parsed.port, timeout=2)
                    conn.request("GET", f"/api/recorder/preview/{asset.id}?t={start}")
                    resp = conn.getresponse()
                    self.assertEqual(200, resp.status, container)
                    data = _read_preview_stream(resp, 40 * 1024, 10.0)
                    conn.close()
                    server_module.PREVIEW.stop_all()
                    out = self._data_dir / f"seek-{container}-t{start}.mp4"
                    out.write_bytes(data)
                    video_times = _probe_stream_times(self.ffprobe, out, "v:0")
                    self.assertGreaterEqual(len(video_times), 2, f"{container} ?t={start}")
                    gap = video_times[1] - video_times[0]
                    self.assertLess(gap, 0.25, f"{container} ?t={start} gap {gap:.3f}s")
                store.finish_writing_asset(asset.id, [raw])
        finally:
            server_module.PREVIEW.stop_all()
            proxy_srv.shutdown()
            proxy_srv.server_close()

    def test_mp3_preview_honors_start_offset(self) -> None:
        raw = _write_mp3(self.ffmpeg, self._data_dir / "seek.mp3", duration_sec=6)
        store = server_module.ASSET_STORE
        asset = store.begin_writing_asset(
            room_id="room-mp3",
            platform="自定义直播源",
            anchor_name="音频主播",
            title="音频预览",
            file_path=raw,
            container="mp3",
        )
        proxy_srv, proxy_base = _start_server()
        try:
            parsed = urlparse(proxy_base)
            conn = HTTPConnection(parsed.hostname, parsed.port, timeout=10)
            conn.request("GET", f"/api/recorder/preview/{asset.id}?t=3")
            resp = conn.getresponse()
            self.assertEqual(200, resp.status)
            self.assertEqual("audio/mpeg", resp.getheader("Content-Type"))
            deadline = time.monotonic() + 8.0
            data = b""
            while time.monotonic() < deadline and len(data) < 80 * 1024:
                chunk = resp.read(4096)
                if not chunk:
                    break
                data += chunk
            conn.close()
            with urlopen(f"{proxy_base}/api/recorder/preview/{asset.id}/stop", timeout=5) as stop_resp:
                self.assertEqual(HTTPStatus.OK, stop_resp.status)
            self.assertGreater(len(data), 8 * 1024)
            out = self._data_dir / "seek-preview.mp3"
            out.write_bytes(data)
            probe = subprocess.run(
                [
                    self.ffprobe,
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "csv=p=0",
                    str(out),
                ],
                capture_output=True,
                text=True,
                timeout=8,
            )
            self.assertEqual(0, probe.returncode, probe.stderr)
            duration = float((probe.stdout or "0").strip() or 0)
            self.assertGreater(duration, 1.0)
            self.assertLess(duration, 4.5, "MP3 seek should skip the requested start offset")
        finally:
            server_module.PREVIEW.stop_all()
            proxy_srv.shutdown()
            proxy_srv.server_close()


if __name__ == "__main__":
    unittest.main()
