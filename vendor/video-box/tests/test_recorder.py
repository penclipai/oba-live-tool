from __future__ import annotations

import asyncio
import json
import subprocess
import tempfile
import threading
import time
import unittest
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import local_proxy.server as server_module
from local_proxy.assets import AssetBusyError, AssetStore
from local_proxy.cookies import PlatformCookieStore
from local_proxy.notifier import PushPlusNotifier, is_in_quiet_hours, mask_token, render_template_safe
from local_proxy.recorder import RecorderManager
from local_proxy.server import LocalProxyHandler, ProxySettings
import datetime
import os


def _post_json(url: str, payload: dict[str, object]) -> dict[str, object]:
    req = Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    with urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _get_json(url: str) -> dict[str, object]:
    with urlopen(url, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _start_server() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), LocalProxyHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    return server, f"http://127.0.0.1:{port}"


def _build_flv_bytes(ffmpeg: str, duration_sec: int = 3) -> bytes:
    proc = subprocess.run(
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
            "15",
            "-c:a",
            "aac",
            "-f",
            "flv",
            "pipe:1",
        ],
        capture_output=True,
        timeout=20,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError(f"Failed to generate FLV fixture: {proc.stderr.decode('utf-8', 'ignore')}")
    return proc.stdout


class _ContinuousFlvHandler(BaseHTTPRequestHandler):
    flv_payload: bytes = b""
    stop_signal: threading.Event = threading.Event()

    def log_message(self, format: str, *args: object) -> None:
        return

    def do_GET(self) -> None:
        if not self.path.startswith("/fixture.flv"):
            self.send_response(HTTPStatus.NOT_FOUND)
            self.end_headers()
            return
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "video/x-flv")
        self.end_headers()
        header_len = 13
        body = self.flv_payload[header_len:] if len(self.flv_payload) > header_len else self.flv_payload
        try:
            self.wfile.write(self.flv_payload)
            self.wfile.flush()
            while not self.stop_signal.is_set():
                time.sleep(0.15)
                if not body:
                    break
                self.wfile.write(body[:16384])
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return


def _build_mp4_file(ffmpeg: str, target: Path, duration_sec: int = 2) -> Path:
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
            f"testsrc=size=160x90:rate=10:duration={duration_sec}",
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
            "mp4",
            str(target),
        ],
        check=True,
        capture_output=True,
        timeout=20,
    )
    return target


class RecorderInvariantTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._data_dir = Path(self._tmp.name)
        server_module.configure_data_dir(str(self._data_dir))
        self.ffmpeg = server_module.find_ffmpeg()
        self.ffprobe = server_module.find_ffprobe()
        self.flv_bytes = _build_flv_bytes(self.ffmpeg, duration_sec=3)

    def tearDown(self) -> None:
        server_module.RECORDER.stop_all(wait=True, timeout=3.0, shutdown=False)
        self._tmp.cleanup()

    def _start_flv_fixture(self) -> tuple[ThreadingHTTPServer, str, threading.Event]:
        stop_ev = threading.Event()

        class FixtureHandler(_ContinuousFlvHandler):
            flv_payload = self.flv_bytes
            stop_signal = stop_ev

        srv = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv, f"http://127.0.0.1:{srv.server_address[1]}/fixture.flv", stop_ev

    def test_no_duplicate_writer_single_flight_fence(self) -> None:
        fixture_srv, fixture_url, stop_ev = self._start_flv_fixture()
        resolve_started = threading.Event()
        release_resolve = threading.Event()
        resolve_calls = 0
        try:
            cookies = PlatformCookieStore(self._data_dir / "config")
            assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

            def slow_resolver(url: str, quality: str, cookie: str, proxy: str) -> object:
                nonlocal resolve_calls
                resolve_calls += 1
                resolve_started.set()
                release_resolve.wait(timeout=3)
                return server_module.ResolveResult(
                    ok=True,
                    platform="自定义直播源",
                    is_live=True,
                    anchor_name="单实例测试",
                    selected_url=fixture_url,
                    selected_type="flv",
                    flv_url=fixture_url,
                )

            manager = RecorderManager(
                self._data_dir,
                assets,
                cookies,
                slow_resolver,
                lambda: self.ffmpeg,
                lambda _u: "自定义直播源",
            )
            add_res = manager.add_tasks([{"room_url": fixture_url, "monitor_enabled": False}])
            task_id = add_res["snapshot"]["tasks"][0]["id"]

            results: list[bool] = []
            t1 = threading.Thread(target=lambda: results.append(manager.start_task_capture(task_id, wait_resolve=True)))
            t2 = threading.Thread(target=lambda: results.append(manager.start_task_capture(task_id, wait_resolve=True)))
            t1.start()
            self.assertTrue(resolve_started.wait(timeout=2))
            t2.start()
            t2.join(timeout=2)
            release_resolve.set()
            t1.join(timeout=5)

            self.assertEqual(1, resolve_calls)
            self.assertEqual(1, manager.active_recording_count())
            self.assertEqual(1, results.count(True))
            self.assertEqual(1, results.count(False))
            manager.stop_all(wait=True, timeout=3.0, shutdown=True)
        finally:
            stop_ev.set()
            fixture_srv.shutdown()
            fixture_srv.server_close()

    def test_no_data_loss_on_remux_failure_preserves_raw_ts(self) -> None:
        raw_ts = self._data_dir / "sample.ts"
        raw_ts.write_bytes(b"ts")
        subprocess.run(
            [
                self.ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=160x90:rate=10:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-c:a",
                "aac",
                "-f",
                "mpegts",
                str(raw_ts),
            ],
            check=True,
            capture_output=True,
            timeout=20,
        )

        bad_ffmpeg = self._data_dir / "bad_ffmpeg.bat"
        bad_ffmpeg.write_text("@echo remux boom 1>&2\r\n@exit /b 1\r\n", encoding="utf-8")

        assets = AssetStore(self._data_dir, lambda: str(bad_ffmpeg), lambda: self.ffprobe)
        asset = assets.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="主播甲",
            title="标题",
            file_path=raw_ts,
            container="ts",
        )
        assets.finish_writing_asset(asset.id, [raw_ts])

        with self.assertRaises(RuntimeError):
            assets.remux_asset_to_mp4(asset.id, delete_raw=True)

        self.assertTrue(raw_ts.is_file(), "Raw TS file must survive remux failure")
        self.assertFalse(raw_ts.with_suffix(".mp4.part").exists(), "Orphan .part must be deleted")
        self.assertFalse(raw_ts.with_suffix(".mp4").exists())
        loaded = assets.get_asset(asset.id)
        self.assertEqual("ready", loaded["status"])
        self.assertEqual(str(raw_ts), loaded["file_path"])
        self.assertTrue(loaded["post_error"])

    def test_no_delete_while_busy_and_atomic_startup_reconcile(self) -> None:
        sample_mp4 = self._data_dir / "busy.mp4"
        subprocess.run(
            [
                self.ffmpeg,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=160x90:rate=10:duration=2",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-f",
                "mp4",
                str(sample_mp4),
            ],
            check=True,
            capture_output=True,
            timeout=20,
        )
        orphan_part = self._data_dir / "interrupted.mp4.part"
        orphan_part.write_bytes(b"half-written")

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        writing = assets.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="主播乙",
            title="",
            file_path=sample_mp4,
            container="mp4",
        )

        with self.assertRaises(AssetBusyError):
            assets.delete_asset(writing.id, permanent=True)

        fresh_store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cleaned = fresh_store.reconcile_on_startup([self._data_dir])
        self.assertGreaterEqual(cleaned, 1)
        self.assertFalse(orphan_part.exists())
        recovered = fresh_store.get_asset(writing.id)
        self.assertEqual("ready", recovered["status"])
        self.assertGreater(recovered["duration_sec"], 0.0)

        deleted = fresh_store.delete_asset(writing.id, permanent=True)
        self.assertTrue(deleted["ok"])
        self.assertFalse(sample_mp4.exists())

    def test_disk_guard_blocks_start_and_stops_active_capture(self) -> None:
        fixture_srv, fixture_url, stop_ev = self._start_flv_fixture()
        try:
            free_space = {"bytes": 20 * 1024 * 1024 * 1024}

            def mock_usage(_path: Path) -> SimpleNamespace:
                return SimpleNamespace(total=100 * 1024**3, used=80 * 1024**3, free=free_space["bytes"])

            cookies = PlatformCookieStore(self._data_dir / "config")
            assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
            manager = RecorderManager(
                self._data_dir,
                assets,
                cookies,
                lambda url, _q, _c, _p: server_module.ResolveResult(
                    ok=True,
                    platform="自定义直播源",
                    is_live=True,
                    anchor_name="磁盘保护测试",
                    selected_url=fixture_url,
                    selected_type="flv",
                    flv_url=fixture_url,
                ),
                lambda: self.ffmpeg,
                lambda _u: "自定义直播源",
                disk_usage_fn=mock_usage,
            )
            manager.update_settings({"min_free_gb": 5.0, "auto_remux_mp4": False})
            room = manager.add_tasks([{"room_url": fixture_url, "monitor_enabled": False}])["snapshot"]["tasks"][0]

            self.assertTrue(manager.start_task_capture(room["id"], wait_resolve=True))
            time.sleep(1.5)
            free_space["bytes"] = 512 * 1024 * 1024

            deadline = time.monotonic() + 8.0
            while manager.active_recording_count() > 0 and time.monotonic() < deadline:
                time.sleep(0.2)
            self.assertEqual(0, manager.active_recording_count(), "Disk guard must stop active writer")

            self.assertFalse(manager.start_task_capture(room["id"], wait_resolve=True))
            snap = manager.snapshot()
            self.assertTrue(snap["disk"]["disk_low"])
            self.assertEqual("disk_low", snap["tasks"][0]["error_code"])
            self.assertTrue(any(ev["kind"] == "disk_low" for ev in snap["events"]))
        finally:
            stop_ev.set()
            fixture_srv.shutdown()
            fixture_srv.server_close()

    def test_full_http_e2e_capture_remux_trim_concat_range_subtitles_and_cookies(self) -> None:
        fixture_srv, fixture_url, stop_ev = self._start_flv_fixture()
        proxy_srv, proxy_base = _start_server()
        try:
            _post_json(
                f"{proxy_base}/api/recorder/settings",
                {
                    "format": "ts",
                    "auto_remux_mp4": True,
                    "delete_raw_after_remux": True,
                    "generate_subtitles": True,
                    "folder_by_platform": False,
                    "folder_by_author": False,
                },
            )
            add_res = _post_json(
                f"{proxy_base}/api/recorder/tasks/add",
                {"items": [{"room_url": fixture_url, "custom_name": "测试主播", "monitor_enabled": False}]},
            )
            task_id = add_res["snapshot"]["tasks"][0]["id"]

            _post_json(f"{proxy_base}/api/recorder/tasks/control", {"id": task_id, "action": "start"})
            time.sleep(3.0)

            snap = _get_json(f"{proxy_base}/api/recorder/status")
            self.assertEqual(1, snap["active_recordings"])
            recording_task = snap["tasks"][0]
            self.assertEqual("recording", recording_task["state"])
            active_asset_id = recording_task["active_asset_id"]
            self.assertTrue(active_asset_id)

            req = Request(
                f"{proxy_base}/api/recorder/assets/delete",
                data=json.dumps({"id": active_asset_id, "mode": "permanent"}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with self.assertRaises(HTTPError) as busy_err:
                urlopen(req, timeout=5)
            self.assertEqual(HTTPStatus.CONFLICT, busy_err.exception.status)
            busy_err.exception.close()

            _post_json(f"{proxy_base}/api/recorder/tasks/control", {"id": task_id, "action": "stop"})
            deadline = time.monotonic() + 20.0
            ready_asset = None
            while time.monotonic() < deadline:
                assets_res = _get_json(f"{proxy_base}/api/recorder/assets")
                found = assets_res.get("assets", [])
                if found and found[0]["status"] == "ready" and found[0]["container"] == "mp4" and not found[0]["raw_path"]:
                    ready_asset = found[0]
                    break
                time.sleep(0.25)

            self.assertIsNotNone(ready_asset, "Auto TS->MP4 remux must publish MP4 and remove raw TS")
            assert ready_asset is not None
            mp4_path = Path(ready_asset["file_path"])
            self.assertTrue(mp4_path.is_file())
            self.assertFalse(mp4_path.with_suffix(".ts").exists())
            self.assertTrue(ready_asset["has_thumb"])

            with urlopen(f"{proxy_base}{ready_asset['thumb_url']}", timeout=5) as thumb_resp:
                thumb_bytes = thumb_resp.read()
                self.assertEqual(HTTPStatus.OK, thumb_resp.status)
                self.assertGreater(len(thumb_bytes), 100)

            range_req = Request(
                f"{proxy_base}{ready_asset['media_url']}",
                headers={"Range": "bytes=0-1023"},
            )
            with urlopen(range_req, timeout=5) as range_resp:
                self.assertEqual(HTTPStatus.PARTIAL_CONTENT, range_resp.status)
                self.assertTrue(range_resp.headers.get("Content-Range", "").startswith("bytes 0-1023/"))
                self.assertEqual(1024, len(range_resp.read()))

            subs = _get_json(f"{proxy_base}/api/recorder/assets/{ready_asset['id']}/subtitles")
            self.assertTrue(subs["ok"])
            self.assertGreaterEqual(len(subs["cues"]), 1)

            trim_res = _post_json(
                f"{proxy_base}/api/recorder/assets/trim",
                {
                    "id": ready_asset["id"],
                    "start_sec": 0.0,
                    "end_sec": 1.2,
                    "title": "高光片段",
                    "tags": ["高光"],
                },
            )
            clip = trim_res["asset"]
            self.assertEqual("ready", clip["status"])
            self.assertEqual(ready_asset["id"], clip["parent_asset_id"])
            self.assertTrue(Path(clip["file_path"]).is_file())

            concat_res = _post_json(
                f"{proxy_base}/api/recorder/assets/concat",
                {"ids": [ready_asset["id"], clip["id"]], "title": "合并成片"},
            )
            merged = concat_res["asset"]
            self.assertEqual("ready", merged["status"])
            self.assertTrue(Path(merged["file_path"]).is_file())

            spoofed = Request(f"{proxy_base}/api/recorder/status", headers={"Host": "192.168.1.99:5000"})
            with self.assertRaises(HTTPError) as forbidden:
                urlopen(spoofed, timeout=5)
            self.assertEqual(HTTPStatus.FORBIDDEN, forbidden.exception.status)
            forbidden.exception.close()

            cookie_res = _post_json(
                f"{proxy_base}/api/recorder/cookies",
                {"updates": {"抖音直播": "ttwid=SHARED_TEST_COOKIE"}},
            )
            self.assertTrue(cookie_res["shared_cookies"]["抖音直播"])
            captured_cookies: list[str] = []
            original_resolver = server_module.PLATFORM_RESOLVERS[0]
            patched_resolver = server_module.PlatformResolver(
                original_resolver.name,
                original_resolver.patterns,
                lambda s, _p, _sp, _st: self._capture_cookie_async(s, captured_cookies),
            )
            original_list = server_module.PLATFORM_RESOLVERS
            original_loader = server_module.load_recorder_modules
            server_module.load_recorder_modules = lambda: (SimpleNamespace(), SimpleNamespace(), SimpleNamespace(handle_proxy_addr=lambda _x: None))
            server_module.PLATFORM_RESOLVERS = (patched_resolver,) + original_list[1:]
            try:
                asyncio.run(
                    server_module.resolve_platform_stream_async(
                        ProxySettings(room_url="https://live.douyin.com/123456", cookie="")
                    )
                )
                self.assertEqual(["ttwid=SHARED_TEST_COOKIE"], captured_cookies)
            finally:
                server_module.PLATFORM_RESOLVERS = original_list
                server_module.load_recorder_modules = original_loader
        finally:
            stop_ev.set()
            proxy_srv.shutdown()
            proxy_srv.server_close()
            fixture_srv.shutdown()
            fixture_srv.server_close()

    @staticmethod
    async def _capture_cookie_async(settings: ProxySettings, out: list[str]) -> dict[str, object]:
        out.append(settings.cookie)
        return {"is_live": False, "anchor_name": "test"}

    def test_directory_lifecycle_incremental_scan_and_offline_safety(self) -> None:
        external_dir = self._data_dir / "external_vault"
        nested_dir = external_dir / "抖音直播" / "主播小王"
        sample_a = _build_mp4_file(self.ffmpeg, nested_dir / "clip_a.mp4", duration_sec=2)

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        with self.assertRaises(ValueError):
            assets.add_directory(str(self._data_dir / "recordings"))

        add_res = assets.add_directory(str(external_dir), name="外置素材盘", auto_scan=True)
        dir_id = add_res["directory"]["id"]
        self.assertEqual(1, add_res["scan"]["added"])
        self.assertEqual("外置素材盘", add_res["directory"]["name"])

        with self.assertRaises(ValueError):
            assets.add_directory(str(nested_dir))

        rescan_unchanged = assets.scan_directories(directory_id=dir_id)
        self.assertEqual(0, rescan_unchanged["scan"]["added"])
        self.assertEqual(0, rescan_unchanged["scan"]["updated"])
        self.assertEqual(1, rescan_unchanged["scan"]["unchanged"])

        _build_mp4_file(self.ffmpeg, external_dir / "clip_b.mp4", duration_sec=1)
        rescan_added = assets.scan_directories(directory_id=dir_id)
        self.assertEqual(1, rescan_added["scan"]["added"])
        self.assertEqual(1, rescan_added["scan"]["unchanged"])

        renamed_dir = assets.update_directory(dir_id, name="主归档盘")
        self.assertEqual("主归档盘", renamed_dir["directory"]["name"])

        # Offline directory must not be pruned when temporarily unreachable
        offline_dir = self._data_dir / "usb_drive"
        offline_clip = _build_mp4_file(self.ffmpeg, offline_dir / "usb.mp4", duration_sec=1)
        usb_id = assets.add_directory(str(offline_dir), name="移动硬盘")["directory"]["id"]
        offline_clip.unlink()
        offline_dir.rmdir()
        offline_scan = assets.scan_directories(directory_id=usb_id)
        self.assertEqual(1, offline_scan["scan"]["offline_directories"])
        self.assertEqual(0, offline_scan["scan"]["removed"])
        listed_usb = assets.list_assets(directory_id=usb_id)
        self.assertEqual(1, len(listed_usb))

        # Removing directory drops index records only and preserves disk files
        assets.remove_directory(dir_id)
        self.assertTrue(sample_a.is_file())
        self.assertEqual(0, len(assets.list_assets(directory_id=dir_id)))

        with self.assertRaises(ValueError):
            assets.remove_directory("default")

    def test_max_concurrent_tasks_clamps_up_to_64(self) -> None:
        cookies = PlatformCookieStore(self._data_dir / "config")
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda _u, _q, _c, _p: None,
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        snap64 = manager.update_settings({"max_concurrent_tasks": 64})
        self.assertEqual(64, snap64["settings"]["max_concurrent_tasks"])
        snap_high = manager.update_settings({"max_concurrent_tasks": 99})
        self.assertEqual(64, snap_high["settings"]["max_concurrent_tasks"])
        snap_low = manager.update_settings({"max_concurrent_tasks": 0})
        self.assertEqual(1, snap_low["settings"]["max_concurrent_tasks"])

    def test_subfolder_move_rename_import_thumb_prune_and_busy_guards(self) -> None:
        proxy_srv, proxy_base = _start_server()
        try:
            default_save = self._data_dir / "recordings"
            default_save.mkdir(parents=True, exist_ok=True)
            external_src = self._data_dir / "desktop_drop" / "intro.mp4"
            _build_mp4_file(self.ffmpeg, external_src, duration_sec=2)

            sub_res = _post_json(
                f"{proxy_base}/api/recorder/folders/create",
                {"parent_path": str(default_save), "name": "高光合集"},
            )
            sub_path = Path(sub_res["folder_path"])
            self.assertTrue(sub_path.is_dir())

            imp_res = _post_json(
                f"{proxy_base}/api/recorder/assets/import",
                {"files": [str(external_src)], "target_dir": str(sub_path)},
            )
            self.assertEqual(1, len(imp_res["imported"]))
            imported = imp_res["imported"][0]
            imported_path = Path(imported["file_path"])
            self.assertEqual(sub_path.resolve(), imported_path.parent.resolve())
            self.assertEqual("imported", imported["source"])

            # Tagging + facet + sort query
            _post_json(
                f"{proxy_base}/api/recorder/assets/batch-update",
                {"ids": [imported["id"]], "starred": True, "add_tags": ["切片", "精选"]},
            )
            query = urlencode({"folder_path": str(sub_path), "tag": "切片", "sort": "size_desc"})
            listed = _get_json(f"{proxy_base}/api/recorder/assets?{query}")
            self.assertEqual(1, len(listed["assets"]))
            self.assertIn("精选", listed["all_tags"])

            # Rename asset file + companion srt
            old_srt = imported_path.with_suffix(".srt")
            old_srt.write_text("1\n00:00:00,000 --> 00:00:01,000\nmark\n\n", encoding="utf-8")
            server_module.ASSET_STORE._assets[imported["id"]].subtitle_path = str(old_srt)
            renamed_asset = _post_json(
                f"{proxy_base}/api/recorder/assets/rename",
                {"id": imported["id"], "new_name": "开场白.mp4", "sync_title": True},
            )["asset"]
            renamed_path = Path(renamed_asset["file_path"])
            self.assertEqual("开场白.mp4", renamed_path.name)
            self.assertTrue(renamed_path.is_file())
            self.assertTrue(renamed_path.with_suffix(".srt").is_file())

            # Capture thumbnail at timestamp
            thumb_updated = _post_json(
                f"{proxy_base}/api/recorder/assets/thumbnail",
                {"id": imported["id"], "seek_sec": 0.8},
            )["asset"]
            self.assertTrue(thumb_updated["has_thumb"])
            self.assertIn("?v=", thumb_updated["thumb_url"])

            # Rename subfolder rewrites indexed paths
            renamed_folder = _post_json(
                f"{proxy_base}/api/recorder/folders/rename",
                {"folder_path": str(sub_path), "new_name": "精选切片"},
            )
            new_sub_path = Path(renamed_folder["new_path"])
            self.assertEqual(1, renamed_folder["updated_assets"])
            self.assertTrue((new_sub_path / "开场白.mp4").is_file())

            # Busy asset blocks subfolder delete dry_run with 409
            server_module.ASSET_STORE._ref_counts[imported["id"]] = 1
            try:
                busy_req = Request(
                    f"{proxy_base}/api/recorder/folders/delete",
                    data=json.dumps({"folder_path": str(new_sub_path), "dry_run": True}).encode("utf-8"),
                    method="POST",
                    headers={"Content-Type": "application/json"},
                )
                with self.assertRaises(HTTPError) as busy_err:
                    urlopen(busy_req, timeout=5)
                self.assertEqual(HTTPStatus.CONFLICT, busy_err.exception.status)
                busy_err.exception.close()
            finally:
                server_module.ASSET_STORE._ref_counts.pop(imported["id"], None)

            # Move asset back to root, test filename collision auto-suffix, then prune missing
            _build_mp4_file(self.ffmpeg, default_save / "开场白.mp4", duration_sec=1)
            moved_res = _post_json(
                f"{proxy_base}/api/recorder/assets/move",
                {"ids": [imported["id"]], "target_dir": str(default_save)},
            )
            self.assertEqual(1, len(moved_res["moved"]))
            moved_path = Path(moved_res["moved"][0]["file_path"])
            self.assertEqual(default_save.resolve(), moved_path.parent.resolve())
            self.assertEqual("开场白_1.mp4", moved_path.name)

            # Delete subfolder safely
            del_sub = _post_json(
                f"{proxy_base}/api/recorder/folders/delete",
                {"folder_path": str(new_sub_path), "dry_run": False, "mode": "permanent"},
            )
            self.assertTrue(del_sub["ok"])
            self.assertFalse(new_sub_path.exists())

            # Missing file detection + reprobe + prune-missing
            moved_path.unlink()
            missing_list = _get_json(f"{proxy_base}/api/recorder/assets?missing=true")
            self.assertEqual(1, len(missing_list["assets"]))
            pruned = _post_json(f"{proxy_base}/api/recorder/assets/prune-missing", {})
            self.assertEqual(1, pruned["removed"])
        finally:
            proxy_srv.shutdown()
            proxy_srv.server_close()


class PushPlusNotifierTests(unittest.TestCase):
    def _start_mock_pushplus(self) -> tuple[ThreadingHTTPServer, str, list[dict[str, object]], dict[str, object]]:
        requests_log: list[dict[str, object]] = []
        mock_state: dict[str, object] = {"code": 200, "msg": "ok"}

        class _MockHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                requests_log.append(body)
                resp_payload = {"code": mock_state["code"], "msg": mock_state["msg"]}
                encoded = json.dumps(resp_payload).encode("utf-8")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _MockHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        return srv, f"http://127.0.0.1:{srv.server_address[1]}/send", requests_log, mock_state

    def test_notifier_edge_debounce_burst_circuit_and_restart_idempotency(self) -> None:
        mock_srv, mock_url, sent, mock_state = self._start_mock_pushplus()
        prev_override = os.environ.get("VIDEO_BOX_PUSHPLUS_URL")
        os.environ["VIDEO_BOX_PUSHPLUS_URL"] = mock_url
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                cfg_dir = root / "config"
                notifier = PushPlusNotifier(
                    root,
                    cfg_dir,
                    burst_merge_sec=0.12,
                    rate_limit_max=4,
                    rate_limit_window_sec=1.0,
                    circuit_cooldown_sec=60.0,
                )
                try:
                    # Observing live while unconfigured must NOT consume notified_current_live
                    unconfigured = notifier.observe_room_status(
                        room_id="r1",
                        is_live=True,
                        anchor="主播一号",
                        platform="抖音直播",
                        url="https://live.douyin.com/111",
                        title="试播",
                        notify_enabled=True,
                    )
                    self.assertEqual("skipped:not_configured", unconfigured)

                    updated = notifier.update_config({
                        "enabled": True,
                        "token": "secret_pushplus_token_1234",
                        "channel": "wechat",
                        "cooldown_sec": 0,
                        "title_template": "【开播】{anchor} - {title}",
                    })
                    pub = updated["config"]
                    self.assertTrue(pub["token_configured"])
                    self.assertEqual("secr****1234", pub["token_preview"])
                    self.assertNotIn("token", pub)

                    # Updating non-token field with empty token keeps existing token intact
                    keep_res = notifier.update_config({"token": "", "channel": "webhook"})
                    self.assertTrue(keep_res["config"]["token_configured"])
                    self.assertEqual("webhook", keep_res["config"]["channel"])

                    # Stray braces in title should not crash template formatting
                    rendered = render_template_safe("【开播】{anchor} {title}", {"anchor": "A", "title": "{raw_json}"})
                    self.assertEqual("【开播】A {raw_json}", rendered)

                    # Quiet hours overnight span
                    self.assertTrue(is_in_quiet_hours(datetime.datetime(2026, 1, 1, 23, 30), "23:00", "08:00"))
                    self.assertFalse(is_in_quiet_hours(datetime.datetime(2026, 1, 1, 12, 0), "23:00", "08:00"))

                    # 1) Transition to live pushes once
                    r1 = notifier.observe_room_status(
                        room_id="r1",
                        is_live=True,
                        anchor="主播一号",
                        platform="抖音直播",
                        url="https://live.douyin.com/111",
                        title="{限时活动}",
                        notify_enabled=True,
                    )
                    self.assertEqual("queued:live_start", r1)
                    time.sleep(0.35)
                    self.assertEqual(1, len(sent))
                    self.assertIn("主播一号", str(sent[0]["title"]))

                    # 2) Duplicate live + transient resolve error + single offline check must NOT re-push
                    self.assertIsNone(
                        notifier.observe_room_status(
                            room_id="r1", is_live=True, anchor="主播一号", platform="抖音直播", url="https://live.douyin.com/111", notify_enabled=True
                        )
                    )
                    self.assertIsNone(
                        notifier.observe_room_status(
                            room_id="r1", is_live=None, anchor="主播一号", platform="抖音直播", url="https://live.douyin.com/111", notify_enabled=True, resolve_error="timeout"
                        )
                    )
                    self.assertEqual(
                        "debouncing:offline",
                        notifier.observe_room_status(
                            room_id="r1", is_live=False, anchor="主播一号", platform="抖音直播", url="https://live.douyin.com/111", notify_enabled=True
                        ),
                    )
                    self.assertEqual(1, len(sent))

                    # Restart idempotency: fresh instance sees r1 is already notified & live
                    notifier.stop()
                    notifier2 = PushPlusNotifier(root, cfg_dir, burst_merge_sec=0.12)
                    try:
                        self.assertIsNone(
                            notifier2.observe_room_status(
                                room_id="r1", is_live=True, anchor="主播一号", platform="抖音直播", url="https://live.douyin.com/111", notify_enabled=True
                            )
                        )
                        time.sleep(0.25)
                        self.assertEqual(1, len(sent))

                        # Two offline checks re-arm r1, then live pushes again
                        notifier2.observe_room_status(room_id="r1", is_live=False, anchor="主播一号", platform="抖音直播", url="https://live.douyin.com/111", notify_enabled=True)
                        rearmed = notifier2.observe_room_status(room_id="r1", is_live=False, anchor="主播一号", platform="抖音直播", url="https://live.douyin.com/111", notify_enabled=True)
                        self.assertEqual("rearmed:offline", rearmed)

                        # Burst merge r1 + r2 in one PushPlus message
                        notifier2.observe_room_status(room_id="r1", is_live=True, anchor="主播一号", platform="抖音直播", url="https://live.douyin.com/111", notify_enabled=True)
                        notifier2.observe_room_status(room_id="r2", is_live=True, anchor="主播二号", platform="B站直播", url="https://live.bilibili.com/222", notify_enabled=True)
                        time.sleep(0.35)
                        self.assertEqual(2, len(sent))
                        self.assertIn("2 个直播间", str(sent[1]["title"]))

                        # Circuit breaker on PushPlus code 905
                        mock_state["code"] = 905
                        mock_state["msg"] = "未实名认证"
                        test_fail = notifier2.send_test()
                        self.assertFalse(test_fail["ok"])
                        self.assertTrue(notifier2.get_summary()["circuit_open"])
                        self.assertEqual("905", notifier2.get_summary()["circuit_code"])

                        # Saving new token automatically resets circuit breaker
                        mock_state["code"] = 200
                        mock_state["msg"] = "ok"
                        notifier2.update_config({"token": "new_verified_token_9999"})
                        self.assertFalse(notifier2.get_summary()["circuit_open"])
                        test_ok = notifier2.send_test()
                        self.assertTrue(test_ok["ok"])
                    finally:
                        notifier2.stop()
                finally:
                    notifier.stop()
        finally:
            if prev_override is None:
                os.environ.pop("VIDEO_BOX_PUSHPLUS_URL", None)
            else:
                os.environ["VIDEO_BOX_PUSHPLUS_URL"] = prev_override
            mock_srv.shutdown()
            mock_srv.server_close()

    def test_notify_only_room_runs_even_on_low_disk_and_http_routes(self) -> None:
        mock_srv, mock_url, sent, _ = self._start_mock_pushplus()
        prev_override = os.environ.get("VIDEO_BOX_PUSHPLUS_URL")
        os.environ["VIDEO_BOX_PUSHPLUS_URL"] = mock_url
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                assets = AssetStore(root, lambda: "", lambda: "")
                cookies = PlatformCookieStore(root / "config")
                notifier = PushPlusNotifier(root, root / "config", burst_merge_sec=0.05)
                notifier.update_config({"enabled": True, "token": "notify_only_tok_5678"})

                resolve_calls = 0

                def fake_resolve(url: str, quality: str, cookie: str, proxy_addr: str) -> SimpleNamespace:
                    nonlocal resolve_calls
                    resolve_calls += 1
                    return SimpleNamespace(
                        ok=True,
                        is_live=True,
                        platform="抖音直播",
                        anchor_name="只通知不录制主播",
                        title="夜间杂谈",
                        codec="H264",
                        selected_type="flv",
                    )

                low_disk = lambda _p: SimpleNamespace(total=100 * 1024**3, used=99.9 * 1024**3, free=100 * 1024**2)
                manager = RecorderManager(
                    root,
                    assets,
                    cookies,
                    fake_resolve,
                    lambda: "nonexistent-ffmpeg-should-not-spawn",
                    lambda _u: "抖音直播",
                    disk_usage_fn=low_disk,
                    notifier=notifier,
                )
                try:
                    added = manager.add_tasks([{
                        "room_url": "https://live.douyin.com/notifyonly",
                        "monitor_enabled": False,
                        "notify_enabled": True,
                    }])
                    self.assertEqual(1, added["added"])
                    manager.set_monitor(True)
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline and not sent:
                        time.sleep(0.05)
                    self.assertEqual(1, len(sent))
                    self.assertEqual(1, resolve_calls)
                    self.assertEqual(0, manager.active_recording_count())
                    snap = manager.snapshot()
                    self.assertTrue(snap["tasks"][0]["last_notified_at"])
                finally:
                    manager.stop_all(wait=True, timeout=1.0, shutdown=True)

            # Verify HTTP routes against LocalProxyHandler
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                server_module.configure_data_dir(root)
                proxy_srv, proxy_base = _start_server()
                try:
                    cfg_get = _get_json(f"{proxy_base}/api/recorder/notify/config")
                    self.assertTrue(cfg_get["ok"])
                    self.assertFalse(cfg_get["config"]["token_configured"])

                    cfg_post = _post_json(
                        f"{proxy_base}/api/recorder/notify/config",
                        {"enabled": True, "token": "http_route_tok_4321", "channel": "wechat"},
                    )
                    self.assertTrue(cfg_post["config"]["token_configured"])
                    self.assertEqual("http****4321", cfg_post["config"]["token_preview"])

                    test_res = _post_json(f"{proxy_base}/api/recorder/notify/test", {})
                    self.assertTrue(test_res["ok"])
                    hist = _get_json(f"{proxy_base}/api/recorder/notify/history")
                    self.assertGreaterEqual(len(hist["history"]), 1)

                    cleared = _post_json(f"{proxy_base}/api/recorder/notify/clear-history", {})
                    self.assertTrue(cleared["ok"])
                    self.assertEqual(0, len(cleared["history"]))
                finally:
                    proxy_srv.shutdown()
                    proxy_srv.server_close()
                    server_module.RECORDER.stop_all(wait=True, timeout=1.0, shutdown=False)
        finally:
            if prev_override is None:
                os.environ.pop("VIDEO_BOX_PUSHPLUS_URL", None)
            else:
                os.environ["VIDEO_BOX_PUSHPLUS_URL"] = prev_override
            mock_srv.shutdown()
            mock_srv.server_close()


if __name__ == "__main__":
    unittest.main()
