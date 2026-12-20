from __future__ import annotations

import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import local_proxy.server as server_module
from local_proxy.assets import LIVE_THUMB_MIN_BYTES, AssetStore
from local_proxy.cookies import PlatformCookieStore
from local_proxy.recorder import RecorderManager


def _write_ts(ffmpeg: str, target: Path, duration_sec: int = 8, size: str = "1280x720") -> Path:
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
            f"testsrc=size={size}:rate=15:duration={duration_sec}",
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
            "-c:a",
            "aac",
            "-f",
            "mpegts",
            str(target),
        ],
        check=True,
        capture_output=True,
        timeout=30,
    )
    return target


def _write_mp3(ffmpeg: str, target: Path, duration_sec: int = 2) -> Path:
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
            str(target),
        ],
        check=True,
        capture_output=True,
        timeout=20,
    )
    return target


class LiveThumbnailTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._data_dir = Path(self._tmp.name)
        server_module.configure_data_dir(str(self._data_dir))
        self.ffmpeg = server_module.find_ffmpeg()
        self.ffprobe = server_module.find_ffprobe()
        self.store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

    def tearDown(self) -> None:
        self.store.stop_background_workers()
        server_module.RECORDER.stop_all(wait=True, timeout=3.0, shutdown=False)
        self._tmp.cleanup()

    def _begin(self, path: Path, container: str = "ts", *, start_worker: bool = False):
        if start_worker:
            return self.store.begin_writing_asset(
                room_id="room-live",
                platform="自定义直播源",
                anchor_name="主播",
                title="直播封面",
                file_path=path,
                container=container,
            )
        with patch.object(self.store, "schedule_writing_thumbnail"):
            return self.store.begin_writing_asset(
                room_id="room-live",
                platform="自定义直播源",
                anchor_name="主播",
                title="直播封面",
                file_path=path,
                container=container,
            )

    def test_writing_video_asset_gets_live_thumbnail_and_revision(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "live.ts")
        self.assertGreaterEqual(raw.stat().st_size, LIVE_THUMB_MIN_BYTES)
        writing = self._begin(raw)
        self.store._run_live_thumb_round()
        public = self.store.get_asset(writing.id)
        self.assertEqual("writing", public["status"])
        self.assertTrue(public["has_thumb"])
        self.assertIn("?v=", public["thumb_url"])
        self.assertTrue(Path(public["thumb_path"]).is_file())
        self.assertGreaterEqual(self.store.assets_revision(), 1)
        self.assertIn(writing.id, self.store._live_thumb_done)

    def test_audio_only_writing_assets_skip_thumbnail_extraction(self) -> None:
        raw = _write_mp3(self.ffmpeg, self._data_dir / "live.mp3")
        writing = self._begin(raw, container="mp3")
        with patch.object(self.store, "extract_thumbnail_live") as extract:
            self.store._run_live_thumb_round()
            extract.assert_not_called()
        public = self.store.get_asset(writing.id)
        self.assertFalse(public["has_thumb"])
        self.assertEqual("", public["thumb_url"])
        self.assertIsNone(self.store._live_thumb_thread)

        m4a = self._data_dir / "live.m4a"
        m4a.write_bytes(b"fake-m4a" * 40000)
        writing_m4a = self._begin(m4a, container="m4a")
        with patch.object(self.store, "extract_thumbnail_live") as extract:
            self.store._run_live_thumb_round()
            extract.assert_not_called()
        self.assertFalse(self.store.get_asset(writing_m4a.id)["has_thumb"])

    def test_small_writing_file_skips_ffmpeg_without_counting_failure(self) -> None:
        raw = self._data_dir / "tiny.ts"
        raw.write_bytes(b"tiny-ts" * 100)
        self.assertLess(raw.stat().st_size, LIVE_THUMB_MIN_BYTES)
        writing = self._begin(raw)
        with patch.object(self.store, "extract_thumbnail_live") as extract:
            self.store._run_live_thumb_round()
            extract.assert_not_called()
        self.assertNotIn(writing.id, self.store._live_thumb_backoff)
        self.assertFalse(self.store.get_asset(writing.id)["has_thumb"])
        self.assertEqual(0, self.store.assets_revision())

    def test_deleted_asset_mid_extraction_discards_result_and_cleans_orphan_jpg(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "gone.ts")
        writing = self._begin(raw)
        thumb = self.store._thumbs_dir / f"{writing.id}.jpg"

        def fake_extract(_source: Path, asset_id: str) -> Path:
            with self.store._lock:
                self.store._assets.pop(asset_id, None)
            self.store._thumbs_dir.mkdir(parents=True, exist_ok=True)
            thumb.write_bytes(b"jpeg-bytes")
            return thumb

        with patch.object(self.store, "extract_thumbnail_live", side_effect=fake_extract):
            launched = self.store._try_live_thumb(writing.id)
        self.assertTrue(launched)
        self.assertFalse(thumb.exists())
        self.assertEqual(0, self.store.assets_revision())
        self.assertNotIn(writing.id, self.store._live_thumb_done)

    def test_finalized_asset_mid_extraction_discards_live_result(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "done.ts")
        writing = self._begin(raw)
        thumb = self.store._thumbs_dir / f"{writing.id}.jpg"

        def fake_extract(_source: Path, asset_id: str) -> Path:
            with self.store._lock:
                asset = self.store._assets[asset_id]
                asset.status = "ready"
            self.store._thumbs_dir.mkdir(parents=True, exist_ok=True)
            thumb.write_bytes(b"live-jpeg")
            return thumb

        with patch.object(self.store, "extract_thumbnail_live", side_effect=fake_extract):
            launched = self.store._try_live_thumb(writing.id)
        self.assertTrue(launched)
        public = self.store.get_asset(writing.id)
        self.assertEqual("ready", public["status"])
        self.assertFalse(public["has_thumb"])
        self.assertEqual(0, self.store.assets_revision())
        self.assertTrue(thumb.is_file(), "finalized assets keep the jpg on disk")

    def test_finish_writing_asset_preserves_live_thumbnail_when_final_extract_fails(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "keep.ts")
        writing = self._begin(raw)
        self.store._run_live_thumb_round()
        live = self.store.get_asset(writing.id)
        self.assertTrue(live["has_thumb"])
        live_thumb = Path(live["thumb_path"])
        self.assertTrue(live_thumb.is_file())
        live_bytes = live_thumb.read_bytes()

        with patch.object(self.store, "extract_thumbnail", return_value=None):
            finished = self.store.finish_writing_asset(writing.id, [raw])
        self.assertEqual(1, len(finished))
        public = self.store.get_asset(writing.id)
        self.assertEqual("ready", public["status"])
        self.assertTrue(public["has_thumb"])
        self.assertEqual(str(live_thumb), public["thumb_path"])
        self.assertTrue(live_thumb.is_file())
        self.assertEqual(live_bytes, live_thumb.read_bytes())
        self.assertNotIn(writing.id, self.store._live_thumb_done)
        self.assertNotIn(writing.id, self.store._live_thumb_backoff)

    def test_finish_writing_asset_removes_thumb_when_empty_writing_asset_is_discarded(self) -> None:
        raw = self._data_dir / "empty.ts"
        raw.write_bytes(b"")
        writing = self._begin(raw)
        thumb = self.store._thumbs_dir / f"{writing.id}.jpg"
        self.store._thumbs_dir.mkdir(parents=True, exist_ok=True)
        thumb.write_bytes(b"orphan-cover")
        with self.store._lock:
            asset = self.store._assets[writing.id]
            asset.has_thumb = True
            asset.thumb_path = str(thumb)
            self.store._live_thumb_done.add(writing.id)
            self.store._live_thumb_backoff[writing.id] = (1, time.monotonic() + 30)

        finished = self.store.finish_writing_asset(writing.id, [])
        self.assertEqual([], finished)
        self.assertFalse(thumb.exists())
        self.assertNotIn(writing.id, self.store._live_thumb_done)
        self.assertNotIn(writing.id, self.store._live_thumb_backoff)
        with self.assertRaises(Exception):
            self.store.get_asset(writing.id)

    def test_snapshot_exposes_assets_revision_and_shutdown_stops_worker(self) -> None:
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            self.store,
            cookies,
            lambda *_args: None,
            lambda: self.ffmpeg,
            lambda _url: "自定义直播源",
        )
        raw = _write_ts(self.ffmpeg, self._data_dir / "snap.ts")
        writing = self._begin(raw)
        self.assertEqual(0, manager.snapshot()["assets_revision"])
        self.store._run_live_thumb_round()
        self.assertGreaterEqual(manager.snapshot()["assets_revision"], 1)
        self.assertTrue(self.store.get_asset(writing.id)["has_thumb"])
        manager.stop_all(wait=True, timeout=2.0, shutdown=True)
        self.assertTrue(self.store._live_thumb_stop.is_set())
        thread = self.store._live_thumb_thread
        if thread is not None:
            thread.join(timeout=2.0)
            self.assertFalse(thread.is_alive())

    def _split_session(self) -> tuple[Path, Path, Path]:
        session = self._data_dir / ".oba_session_split"
        session.mkdir()
        first = session / "anchor_000.ts"
        second = session / "anchor_001.ts"
        return session, first, second

    def test_split_recording_uses_later_segment_when_first_is_too_small(self) -> None:
        _session, first, second = self._split_session()
        first.write_bytes(b"tiny-segment" * 100)
        _write_ts(self.ffmpeg, second)
        self.assertLess(first.stat().st_size, LIVE_THUMB_MIN_BYTES)
        self.assertGreaterEqual(second.stat().st_size, LIVE_THUMB_MIN_BYTES)
        writing = self._begin(first)
        extracted_from: list[Path] = []
        original = self.store.extract_thumbnail_live

        def tracking_extract(source: Path, asset_id: str) -> Path | None:
            extracted_from.append(source)
            return original(source, asset_id)

        with patch.object(self.store, "extract_thumbnail_live", side_effect=tracking_extract):
            self.store._run_live_thumb_round()
        public = self.store.get_asset(writing.id)
        self.assertEqual([second], extracted_from)
        self.assertTrue(public["has_thumb"])
        self.assertIn("?v=", public["thumb_url"])
        self.assertNotIn(writing.id, self.store._live_thumb_backoff)

    def test_split_recording_falls_back_when_first_segment_extract_fails(self) -> None:
        _session, first, second = self._split_session()
        _write_ts(self.ffmpeg, first)
        _write_ts(self.ffmpeg, second)
        self.assertGreaterEqual(first.stat().st_size, LIVE_THUMB_MIN_BYTES)
        self.assertGreaterEqual(second.stat().st_size, LIVE_THUMB_MIN_BYTES)
        writing = self._begin(first)
        thumb = self.store._thumbs_dir / f"{writing.id}.jpg"
        extracted_from: list[Path] = []

        def fake_extract(source: Path, _asset_id: str) -> Path | None:
            extracted_from.append(source)
            if source == first:
                return None
            self.store._thumbs_dir.mkdir(parents=True, exist_ok=True)
            thumb.write_bytes(b"jpeg-from-001")
            return thumb

        with patch.object(self.store, "extract_thumbnail_live", side_effect=fake_extract):
            launched = self.store._try_live_thumb(writing.id)
        public = self.store.get_asset(writing.id)
        self.assertTrue(launched)
        self.assertEqual([first, second], extracted_from)
        self.assertTrue(public["has_thumb"])
        self.assertEqual(str(thumb), public["thumb_path"])
        self.assertNotIn(writing.id, self.store._live_thumb_backoff)

    def test_background_worker_publishes_cover_without_manual_round(self) -> None:
        raw = _write_ts(self.ffmpeg, self._data_dir / "bg.ts")
        writing = self._begin(raw, start_worker=True)
        deadline = time.time() + 8.0
        public = self.store.get_asset(writing.id)
        while time.time() < deadline and not public["has_thumb"]:
            time.sleep(0.2)
            public = self.store.get_asset(writing.id)
        self.assertTrue(public["has_thumb"])
        self.assertIn("?v=", public["thumb_url"])
        self.assertIsNotNone(self.store._live_thumb_thread)
        self.assertEqual("asset-live-thumbs", self.store._live_thumb_thread.name)
        self.assertTrue(self.store._live_thumb_thread.daemon)
