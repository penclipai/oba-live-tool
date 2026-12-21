from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import local_proxy.server as server_module
from local_proxy.assets import AssetBusyError, AssetLeaseError, AssetStore
from local_proxy.cookies import PlatformCookieStore
from local_proxy.notifier import PushPlusConfig, PushPlusNotifier, build_pushplus_request, is_in_quiet_hours, mask_token, render_template_safe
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

        if os.name == "nt":
            bad_ffmpeg = self._data_dir / "bad_ffmpeg.bat"
            bad_ffmpeg.write_text("@echo remux boom 1>&2\r\n@exit /b 1\r\n", encoding="utf-8")
        else:
            bad_ffmpeg = self._data_dir / "bad_ffmpeg.sh"
            bad_ffmpeg.write_text("#!/bin/sh\necho remux boom >&2\nexit 1\n", encoding="utf-8")
            bad_ffmpeg.chmod(0o755)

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
        self.assertFalse(
            list(raw_ts.parent.glob(f"{raw_ts.stem}.mp4*.oba.part")),
            "Orphan .oba.part must be deleted",
        )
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
        orphan_part = self._data_dir / "interrupted.mp4.oba.part"
        orphan_part.write_bytes(b"half-written")
        external_part = self._data_dir / "external-downloader.part"
        external_part.write_bytes(b"do-not-delete")
        external_concat = self._data_dir / "external.concat.txt"
        external_concat.write_text("file 'a.mp4'\n", encoding="utf-8")

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        assets._register_temp_path(orphan_part, "prior-crashed-asset")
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
        self.assertTrue(external_part.is_file(), "External non-OBA .part file must not be deleted")
        self.assertTrue(external_concat.is_file(), "External non-OBA .concat.txt file must not be deleted")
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
                requests_log.append({"_path": self.path, **body})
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

    def test_multi_channel_routing_option_alignment_legacy_migration_and_rate_limit(self) -> None:
        mock_srv, mock_url, sent, _ = self._start_mock_pushplus()
        prev_override = os.environ.get("VIDEO_BOX_PUSHPLUS_URL")
        os.environ["VIDEO_BOX_PUSHPLUS_URL"] = mock_url
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                cfg_dir = root / "config"
                # Legacy config migration: webhook -> channel_options["webhook"], mail -> fallback ["wechat"]
                legacy_wh = PushPlusConfig.from_dict({"channel": "webhook", "webhook": "legacy_bot"})
                self.assertEqual(["webhook"], legacy_wh.channels)
                self.assertEqual({"webhook": "legacy_bot"}, legacy_wh.channel_options)

                legacy_mail = PushPlusConfig.from_dict({"channel": "mail"})
                self.assertEqual(["wechat"], legacy_mail.channels)

                # Pure request builder assertions
                ep1, pay1 = build_pushplus_request(
                    PushPlusConfig.from_dict({"token": "t", "channels": ["wechat"]}),
                    "标题1",
                    "正文1",
                )
                self.assertTrue(ep1.endswith("/send"))
                self.assertEqual("wechat", pay1["channel"])
                self.assertNotIn("option", pay1)

                ep2, pay2 = build_pushplus_request(
                    PushPlusConfig.from_dict({
                        "token": "t",
                        "channels": ["webhook"],
                        "channel_options": {"webhook": "bot,1"},
                    }),
                    "标题2",
                    "正文2",
                )
                self.assertTrue(ep2.endswith("/send"))
                self.assertEqual("webhook", pay2["channel"])
                self.assertEqual("bot1", pay2["option"])

                ep3, pay3 = build_pushplus_request(
                    PushPlusConfig.from_dict({
                        "token": "t",
                        "channels": ["wechat", "webhook", "cp"],
                        "channel_options": {"webhook": "bot1", "cp": "app2"},
                    }),
                    "标题3",
                    "正文3",
                )
                self.assertTrue(ep3.endswith("/batchSend"))
                self.assertEqual("wechat,webhook,cp", pay3["channel"])
                self.assertEqual(",bot1,app2", pay3["option"])

                ep4, pay4 = build_pushplus_request(
                    PushPlusConfig.from_dict({"token": "t", "channels": ["wechat", "sms"]}),
                    "标题4",
                    "正文4",
                )
                self.assertTrue(ep4.endswith("/batchSend"))
                self.assertEqual("wechat,sms", pay4["channel"])
                self.assertNotIn("option", pay4)

                notifier = PushPlusNotifier(
                    root,
                    cfg_dir,
                    burst_merge_sec=0.05,
                    rate_limit_max=4,
                    rate_limit_window_sec=1.0,
                )
                try:
                    # Single channel -> /send
                    notifier.update_config({"enabled": True, "token": "multi_tok_1234", "channels": ["wechat"]})
                    res_single = notifier.send_test()
                    self.assertTrue(res_single["ok"])
                    self.assertEqual("/send", sent[-1]["_path"])
                    self.assertEqual("wechat", sent[-1]["channel"])

                    # Multi channel -> /batchSend with positional comma option
                    notifier.update_config({
                        "channels": ["wechat", "webhook", "cp"],
                        "channel_options": {"webhook": "wh_code", "cp": "cp_app"},
                    })
                    res_multi = notifier.send_test()
                    self.assertTrue(res_multi["ok"])
                    self.assertEqual("/batchSend", sent[-1]["_path"])
                    self.assertEqual("wechat,webhook,cp", sent[-1]["channel"])
                    self.assertEqual(",wh_code,cp_app", sent[-1]["option"])
                    self.assertIn("3 个渠道", res_multi["entry"]["diagnosis"])

                    # All 5 channels (> rate_limit_max=4) must NOT deadlock dispatcher
                    notifier2 = PushPlusNotifier(
                        root / "r5",
                        cfg_dir / "r5",
                        burst_merge_sec=0.05,
                        rate_limit_max=4,
                        rate_limit_window_sec=1.0,
                    )
                    try:
                        notifier2.update_config({
                            "enabled": True,
                            "token": "all5_tok_5678",
                            "channels": ["wechat", "webhook", "cp", "sms", "app"],
                            "channel_options": {"webhook": "b1"},
                        })
                        notifier2.observe_room_status(
                            room_id="r_all5",
                            is_live=True,
                            anchor="全渠道测试主播",
                            platform="抖音直播",
                            url="https://live.douyin.com/all5",
                            notify_enabled=True,
                        )
                        deadline = time.monotonic() + 3.0
                        while time.monotonic() < deadline and not any(
                            item.get("channel") == "wechat,webhook,cp,sms,app" for item in sent
                        ):
                            time.sleep(0.05)
                        all5 = [item for item in sent if item.get("channel") == "wechat,webhook,cp,sms,app"]
                        self.assertEqual(1, len(all5))
                        self.assertEqual("/batchSend", all5[0]["_path"])
                        self.assertEqual(",b1,,,", all5[0]["option"])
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

    def test_auto_monitor_lifecycle_without_manual_toggle(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = AssetStore(root, lambda: "", lambda: "")
            cookies = PlatformCookieStore(root / "config")
            notifier = PushPlusNotifier(root, root / "config", burst_merge_sec=0.05)

            offline_resolve = lambda url, _q, _c, _p: SimpleNamespace(
                ok=False,
                is_live=False,
                platform="抖音直播",
                anchor_name="巡检测试主播",
                error="未开播",
                error_code="offline",
            )
            manager = RecorderManager(
                root,
                assets,
                cookies,
                offline_resolve,
                lambda: "",
                lambda _u: "抖音直播",
                notifier=notifier,
            )
            try:
                self.assertFalse(manager.monitor_running)

                # Adding a notify-only room automatically turns on background monitor
                res = manager.add_tasks([{
                    "room_url": "https://live.douyin.com/auto1",
                    "monitor_enabled": False,
                    "notify_enabled": True,
                }])
                task_id = res["snapshot"]["tasks"][0]["id"]
                self.assertTrue(manager.monitor_running)

                # Switching mode to record sets monitor_enabled=True and keeps monitor_running=True
                manager.update_task(task_id, {"monitor_enabled": True, "notify_enabled": False})
                self.assertTrue(manager.monitor_running)

                # Manual stop pauses monitor_enabled; with zero active watch tasks monitor stops automatically
                stopped_snap = manager.control_task(task_id, "stop")
                self.assertFalse(stopped_snap["tasks"][0]["monitor_enabled"])
                self.assertFalse(stopped_snap["monitor_running"])

                # Re-enable mode before shutdown: shutdown=True preserves mode so reconcile auto-resumes
                manager.update_task(task_id, {"monitor_enabled": True, "notify_enabled": True})
                self.assertTrue(manager.monitor_running)
            finally:
                manager.stop_all(wait=True, timeout=1.0, shutdown=True)

            notifier2 = PushPlusNotifier(root, root / "config", burst_merge_sec=0.05)
            assets2 = AssetStore(root, lambda: "", lambda: "")
            manager2 = RecorderManager(
                root,
                assets2,
                cookies,
                offline_resolve,
                lambda: "",
                lambda _u: "抖音直播",
                notifier=notifier2,
            )
            try:
                manager2.reconcile_on_startup()
                self.assertTrue(manager2.monitor_running)
                t2 = manager2.snapshot()["tasks"][0]
                self.assertTrue(t2["monitor_enabled"])
                self.assertTrue(t2["notify_enabled"])
                # Deleting last active room turns monitor_running off
                manager2.delete_task(t2["id"])
                self.assertFalse(manager2.monitor_running)
            finally:
                manager2.stop_all(wait=True, timeout=1.0, shutdown=True)


class RecorderAuditRegressionTests(unittest.TestCase):
    def test_room_note_persists_without_affecting_room_identity_or_monitor_state(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = AssetStore(root, lambda: "", lambda: "")
            cookies = PlatformCookieStore(root / "config")
            manager = RecorderManager(
                root,
                assets,
                cookies,
                lambda _u, _q, _c, _p: None,
                lambda: "",
                lambda _u: "抖音直播",
            )
            with patch.object(manager, "_sync_auto_monitor"):
                added = manager.add_tasks([{
                    "room_url": "https://live.douyin.com/room-note",
                    "custom_name": "生鲜直播间",
                    "monitor_enabled": True,
                }])
            task_id = added["snapshot"]["tasks"][0]["id"]
            state_before_note = added["snapshot"]["tasks"][0]["state"]
            manager._room_fail_counts[task_id] = 2
            manager._room_next_check_at[task_id] = time.monotonic() + 60
            note = "视频号有链接：\r\n卤肥肠：69.9/6斤\r\n佣金7.5-8/单"

            with patch.object(manager, "_sync_auto_monitor") as sync:
                updated = manager.update_task(task_id, {"id": task_id, "room_note": note})
                sync.assert_not_called()
            task = updated["tasks"][0]
            self.assertEqual("视频号有链接：\n卤肥肠：69.9/6斤\n佣金7.5-8/单", task["room_note"])
            self.assertEqual("生鲜直播间", task["custom_name"])
            self.assertTrue(task["monitor_enabled"])
            self.assertEqual(state_before_note, task["state"])
            self.assertEqual(2, manager._room_fail_counts[task_id])
            self.assertIn(task_id, manager._room_next_check_at)

            reloaded = RecorderManager(
                root,
                AssetStore(root, lambda: "", lambda: ""),
                cookies,
                lambda _u, _q, _c, _p: None,
                lambda: "",
                lambda _u: "抖音直播",
            )
            self.assertEqual(task["room_note"], reloaded.snapshot()["tasks"][0]["room_note"])

            with self.assertRaisesRegex(ValueError, "4000"):
                manager.update_task(task_id, {"room_note": "x" * 4001})
            self.assertEqual(task["room_note"], manager.snapshot()["tasks"][0]["room_note"])

    def test_room_note_save_failure_is_reported(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manager = RecorderManager(
                root,
                AssetStore(root, lambda: "", lambda: ""),
                PlatformCookieStore(root / "config"),
                lambda _u, _q, _c, _p: None,
                lambda: "",
                lambda _u: "抖音直播",
            )
            task_id = manager.add_tasks(
                [{"room_url": "https://live.douyin.com/note-save", "monitor_enabled": False}]
            )["snapshot"]["tasks"][0]["id"]
            with patch.object(manager, "_save_tasks_locked", side_effect=OSError("disk full")):
                updated = manager.update_task(task_id, {"room_note": "临时备注"})
            self.assertFalse(updated["settings_saved"])
            self.assertIn("disk full", updated["config_save_error"])
            self.assertEqual("", manager.snapshot()["tasks"][0]["room_note"])

    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory()
        self._data_dir = Path(self._temp.name)
        from local_proxy.server import find_ffmpeg, find_ffprobe

        self.ffmpeg = find_ffmpeg()
        self.ffprobe = find_ffprobe()

    def tearDown(self) -> None:
        self._temp.cleanup()

    def _start_flv_fixture(self) -> tuple[ThreadingHTTPServer, str, threading.Event]:
        if not hasattr(self, "_cached_flv_bytes"):
            self._cached_flv_bytes = _build_flv_bytes(self.ffmpeg, duration_sec=3)
        stop_ev = threading.Event()
        flv_data = self._cached_flv_bytes

        class FixtureHandler(_ContinuousFlvHandler):
            flv_payload = flv_data
            stop_signal = stop_ev

        srv = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv, f"http://127.0.0.1:{srv.server_address[1]}/fixture.flv", stop_ev

    def _make_media(self, target: Path, fmt: str = "ts", duration: float = 1.0) -> Path:
        target.parent.mkdir(parents=True, exist_ok=True)
        muxer = {"ts": "mpegts", "mp4": "mp4", "flv": "flv"}.get(fmt, fmt)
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
                f"testsrc=size=160x90:rate=10:duration={duration}",
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency=440:duration={duration}",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-c:a",
                "aac",
                "-f",
                muxer,
                str(target),
            ],
            check=True,
            capture_output=True,
            timeout=20,
        )
        return target

    def test_remux_never_overwrites_existing_mp4_and_scan_keeps_mp4_over_raw(self) -> None:
        raw_ts = self._make_media(self._data_dir / "recordings" / "主播甲" / "live.ts", "ts")
        existing_mp4 = self._make_media(self._data_dir / "recordings" / "主播甲" / "live.mp4", "mp4")
        existing_bytes = existing_mp4.read_bytes()

        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        asset = store.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="主播甲",
            title="live",
            file_path=raw_ts,
            container="ts",
        )
        store.finish_writing_asset(asset.id, [raw_ts])

        # Issue #2: existing live.mp4 must stay intact; remux produces live_1.mp4
        remuxed = store.remux_asset_to_mp4(asset.id, delete_raw=False)
        self.assertNotEqual(Path(remuxed["file_path"]).name, "live.mp4")
        self.assertEqual("live_1.mp4", Path(remuxed["file_path"]).name)
        self.assertEqual(existing_bytes, existing_mp4.read_bytes())
        self.assertTrue(raw_ts.is_file())

        # Issue 5-1: scanning directories when raw_path still exists must NOT revert file_path to .ts
        scan_res = store.scan_directories(prune_missing=True)
        self.assertTrue(scan_res["ok"])
        after = store.get_asset(asset.id)
        self.assertEqual(str(Path(remuxed["file_path"])), after["file_path"])

    def test_delete_asset_dry_run_preserves_index_and_blocks_busy(self) -> None:
        raw_ts = self._make_media(self._data_dir / "recordings" / "clip.ts", "ts")
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        asset = store.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="A",
            title="clip",
            file_path=raw_ts,
            container="ts",
        )
        with self.assertRaises(AssetBusyError):
            store.delete_asset(asset.id, dry_run=True)

        store.finish_writing_asset(asset.id, [raw_ts])
        dry = store.delete_asset(asset.id, dry_run=True)
        self.assertTrue(dry["ok"])
        self.assertTrue(dry["dry_run"])
        self.assertIn(str(raw_ts), dry["file_paths"])
        self.assertEqual(1, store.count())

    def test_monitor_survives_task_deletion_exception_and_polls_concurrently(self) -> None:
        assets = AssetStore(self._data_dir, lambda: "", lambda: "")
        cookies = PlatformCookieStore(self._data_dir / "config")
        resolve_gate = threading.Event()
        calls: list[str] = []
        calls_lock = threading.Lock()

        def slow_resolve(url: str, _q: str, _c: str, _p: str):
            with calls_lock:
                calls.append(url)
            if "boom" in url:
                raise RuntimeError("transient network hiccup")
            if "del" in url:
                resolve_gate.wait(timeout=0.5)
            else:
                time.sleep(0.18)
            return SimpleNamespace(
                ok=False,
                is_live=False,
                platform="抖音直播",
                anchor_name="A",
                error="未开播",
                error_code="offline",
            )

        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            slow_resolve,
            lambda: "",
            lambda _u: "抖音直播",
        )
        try:
            manager.update_settings({"poll_interval_sec": 2})
            added = manager.add_tasks([
                {"room_url": "https://live.douyin.com/r1", "monitor_enabled": True},
                {"room_url": "https://live.douyin.com/r2", "monitor_enabled": True},
                {"room_url": "https://live.douyin.com/boom", "monitor_enabled": True},
                {"room_url": "https://live.douyin.com/del", "monitor_enabled": True},
            ])
            del_id = added["snapshot"]["tasks"][-1]["id"]
            start_t = time.monotonic()
            # Delete one room while monitor is active — thread must not die with KeyError
            time.sleep(0.05)
            manager.delete_task(del_id)
            resolve_gate.set()

            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                snap = manager.snapshot()
                if snap["monitor_heartbeat_at"] > 0 and len(calls) >= 3:
                    break
                time.sleep(0.05)
            elapsed = time.monotonic() - start_t
            snap = manager.snapshot()
            self.assertGreater(snap["monitor_heartbeat_at"], 0)
            self.assertIsNotNone(manager._monitor_thread)
            self.assertTrue(manager._monitor_thread.is_alive())
            boom_task = next(t for t in snap["tasks"] if "boom" in t["room_url"])
            self.assertEqual("resolve_failed", boom_task["error_code"])
            self.assertIn("transient network hiccup", boom_task["error"])
            self.assertGreaterEqual(len(calls), 3)
            self.assertLess(elapsed, 1.5, f"Concurrent polling took too long: {elapsed:.2f}s")

            # Also verify an unexpected exception inside _poll_single_task records monitor_error without crashing loop
            orig_probe = manager._start_task_capture_with_probe_info

            def crash_once(*_args, **_kwargs):
                raise RuntimeError("unexpected monitor bug")

            manager._start_task_capture_with_probe_info = crash_once  # type: ignore[method-assign]
            try:
                manager._poll_single_task(snap["tasks"][0]["id"])
                self.assertIn("unexpected monitor bug", manager.snapshot()["monitor_error"])
            finally:
                manager._start_task_capture_with_probe_info = orig_probe  # type: ignore[method-assign]
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_cancel_during_resolve_prevents_spawn_and_respects_concurrency_cap(self) -> None:
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        entered_resolve = threading.Event()
        release_resolve = threading.Event()
        popen_count = 0

        def fake_resolve(url: str, _q: str, _c: str, _p: str):
            entered_resolve.set()
            release_resolve.wait(timeout=2.0)
            return SimpleNamespace(
                ok=True,
                is_live=True,
                platform="抖音直播",
                anchor_name="并发主播",
                title="直播",
                selected_url="http://127.0.0.1:9/never.flv",
                flv_url="http://127.0.0.1:9/never.flv",
                codec="h264",
                selected_type="FLV",
            )

        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            fake_resolve,
            lambda: "missing-ffmpeg-should-not-be-called",
            lambda _u: "抖音直播",
        )
        orig_build = manager._build_capture_plan

        def tracked_build(*args, **kwargs):
            nonlocal popen_count
            popen_count += 1
            return orig_build(*args, **kwargs)

        manager._build_capture_plan = tracked_build  # type: ignore[method-assign]
        try:
            manager.update_settings({"max_concurrent_tasks": 1})
            res = manager.add_tasks([
                {"room_url": "https://live.douyin.com/c1", "monitor_enabled": False},
                {"room_url": "https://live.douyin.com/c2", "monitor_enabled": False},
            ])
            t1_id = res["snapshot"]["tasks"][0]["id"]
            t2_id = res["snapshot"]["tasks"][1]["id"]

            worker1 = threading.Thread(
                target=lambda: manager._start_task_capture_with_probe_info(t1_id, wait_resolve=True)
            )
            worker1.start()
            self.assertTrue(entered_resolve.wait(timeout=1.0))

            # Second task must be blocked because starting slot holds the single concurrency slot
            started2, _, _, _ = manager._start_task_capture_with_probe_info(t2_id, wait_resolve=True)
            self.assertFalse(started2)
            self.assertEqual("concurrency_limit", manager.snapshot()["tasks"][1]["error_code"])

            # Stop first task while it's in-flight inside resolve -> must bump generation and block spawn
            manager.control_task(t1_id, "stop")
            release_resolve.set()
            worker1.join(timeout=2.0)

            self.assertEqual(0, popen_count, "Cancelled resolve must never build capture / spawn FFmpeg")
            self.assertEqual(0, manager.active_recording_count())
        finally:
            release_resolve.set()
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_tristate_live_detection_preserves_notify_state_on_transient_error(self) -> None:
        assets = AssetStore(self._data_dir, lambda: "", lambda: "")
        cookies = PlatformCookieStore(self._data_dir / "config")
        notifier = PushPlusNotifier(self._data_dir, self._data_dir / "config", burst_merge_sec=0.05)

        mode = {"kind": "live"}

        def fake_resolve(url: str, _q: str, _c: str, _p: str):
            if mode["kind"] == "live":
                return SimpleNamespace(ok=True, is_live=True, platform="抖音直播", anchor_name="主播N", title="T")
            if mode["kind"] == "network_error":
                return SimpleNamespace(ok=False, is_live=False, platform="抖音直播", anchor_name="主播N", error="timeout", error_code="network_error")
            return SimpleNamespace(ok=False, is_live=False, platform="抖音直播", anchor_name="主播N", error="offline", error_code="offline")

        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            fake_resolve,
            lambda: "",
            lambda _u: "抖音直播",
            notifier=notifier,
        )
        try:
            notifier.update_config({"enabled": True, "token": "tok_123", "notify_on_live_start": True})
            res = manager.add_tasks([
                {"room_url": "https://live.douyin.com/n1", "monitor_enabled": False, "notify_enabled": True}
            ])
            tid = res["snapshot"]["tasks"][0]["id"]
            manager.set_monitor(False)
            manager.monitor_running = True

            manager._probe_room_notify_only(tid)
            self.assertTrue(notifier._room_states[tid].notified_current_live)

            # Transient network errors must leave notified_current_live=True intact (no reset)
            for _ in range(3):
                mode["kind"] = "network_error"
                manager._probe_room_notify_only(tid)
                self.assertTrue(notifier._room_states[tid].notified_current_live)

            # Explicit offline resets after debounce (2 polls)
            mode["kind"] = "offline"
            manager._probe_room_notify_only(tid)
            manager._probe_room_notify_only(tid)
            self.assertFalse(notifier._room_states[tid].notified_current_live)
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_disk_unavailable_and_rollback_on_begin_writing_failure(self) -> None:
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")

        def broken_usage(_path: Path):
            raise OSError("Device not ready")

        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: SimpleNamespace(
                ok=True,
                is_live=True,
                platform="抖音直播",
                anchor_name="DiskFail",
                title="Live",
                selected_url="http://127.0.0.1:9/x.flv",
                flv_url="http://127.0.0.1:9/x.flv",
                codec="h264",
            ),
            lambda: self.ffmpeg,
            lambda _u: "抖音直播",
            disk_usage_fn=broken_usage,
        )
        try:
            disk = manager.disk_status()
            self.assertEqual("unavailable", disk["disk_state"])
            self.assertTrue(disk["disk_low"])
            self.assertTrue(disk["disk_error"])

            # Verify rollback terminates spawned Popen process if begin_writing_asset fails
            ok_mgr = RecorderManager(
                self._data_dir,
                assets,
                cookies,
                lambda u, _q, _c, _p: SimpleNamespace(
                    ok=True,
                    is_live=True,
                    platform="抖音直播",
                    anchor_name="Rollback",
                    title="Live",
                    selected_url="pipe:0",
                    flv_url="pipe:0",
                    codec="h264",
                ),
                lambda: self.ffmpeg,
                lambda _u: "抖音直播",
            )
            add_r = ok_mgr.add_tasks([{"room_url": "https://live.douyin.com/rb1", "monitor_enabled": False}])
            rb_id = add_r["snapshot"]["tasks"][0]["id"]

            spawned_procs: list[subprocess.Popen[bytes]] = []
            orig_popen = subprocess.Popen

            def spy_popen(*args, **kwargs):
                p = orig_popen(*args, **kwargs)
                spawned_procs.append(p)
                return p

            def fail_begin(*_args, **_kwargs):
                raise RuntimeError("injected begin_writing_asset error")

            orig_begin = assets.begin_writing_asset
            assets.begin_writing_asset = fail_begin  # type: ignore[method-assign]
            orig_module_popen = subprocess.Popen
            subprocess.Popen = spy_popen  # type: ignore[misc]
            try:
                started = ok_mgr.start_task_capture(rb_id, wait_resolve=True)
                self.assertFalse(started)
                if spawned_procs:
                    self.assertIsNotNone(spawned_procs[0].poll(), "Orphan FFmpeg process must be terminated on rollback")
                self.assertEqual("error", ok_mgr.snapshot()["tasks"][0]["state"])
            finally:
                subprocess.Popen = orig_module_popen  # type: ignore[misc]
                assets.begin_writing_asset = orig_begin  # type: ignore[method-assign]
                ok_mgr.stop_all(wait=True, timeout=1.0, shutdown=True)
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_corrupted_capture_emits_error_not_finished_and_manual_stop_all_remuxes(self) -> None:
        from local_proxy.recorder import _ActiveCapture

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "抖音直播",
        )
        try:
            res = manager.add_tasks([{"room_url": "https://live.douyin.com/cor1", "monitor_enabled": False}])
            tid = res["snapshot"]["tasks"][0]["id"]
            garbage_ts = self._data_dir / "recordings" / "garbage.ts"
            garbage_ts.parent.mkdir(parents=True, exist_ok=True)
            garbage_ts.write_bytes(b"not-a-valid-mpegts-stream")

            asset = assets.begin_writing_asset(
                room_id=tid,
                platform="抖音直播",
                anchor_name="BadAnchor",
                title="bad",
                file_path=garbage_ts,
                container="ts",
            )
            fake_proc = subprocess.Popen(
                [self.ffmpeg, "-v", "error", "-version"],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            ctx = _ActiveCapture(
                room_id=tid,
                generation=0,
                asset_id=asset.id,
                process=fake_proc,
                output_dir=garbage_ts.parent,
                single_file=garbage_ts,
                started_mono=time.monotonic(),
            )
            with manager._lock:
                manager._active_captures[tid] = ctx
                manager.tasks[tid].state = "recording"
            manager._watch_capture_worker(tid, ctx)

            snap = manager.snapshot()
            self.assertEqual("error", snap["tasks"][0]["state"])
            kinds = [ev["kind"] for ev in snap["events"]]
            self.assertIn("recording_error", kinds)
            self.assertNotIn("recording_finished", kinds)

            # Issue #14 residual: manual stop_all(shutdown=False) must NOT set skip_remux=True
            ctx2 = _ActiveCapture(
                room_id=tid,
                generation=0,
                asset_id=asset.id,
                process=None,
                output_dir=garbage_ts.parent,
                single_file=garbage_ts,
            )
            with manager._lock:
                manager._active_captures[tid] = ctx2
            manager.stop_all(wait=False, shutdown=False)
            self.assertFalse(ctx2.skip_remux)
            with manager._lock:
                manager._active_captures.pop(tid, None)
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_brackets_segment_enumeration_and_beijing_segment_subtitles(self) -> None:
        from local_proxy.recorder import _ActiveCapture

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False),
            lambda: self.ffmpeg,
            lambda _u: "抖音直播",
        )
        try:
            seg_dir = self._data_dir / "recordings" / "[ABC]主播"
            seg0 = seg_dir / "[ABC]主播_000.ts"
            seg1 = seg_dir / "[ABC]主播_001.ts"
            seg_dir.mkdir(parents=True, exist_ok=True)
            seg0.write_bytes(b"12345")
            ctx = _ActiveCapture(
                room_id="r_brk",
                generation=0,
                asset_id="",
                output_dir=seg_dir,
                segment_prefix="[ABC]主播_",
                segment_suffix=".ts",
                subtitle_enabled=True,
            )
            self.assertEqual([seg0], manager._iter_segment_files(ctx))
            self.assertEqual(5, manager._measure_capture_bytes(ctx))

            srt_thread = threading.Thread(target=manager._subtitle_writer_loop, args=(ctx,), daemon=True)
            srt_thread.start()
            time.sleep(1.25)
            seg1.write_bytes(b"67890")
            time.sleep(1.25)
            ctx.stop_event.set()
            srt_thread.join(timeout=2.0)

            self.assertTrue(seg0.with_suffix(".srt").is_file(), "First segment .srt must exist")
            self.assertTrue(seg1.with_suffix(".srt").is_file(), "Rotated second segment .srt must exist")
            self.assertEqual([seg0, seg1], manager._collect_produced_files(ctx))
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_3000_asset_snapshot_latency_benchmark_and_o1_summary_counts(self) -> None:
        now = time.time()
        recorder_dir = self._data_dir / "recorder"
        recorder_dir.mkdir(parents=True, exist_ok=True)
        items = [
            {
                "id": f"bench_{i:04d}",
                "room_id": "r1",
                "platform": "抖音直播",
                "anchor_name": "压测主播",
                "title": f"录像 {i}",
                "file_path": str(self._data_dir / "recordings" / f"v_{i:04d}.mp4"),
                "container": "mp4",
                "status": "ready",
                "created_at": now - i,
                "updated_at": now - i,
            }
            for i in range(3000)
        ]
        (recorder_dir / "assets.json").write_text(json.dumps(items), encoding="utf-8")

        store = AssetStore(self._data_dir, lambda: "", lambda: "")
        self.assertEqual(3000, store.count())
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            store,
            cookies,
            lambda u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False),
            lambda: "",
            lambda _u: "抖音直播",
        )
        try:
            start_t = time.perf_counter()
            snap = manager.snapshot()
            elapsed_ms = (time.perf_counter() - start_t) * 1000.0
            self.assertEqual(3000, snap["asset_count"])
            self.assertLess(elapsed_ms, 200.0, f"3000-asset snapshot took {elapsed_ms:.2f}ms")
            print(f"[BENCHMARK] 3000-asset RecorderManager.snapshot() took {elapsed_ms:.2f} ms")
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_pushplus_lifecycle_logs_and_telemetry_flow_to_recorder_logs(self) -> None:
        resp_mode = {"code": 200, "msg": "ok"}

        class _MockHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                body = json.dumps(resp_mode).encode("utf-8")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, _fmt: str, *_args: object) -> None:
                return

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _MockHandler)
        srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
        srv_thread.start()
        prev_env = os.environ.get("VIDEO_BOX_PUSHPLUS_URL")
        os.environ["VIDEO_BOX_PUSHPLUS_URL"] = f"http://127.0.0.1:{srv.server_port}/send"
        secret_tok = "secret_pushplus_token_99998888"

        assets = AssetStore(self._data_dir, lambda: "", lambda: "")
        cookies = PlatformCookieStore(self._data_dir / "config")
        notifier = PushPlusNotifier(self._data_dir, self._data_dir / "config", burst_merge_sec=0.05)
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: "",
            lambda _u: "抖音直播",
            notifier=notifier,
        )
        try:
            # 1. Disabled/missing token skip logs once per live session (does not spam)
            notifier.observe_room_status(
                room_id="r_obs",
                is_live=True,
                anchor="可观测主播",
                platform="抖音直播",
                url="https://live.douyin.com/obs1",
                notify_enabled=True,
            )
            notifier.observe_room_status(
                room_id="r_obs",
                is_live=True,
                anchor="可观测主播",
                platform="抖音直播",
                url="https://live.douyin.com/obs1",
                notify_enabled=True,
            )
            skip_logs = [e for e in manager.snapshot()["logs"] if "未触发推送" in e["message"]]
            self.assertEqual(1, len(skip_logs))
            self.assertEqual("notify", skip_logs[0]["category"])
            self.assertEqual("warn", skip_logs[0]["level"])

            # Offline debounce resets state + re-arms
            notifier.observe_room_status(room_id="r_obs", is_live=False, anchor="可观测主播", platform="抖音直播", url="https://live.douyin.com/obs1", notify_enabled=True)
            notifier.observe_room_status(room_id="r_obs", is_live=False, anchor="可观测主播", platform="抖音直播", url="https://live.douyin.com/obs1", notify_enabled=True)

            # 2. Configure & send live start + check endpoint, latency_ms, and secret redaction
            notifier.update_config({"enabled": True, "token": secret_tok, "channels": ["wechat", "webhook"], "channel_options": {"webhook": "wh1"}})
            notifier.observe_room_status(
                room_id="r_obs",
                is_live=True,
                anchor="可观测主播",
                platform="抖音直播",
                url="https://live.douyin.com/obs1",
                notify_enabled=True,
            )
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                hist = notifier.get_history()
                if any(h["status"] == "sent" for h in hist):
                    break
                time.sleep(0.05)

            hist = notifier.get_history()
            sent_entry = next(h for h in hist if h["status"] == "sent")
            self.assertEqual("/batchSend", sent_entry["endpoint"])
            self.assertEqual(["wechat", "webhook"], sent_entry["channels"])
            self.assertGreaterEqual(sent_entry["latency_ms"], 0)

            snap_logs = manager.snapshot()["logs"]
            notify_logs = [e for e in snap_logs if e.get("category") == "notify"]
            self.assertTrue(any("已加入推送队列" in e["message"] for e in notify_logs))
            self.assertTrue(any("推送成功" in e["message"] and "/batchSend" in e["message"] for e in notify_logs))
            self.assertTrue(any("去重已重置" in e["message"] for e in notify_logs))
            # Never leak raw token in recorder logs
            for entry in snap_logs:
                self.assertNotIn(secret_tok, entry["message"])

            # 3. API failure emits error log and reset_circuit emits info log
            resp_mode["code"] = 900
            resp_mode["msg"] = "token invalid"
            test_res = notifier.send_test()
            self.assertFalse(test_res["ok"])
            snap_logs2 = manager.snapshot()["logs"]
            self.assertTrue(any(e["level"] == "error" and "推送失败" in e["message"] for e in snap_logs2))
            notifier.reset_circuit()
            self.assertTrue(any("解除自动推送熔断" in e["message"] for e in manager.snapshot()["logs"]))
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)
            if prev_env is None:
                os.environ.pop("VIDEO_BOX_PUSHPLUS_URL", None)
            else:
                os.environ["VIDEO_BOX_PUSHPLUS_URL"] = prev_env
            srv.shutdown()
            srv.server_close()

    def test_move_asset_avoids_overwriting_companion_srt_of_other_container(self) -> None:
        src_dir = self._data_dir / "src_a1"
        dst_dir = self._data_dir / "dst_a1"
        src_dir.mkdir(parents=True, exist_ok=True)
        dst_dir.mkdir(parents=True, exist_ok=True)
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        assets.add_directory(str(src_dir), name="SRC", auto_scan=False)
        assets.add_directory(str(dst_dir), name="DST", auto_scan=False)

        mp4_src = src_dir / "demo.mp4"
        mp4_srt = src_dir / "demo.srt"
        mkv_dst = dst_dir / "demo.mkv"
        mkv_srt = dst_dir / "demo.srt"
        mp4_src.write_bytes(b"MP4DATA_FIRST")
        mp4_srt.write_text("1\n00:00:00,000 --> 00:00:01,000\nFIRST\n", encoding="utf-8")
        mkv_dst.write_bytes(b"MKVDATA_SECOND")
        mkv_srt.write_text("1\n00:00:00,000 --> 00:00:01,000\nSECOND\n", encoding="utf-8")

        src_asset = assets.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="A1",
            title="demo-mp4",
            file_path=mp4_src,
            container="mp4",
            subtitle_path=mp4_srt,
        )
        dst_asset = assets.begin_writing_asset(
            room_id="r2",
            platform="抖音直播",
            anchor_name="A1",
            title="demo-mkv",
            file_path=mkv_dst,
            container="mkv",
            subtitle_path=mkv_srt,
        )
        assets.finish_writing_asset(src_asset.id, [mp4_src])
        assets.finish_writing_asset(dst_asset.id, [mkv_dst])

        res = assets.move_assets([src_asset.id], str(dst_dir))
        self.assertEqual(1, len(res["moved"]))
        self.assertIn("SECOND", mkv_srt.read_text(encoding="utf-8"))
        moved_pub = assets.get_asset(src_asset.id)
        dst_pub = assets.get_asset(dst_asset.id)
        self.assertNotEqual(moved_pub["subtitle_path"], dst_pub["subtitle_path"])
        moved_srt = Path(moved_pub["subtitle_path"])
        self.assertTrue(moved_srt.is_file())
        self.assertIn("FIRST", moved_srt.read_text(encoding="utf-8"))
        self.assertEqual("demo_1.mp4", Path(moved_pub["file_path"]).name)

    def test_concurrent_move_same_filename_preserves_both_hashes(self) -> None:
        import hashlib

        dir_a = self._data_dir / "conc_a"
        dir_b = self._data_dir / "conc_b"
        dst_dir = self._data_dir / "conc_dst"
        for d in (dir_a, dir_b, dst_dir):
            d.mkdir(parents=True, exist_ok=True)
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        for d, name in ((dir_a, "A"), (dir_b, "B"), (dst_dir, "DST")):
            assets.add_directory(str(d), name=name, auto_scan=False)

        file_a = dir_a / "take.mp4"
        file_b = dir_b / "take.mp4"
        file_a.write_bytes(b"VIDEO_PAYLOAD_ALPHA_" * 200)
        file_b.write_bytes(b"VIDEO_PAYLOAD_BETA_" * 200)
        hash_a = hashlib.sha256(file_a.read_bytes()).hexdigest()
        hash_b = hashlib.sha256(file_b.read_bytes()).hexdigest()

        asset_a = assets.begin_writing_asset(
            room_id="r_a",
            platform="抖音直播",
            anchor_name="Alpha",
            title="take",
            file_path=file_a,
            container="mp4",
        )
        asset_b = assets.begin_writing_asset(
            room_id="r_b",
            platform="抖音直播",
            anchor_name="Beta",
            title="take",
            file_path=file_b,
            container="mp4",
        )
        assets.finish_writing_asset(asset_a.id, [file_a])
        assets.finish_writing_asset(asset_b.id, [file_b])

        barrier = threading.Barrier(2)
        results: list[dict[str, Any]] = []
        errors: list[Exception] = []

        def worker(aid: str) -> None:
            try:
                barrier.wait(timeout=3.0)
                results.append(assets.move_assets([aid], str(dst_dir)))
            except Exception as exc:
                errors.append(exc)

        t1 = threading.Thread(target=worker, args=(asset_a.id,))
        t2 = threading.Thread(target=worker, args=(asset_b.id,))
        t1.start()
        t2.start()
        t1.join(timeout=10.0)
        t2.join(timeout=10.0)

        self.assertEqual([], errors)
        self.assertEqual(2, len(results))
        for res in results:
            self.assertEqual(1, len(res["moved"]))
        pub_a = assets.get_asset(asset_a.id)
        pub_b = assets.get_asset(asset_b.id)
        self.assertNotEqual(pub_a["file_path"], pub_b["file_path"])
        dest_files = sorted(p for p in dst_dir.iterdir() if p.is_file())
        self.assertEqual(2, len(dest_files))
        dest_hashes = {hashlib.sha256(p.read_bytes()).hexdigest() for p in dest_files}
        self.assertEqual({hash_a, hash_b}, dest_hashes)

    def test_cross_device_move_exdev_verifies_size_before_unlink(self) -> None:
        import errno
        from local_proxy import assets as assets_mod

        src_dir = self._data_dir / "exdev_src"
        dst_dir = self._data_dir / "exdev_dst"
        src_dir.mkdir(parents=True, exist_ok=True)
        dst_dir.mkdir(parents=True, exist_ok=True)
        src = src_dir / "clip.mp4"
        dst = dst_dir / "clip.mp4"
        src.write_bytes(b"EXDEV_PAYLOAD_12345")

        orig_publish = assets_mod._publish_no_overwrite
        orig_copy = assets_mod._copy_no_overwrite

        def fail_first_publish(s: Path, d: Path) -> None:
            if s == src:
                raise OSError(errno.EXDEV, "cross-device link")
            orig_publish(s, d)

        def fail_copy(*_args, **_kwargs):
            raise OSError("simulated disk error during copy")

        assets_mod._publish_no_overwrite = fail_first_publish  # type: ignore[assignment]
        assets_mod._copy_no_overwrite = fail_copy  # type: ignore[assignment]
        try:
            with self.assertRaises(OSError):
                assets_mod._move_no_overwrite(src, dst)
            self.assertTrue(src.is_file(), "Source must survive failed EXDEV copy")
            self.assertFalse(dst.exists())
        finally:
            assets_mod._publish_no_overwrite = orig_publish  # type: ignore[assignment]
            assets_mod._copy_no_overwrite = orig_copy  # type: ignore[assignment]

        assets_mod._publish_no_overwrite = fail_first_publish  # type: ignore[assignment]
        try:
            assets_mod._move_no_overwrite(src, dst)
            self.assertFalse(src.exists())
            self.assertEqual(b"EXDEV_PAYLOAD_12345", dst.read_bytes())
        finally:
            assets_mod._publish_no_overwrite = orig_publish  # type: ignore[assignment]

    def test_purge_part_files_preserves_unregistered_oba_temp_files_in_external_dir(self) -> None:
        ext_dir = self._data_dir / "external_shared"
        ext_dir.mkdir(parents=True, exist_ok=True)
        unreg_part = ext_dir / "other.oba.part"
        unreg_concat = ext_dir / "other.oba.concat.txt"
        user_part = ext_dir / "download.part"
        user_concat = ext_dir / "project.concat.txt"
        reg_orphan = ext_dir / "mine.oba.part"
        for p in (unreg_part, unreg_concat, user_part, user_concat, reg_orphan):
            p.write_text("temp", encoding="utf-8")

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        assets.add_directory(str(ext_dir), name="Shared", auto_scan=False)
        assets._register_temp_path(reg_orphan, "completed-or-gone")

        fresh = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cleaned = fresh.reconcile_on_startup(fresh.all_directory_paths())
        self.assertEqual(1, cleaned)
        self.assertFalse(reg_orphan.exists(), "Registered orphan owned by this instance must be cleaned")
        self.assertTrue(unreg_part.is_file(), "Unregistered .oba.part in external dir must be preserved")
        self.assertTrue(unreg_concat.is_file(), "Unregistered .oba.concat.txt in external dir must be preserved")
        self.assertTrue(user_part.is_file())
        self.assertTrue(user_concat.is_file())

    def test_rename_asset_rejects_companion_srt_collision(self) -> None:
        media_dir = self._data_dir / "rename_srt"
        media_dir.mkdir(parents=True, exist_ok=True)
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        assets.add_directory(str(media_dir), name="R", auto_scan=False)

        v1 = media_dir / "alpha.mp4"
        s1 = media_dir / "alpha.srt"
        s2 = media_dir / "beta.srt"
        v1.write_bytes(b"ALPHA")
        s1.write_text("ALPHA_SRT", encoding="utf-8")
        s2.write_text("BETA_SRT", encoding="utf-8")

        a1 = assets.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="A",
            title="alpha",
            file_path=v1,
            container="mp4",
            subtitle_path=s1,
        )
        assets.finish_writing_asset(a1.id, [v1])
        with self.assertRaises(ValueError):
            assets.rename_asset(a1.id, "beta")
        self.assertEqual("BETA_SRT", s2.read_text(encoding="utf-8"))
        self.assertTrue(v1.is_file())
        self.assertTrue(s1.is_file())

    def test_fair_polling_all_eight_rooms_with_max_concurrent_one_and_tail_goes_live(self) -> None:
        fixture_srv, fixture_url, stop_ev = self._start_flv_fixture()
        try:
            for limit in (1, 3):
                sub_dir = self._data_dir / f"b1_limit_{limit}"
                sub_dir.mkdir(parents=True, exist_ok=True)
                live_urls: set[str] = set()
                checked_urls: list[str] = []

                def resolve_fn(url: str, _q: str, _c: str, _p: str):
                    time.sleep(0.16)
                    checked_urls.append(url)
                    if url in live_urls:
                        return server_module.ResolveResult(
                            ok=True,
                            platform="自定义直播源",
                            is_live=True,
                            anchor_name=f"Host_{url.rsplit('/', 1)[-1]}",
                            selected_url=fixture_url,
                            selected_type="flv",
                            flv_url=fixture_url,
                        )
                    return server_module.ResolveResult(
                        ok=False,
                        platform="自定义直播源",
                        is_live=False,
                        error="offline",
                        error_code="offline",
                    )

                assets = AssetStore(sub_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
                cookies = PlatformCookieStore(sub_dir / "config")
                manager = RecorderManager(
                    sub_dir,
                    assets,
                    cookies,
                    resolve_fn,
                    lambda: self.ffmpeg,
                    lambda _u: "自定义直播源",
                )
                try:
                    manager.update_settings({"poll_interval_sec": 1, "max_concurrent_tasks": limit, "auto_remux_mp4": False})
                    room_urls = [f"https://live.example.com/room_{idx}" for idx in range(8)]
                    manager.add_tasks([{"room_url": u, "monitor_enabled": True} for u in room_urls])

                    deadline = time.monotonic() + 4.0
                    while time.monotonic() < deadline:
                        tasks = manager.snapshot()["tasks"]
                        if all(t["last_checked_at"] is not None for t in tasks):
                            break
                        time.sleep(0.05)

                    tasks = manager.snapshot()["tasks"]
                    self.assertTrue(
                        all(t["last_checked_at"] is not None for t in tasks),
                        f"Expected all 8 rooms checked under limit={limit}, got {[t['last_checked_at'] for t in tasks]}",
                    )
                    self.assertTrue(
                        all(t["error_code"] != "concurrency_limit" for t in tasks),
                        "Offline rooms must never be blocked with concurrency_limit",
                    )

                    live_urls.add(room_urls[-1])
                    rec_deadline = time.monotonic() + 4.0
                    while time.monotonic() < rec_deadline:
                        tail = next(t for t in manager.snapshot()["tasks"] if t["room_url"] == room_urls[-1])
                        if tail["state"] == "recording":
                            break
                        time.sleep(0.05)
                    tail = next(t for t in manager.snapshot()["tasks"] if t["room_url"] == room_urls[-1])
                    self.assertEqual("recording", tail["state"], f"Tail room failed to start recording under limit={limit}")
                finally:
                    manager.stop_all(wait=True, timeout=2.0, shutdown=True)
        finally:
            stop_ev.set()
            fixture_srv.shutdown()
            fixture_srv.server_close()

    def test_slow_room_does_not_block_fast_rooms_in_monitor_loop(self) -> None:
        counts: dict[str, int] = {}
        count_lock = threading.Lock()
        slow_release = threading.Event()

        def resolve_fn(url: str, _q: str, _c: str, _p: str):
            if url.endswith("/slow"):
                slow_release.wait(timeout=3.0)
            else:
                time.sleep(0.02)
            with count_lock:
                counts[url] = counts.get(url, 0) + 1
            return server_module.ResolveResult(
                ok=False,
                platform="自定义直播源",
                is_live=False,
                error="offline",
                error_code="offline",
            )

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            resolve_fn,
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager.update_settings({"poll_interval_sec": 1, "max_concurrent_tasks": 1})
            urls = [
                "https://live.example.com/slow",
                "https://live.example.com/fast1",
                "https://live.example.com/fast2",
                "https://live.example.com/fast3",
            ]
            manager.add_tasks([{"room_url": u, "monitor_enabled": True} for u in urls])

            deadline = time.monotonic() + 3.5
            while time.monotonic() < deadline:
                with count_lock:
                    if all(counts.get(u, 0) >= 2 for u in urls[1:]):
                        break
                time.sleep(0.05)

            with count_lock:
                for fast_u in urls[1:]:
                    self.assertGreaterEqual(counts.get(fast_u, 0), 2, f"{fast_u} should finish >= 2 rounds while slow room waits")
                self.assertEqual(0, counts.get(urls[0], 0), "Slow room must still be blocked")
        finally:
            slow_release.set()
            manager.stop_all(wait=True, timeout=2.0, shutdown=True)

    def test_switching_room_mode_to_paused_or_notify_stops_active_capture(self) -> None:
        fixture_srv, fixture_url, stop_ev = self._start_flv_fixture()
        try:
            assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
            cookies = PlatformCookieStore(self._data_dir / "config")
            manager = RecorderManager(
                self._data_dir,
                assets,
                cookies,
                lambda u, _q, _c, _p: server_module.ResolveResult(
                    ok=True,
                    platform="自定义直播源",
                    is_live=True,
                    anchor_name="PauseTest",
                    selected_url=fixture_url,
                    selected_type="flv",
                    flv_url=fixture_url,
                ),
                lambda: self.ffmpeg,
                lambda _u: "自定义直播源",
            )
            try:
                manager.update_settings({"format": "ts", "auto_remux_mp4": False, "poll_interval_sec": 1})
                room = manager.add_tasks([{"room_url": fixture_url, "monitor_enabled": True, "notify_enabled": True}])["snapshot"]["tasks"][0]
                rid = room["id"]

                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    snap = manager.snapshot()
                    if snap["active_recordings"] == 1 and snap["tasks"][0]["bytes_written"] > 0:
                        break
                    time.sleep(0.1)
                self.assertEqual(1, manager.snapshot()["active_recordings"])

                # Switch to paused -> active capture must stop immediately and finalize
                after_pause = manager.update_task(rid, {"monitor_enabled": False, "notify_enabled": False})
                self.assertEqual(0, after_pause["active_recordings"])
                self.assertEqual("idle", after_pause["tasks"][0]["state"])
                paused_bytes = after_pause["tasks"][0]["bytes_written"]
                time.sleep(0.8)
                self.assertEqual(paused_bytes, manager.snapshot()["tasks"][0]["bytes_written"])
                self.assertGreaterEqual(len(assets.list_assets()), 1)

                # Re-enable record_notify then switch to notify-only -> active capture must also stop immediately
                manager.update_task(rid, {"monitor_enabled": True, "notify_enabled": True})
                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    snap = manager.snapshot()
                    if snap["active_recordings"] == 1 and snap["tasks"][0]["bytes_written"] > 0:
                        break
                    time.sleep(0.1)
                self.assertEqual(1, manager.snapshot()["active_recordings"])

                after_notify = manager.update_task(rid, {"monitor_enabled": False, "notify_enabled": True})
                self.assertEqual(0, after_notify["active_recordings"])
                self.assertEqual("idle", after_notify["tasks"][0]["state"])
            finally:
                manager.stop_all(wait=True, timeout=2.0, shutdown=True)
        finally:
            stop_ev.set()
            fixture_srv.shutdown()
            fixture_srv.server_close()

    def test_begin_and_finish_save_failure_rollback_and_restart(self) -> None:
        fixture_srv, fixture_url, stop_ev = self._start_flv_fixture()
        try:
            assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
            cookies = PlatformCookieStore(self._data_dir / "config")
            manager = RecorderManager(
                self._data_dir,
                assets,
                cookies,
                lambda u, _q, _c, _p: server_module.ResolveResult(
                    ok=True,
                    platform="自定义直播源",
                    is_live=True,
                    anchor_name="C1Test",
                    selected_url=fixture_url,
                    selected_type="flv",
                    flv_url=fixture_url,
                ),
                lambda: self.ffmpeg,
                lambda _u: "自定义直播源",
            )
            try:
                manager.update_settings({"format": "ts", "auto_remux_mp4": False})
                rid = manager.add_tasks([{"room_url": fixture_url, "monitor_enabled": False}])["snapshot"]["tasks"][0]["id"]

                orig_save = assets._save_locked
                fail_flag = {"on": True}

                def flaky_save() -> None:
                    if fail_flag["on"]:
                        raise OSError("injected disk full on assets.json")
                    orig_save()

                assets._save_locked = flaky_save  # type: ignore[method-assign]
                started = manager.start_task_capture(rid, wait_resolve=True)
                self.assertFalse(started)
                self.assertEqual(0, assets.count(), "begin_writing_asset failure must roll back _assets")
                self.assertEqual(0, len(assets._ref_counts), "begin_writing_asset failure must roll back _ref_counts")
                self.assertEqual("error", manager.snapshot()["tasks"][0]["state"])

                # Now allow begin_writing_asset to succeed, then fail _save_locked during finish_writing_asset
                fail_flag["on"] = False
                self.assertTrue(manager.start_task_capture(rid, wait_resolve=True))
                deadline = time.monotonic() + 6.0
                while time.monotonic() < deadline:
                    snap = manager.snapshot()
                    if snap["tasks"][0]["bytes_written"] > 0:
                        break
                    time.sleep(0.1)

                fail_flag["on"] = True
                snap_stop = manager.control_task(rid, "stop")
                t0 = snap_stop["tasks"][0]
                self.assertEqual(0, snap_stop["active_recordings"], "finish failure must release capture slot")
                self.assertEqual("error", t0["state"])
                self.assertEqual("index_save_failed", t0["error_code"])
                self.assertTrue(any((self._data_dir / "recordings").rglob("*.ts")), "Recorded TS must survive save failure")

                stop_all_res = manager.stop_all(wait=True, timeout=2.0, shutdown=False)
                self.assertTrue(stop_all_res["ok"])
                self.assertEqual(0, stop_all_res["active_recordings"])

                # Clearing failure allows immediate restart of the same room
                fail_flag["on"] = False
                self.assertTrue(manager.start_task_capture(rid, wait_resolve=True))
                manager.control_task(rid, "stop")
            finally:
                manager.stop_all(wait=True, timeout=2.0, shutdown=True)
        finally:
            stop_ev.set()
            fixture_srv.shutdown()
            fixture_srv.server_close()

    def test_stop_all_reports_remaining_tasks_truthfully(self) -> None:
        from local_proxy.recorder import _ActiveCapture

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: server_module.ResolveResult(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            rid = manager.add_tasks([{"room_url": "https://live.example.com/rem", "monitor_enabled": False}])["snapshot"]["tasks"][0]["id"]
            manager._active_captures[rid] = _ActiveCapture(room_id=rid, generation=1, asset_id="stub")
            res = manager.stop_all(wait=False, timeout=1.0, shutdown=False)
            self.assertFalse(res["ok"])
            self.assertEqual(1, res["active_recordings"])
            self.assertEqual([rid], res["remaining_task_ids"])
            manager._active_captures.pop(rid, None)
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_prepare_delete_lease_blocks_concurrent_remux_and_partial_reconciles(self) -> None:
        media_dir = self._data_dir / "c3_dir"
        media_dir.mkdir(parents=True, exist_ok=True)
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        assets.add_directory(str(media_dir), name="C3", auto_scan=False)

        v1 = self._make_media(media_dir / "c3_video.ts", fmt="ts", duration=1.0)
        s1 = media_dir / "c3_video.srt"
        s1.write_text("1\n00:00:00,000 --> 00:00:01,000\nSUB\n", encoding="utf-8")

        a1 = assets.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="C3",
            title="c3",
            file_path=v1,
            container="ts",
            subtitle_path=s1,
        )
        assets.finish_writing_asset(a1.id, [v1])

        prep = assets.prepare_delete_asset(a1.id)
        self.assertTrue(prep["ok"])
        lease_id = prep["lease_id"]
        # Companion .srt appears before primary video file
        self.assertEqual(str(s1), prep["file_paths"][0])
        self.assertEqual(str(v1), prep["file_paths"][-1])
        with self.assertRaises(AssetBusyError):
            assets.remux_asset_to_mp4(a1.id)

        assets.abort_delete_asset(a1.id, lease_id=lease_id)
        prep2 = assets.prepare_delete_asset(a1.id)
        v1.unlink()
        partial = assets.commit_delete_asset(
            a1.id,
            lease_id=prep2["lease_id"],
            trashed_paths=[str(v1)],
            failed_paths=[str(s1)],
        )
        self.assertFalse(partial["ok"])
        self.assertTrue(partial["partial"])
        self.assertIn(a1.id, assets._missing_ids)
        self.assertTrue(partial["asset"]["has_subtitles"])
        self.assertIn("部分删除", partial["asset"]["post_error"])

    def test_shutdown_during_long_h264_remux_preserves_raw_and_resumes_on_startup(self) -> None:
        import hashlib

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: server_module.ResolveResult(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        raw_ts = self._data_dir / "recordings" / "long_h264_test.ts"
        raw_ts.parent.mkdir(parents=True, exist_ok=True)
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
                "testsrc2=size=1280x720:rate=30:duration=10",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=10",
                "-c:v",
                "mpeg2video",
                "-q:v",
                "8",
                "-c:a",
                "aac",
                "-f",
                "mpegts",
                str(raw_ts),
            ],
            check=True,
            capture_output=True,
            timeout=30,
        )
        raw_hash = hashlib.sha256(raw_ts.read_bytes()).hexdigest()
        asset = assets.begin_writing_asset(
            room_id="r_c4",
            platform="自定义直播源",
            anchor_name="C4Anchor",
            title="c4_long",
            file_path=raw_ts,
            container="ts",
        )
        assets.finish_writing_asset(asset.id, [raw_ts])

        t = threading.Thread(
            target=manager._run_remux_batch,
            args=([asset.id], True, True, "r_c4"),
            daemon=True,
        )
        manager._post_threads.add(t)
        t.start()

        # Wait until FFmpeg child process is registered in _active_post_procs
        wait_proc_deadline = time.monotonic() + 5.0
        while time.monotonic() < wait_proc_deadline:
            if asset.id in assets._active_post_procs:
                break
            time.sleep(0.02)
        self.assertIn(asset.id, assets._active_post_procs)

        stop_res = manager.stop_all(wait=True, timeout=1.0, shutdown=True)
        self.assertTrue(stop_res["ok"])
        self.assertTrue(raw_ts.is_file())
        self.assertEqual(raw_hash, hashlib.sha256(raw_ts.read_bytes()).hexdigest())
        self.assertEqual([], list(raw_ts.parent.glob("*.oba.part")))

        persisted = assets.get_asset(asset.id)
        self.assertEqual("ready", persisted["status"])
        self.assertIsInstance(persisted.get("pending_remux"), dict)

        # Fresh restart automatically resumes pending_remux cleanly
        assets2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies2 = PlatformCookieStore(self._data_dir / "config")
        manager2 = RecorderManager(
            self._data_dir,
            assets2,
            cookies2,
            lambda u, _q, _c, _p: server_module.ResolveResult(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager2.reconcile_on_startup()
            resume_deadline = time.monotonic() + 25.0
            while time.monotonic() < resume_deadline:
                cur = assets2.get_asset(asset.id)
                if cur["container"] == "mp4" and cur["status"] == "ready" and not cur.get("pending_remux"):
                    break
                time.sleep(0.2)
            cur = assets2.get_asset(asset.id)
            self.assertEqual("mp4", cur["container"])
            self.assertIsNone(cur.get("pending_remux"))
            self.assertTrue(Path(cur["file_path"]).is_file())
        finally:
            manager2.stop_all(wait=True, timeout=4.0, shutdown=True)

    def test_10000_assets_concurrent_search_keeps_snapshot_under_200ms(self) -> None:
        from local_proxy.assets import MediaAsset

        assets = AssetStore(self._data_dir, lambda: "", lambda: "")
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: "",
            lambda _u: "抖音直播",
        )
        base_dir = self._data_dir / "recordings"
        now = time.time()
        with assets._lock:
            for idx in range(9999):
                aid = f"m10k_{idx:05d}"
                assets._assets[aid] = MediaAsset(
                    id=aid,
                    room_id="r1",
                    platform="抖音直播",
                    anchor_name=f"主播_{idx % 50}",
                    title=f"日常录播 {idx}",
                    file_path=str(base_dir / "抖音直播" / f"主播_{idx % 50}" / f"clip_{idx}.mp4"),
                    container="mp4",
                    status="ready",
                    tags=[f"tag_{idx % 10}"],
                    size_bytes=1024,
                    duration_sec=10.0,
                    created_at=now - idx,
                    updated_at=now,
                )
            assets._assets["m10k_needle"] = MediaAsset(
                id="m10k_needle",
                room_id="r1",
                platform="B站直播",
                anchor_name="特殊目标",
                title="unique_needle_stream",
                file_path=str(base_dir / "B站直播" / "特殊目标" / "unique_needle_stream.mp4"),
                container="mp4",
                status="ready",
                tags=["高光"],
                size_bytes=2048,
                duration_sec=20.0,
                created_at=now + 1,
                updated_at=now,
            )

        search_res: dict[str, Any] = {}
        search_elapsed = {"sec": 0.0}

        def run_search() -> None:
            t0 = time.perf_counter()
            search_res["data"] = assets.list_assets_with_facets(q="unique_needle_stream")
            search_elapsed["sec"] = time.perf_counter() - t0

        th = threading.Thread(target=run_search)
        snap_latencies_ms: list[float] = []
        th.start()
        while th.is_alive():
            t0 = time.perf_counter()
            snap = manager.snapshot()
            snap_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            self.assertEqual(10000, snap["asset_count"])
            time.sleep(0.002)
        th.join(timeout=5.0)
        max_snap_ms = max(snap_latencies_ms) if snap_latencies_ms else 0.0
        print(
            f"[BENCHMARK] 10000-asset search={search_elapsed['sec'] * 1000:.2f}ms, max concurrent snapshot={max_snap_ms:.2f}ms",
            flush=True,
        )
        self.assertEqual(1, len(search_res["data"]["assets"]))
        self.assertEqual("m10k_needle", search_res["data"]["assets"][0]["id"])
        self.assertLess(search_elapsed["sec"], 1.0)
        self.assertLess(max_snap_ms, 200.0)

    def test_empty_and_missing_field_resolver_output_never_triggers_false_offline(self) -> None:
        assets = AssetStore(self._data_dir, lambda: "", lambda: "")
        cookies = PlatformCookieStore(self._data_dir / "config")
        notifier = PushPlusNotifier(self._data_dir, self._data_dir / "config", burst_merge_sec=0.05)

        seq_responses = [
            {"is_live": True, "anchor_name": "E1主播", "title": "第一场", "flv_url": "http://127.0.0.1/live.flv"},
            None,
            {},
            {"is_live": True, "anchor_name": "E1主播", "title": "第一场续", "flv_url": "http://127.0.0.1/live.flv"},
            {"is_live": False, "anchor_name": "E1主播"},
            {"is_live": False, "anchor_name": "E1主播"},
            {"is_live": True, "anchor_name": "E1主播", "title": "第二场", "flv_url": "http://127.0.0.1/live2.flv"},
        ]
        idx_ref = {"i": 0}
        orig_load = server_module.load_recorder_modules
        server_module.load_recorder_modules = lambda: (SimpleNamespace(), SimpleNamespace(), SimpleNamespace(handle_proxy_addr=lambda x: x or None))  # type: ignore[assignment]
        orig_resolvers = server_module.PLATFORM_RESOLVERS

        async def mock_bili(_settings, _proxy, _spider, _stream):
            val = seq_responses[idx_ref["i"]]
            idx_ref["i"] += 1
            return val

        server_module.PLATFORM_RESOLVERS = (
            server_module.PlatformResolver("B站直播", ("live.bilibili.com/",), mock_bili),
        )

        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda url, q, c, p: server_module.asyncio.run(
                server_module.resolve_platform_stream_async(
                    server_module.ProxySettings(room_url=url, quality=q, cookie=c, upstream_proxy=p)
                )
            ),
            lambda: "",
            lambda _u: "B站直播",
            notifier=notifier,
        )
        try:
            notifier.update_config({"enabled": True, "token": "tok_e1", "notify_on_live_start": True, "cooldown_sec": 0})
            rid = manager.add_tasks([{"room_url": "https://live.bilibili.com/12345", "monitor_enabled": False, "notify_enabled": True}])["snapshot"]["tasks"][0]["id"]
            manager.monitor_running = True

            def wait_hist_count(expected: int) -> None:
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    if len(notifier.get_history()) >= expected:
                        return
                    time.sleep(0.03)

            # Step 0: live -> 1st notification
            manager._probe_room_notify_only(rid)
            wait_hist_count(1)
            self.assertEqual(1, len(notifier.get_history()))

            # Steps 1 & 2: None and {} -> unknown, must NOT clear notified_current_live
            manager._probe_room_notify_only(rid)
            manager._probe_room_notify_only(rid)
            # Step 3: live again -> STILL deduplicated!
            manager._probe_room_notify_only(rid)
            time.sleep(0.15)
            self.assertEqual(1, len(notifier.get_history()))

            # Steps 4 & 5: explicit is_live=False twice -> re-arms!
            manager._probe_room_notify_only(rid)
            manager._probe_room_notify_only(rid)
            # Step 6: live again -> 2nd notification queued!
            manager._probe_room_notify_only(rid)
            wait_hist_count(2)
            self.assertEqual(2, len(notifier.get_history()))
        finally:
            server_module.PLATFORM_RESOLVERS = orig_resolvers
            server_module.load_recorder_modules = orig_load
            manager.stop_all(wait=True, timeout=2.0, shutdown=True)
            notifier.stop()

    def test_nonzero_ffmpeg_exit_with_ready_assets_logs_interruption_warning(self) -> None:
        from local_proxy.recorder import _ActiveCapture

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager.update_settings({"auto_remux_mp4": False})
            rid = manager.add_tasks([{"room_url": "https://live.example.com/r07", "monitor_enabled": False}])["snapshot"]["tasks"][0]["id"]
            ts_file = self._make_media(self._data_dir / "recordings" / "partial_r07.ts", fmt="ts", duration=1.0)
            asset = assets.begin_writing_asset(
                room_id=rid,
                platform="自定义直播源",
                anchor_name="R07",
                title="r07",
                file_path=ts_file,
                container="ts",
            )
            fake_proc = SimpleNamespace(
                poll=lambda: 1,
                returncode=1,
                stdin=None,
                stderr=None,
            )
            ctx = _ActiveCapture(
                room_id=rid,
                generation=0,
                asset_id=asset.id,
                process=fake_proc,  # type: ignore[arg-type]
                output_dir=ts_file.parent,
                single_file=ts_file,
                started_mono=time.monotonic(),
                stop_requested=False,
            )
            manager._active_captures[rid] = ctx
            manager._watch_capture_worker(rid, ctx)

            snap = manager.snapshot()
            self.assertTrue(any(l["level"] == "warn" and "意外中断" in l["message"] for l in snap["logs"]))
            self.assertTrue(any(e["kind"] == "recording_finished" and "意外中断" in e["message"] for e in snap["events"]))
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_r3_1_capture_and_subtitle_never_overwrite_existing_paths(self) -> None:
        import hashlib

        flv_bytes = _build_flv_bytes(self.ffmpeg, duration_sec=2)

        class _StaticFlvHandler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                self.send_response(200)
                self.send_header("Content-Type", "video/x-flv")
                self.end_headers()
                try:
                    self.wfile.write(flv_bytes)
                    self.wfile.flush()
                except OSError:
                    pass

            def log_message(self, *_args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _StaticFlvHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        stream_url = f"http://127.0.0.1:{srv.server_address[1]}/live.flv"

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        resolve_live = lambda _u, _q, _c, _p: SimpleNamespace(
            ok=True,
            is_live=True,
            platform="自定义直播源",
            anchor_name="不覆写主播",
            title="同秒冲突",
            flv_url=stream_url,
            hls_url="",
            record_url=stream_url,
            codec="h264",
            selected_type="flv",
        )
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            resolve_live,
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager.update_settings({"auto_remux_mp4": False, "generate_subtitles": True, "folder_by_platform": False})
            rid = manager.add_tasks([{"room_url": "https://live.example.com/r3_1", "monitor_enabled": False}])["snapshot"]["tasks"][0]["id"]
            rec_dir = self._data_dir / "recordings"
            rec_dir.mkdir(parents=True, exist_ok=True)
            stem, pre_primary, pre_srt, reserved = assets.reserve_capture_paths(
                rec_dir, "same_stem", "ts", split=False, include_subtitle=True
            )
            self.assertEqual("same_stem", stem)
            self._make_media(pre_primary, fmt="ts", duration=1.0)
            assert pre_srt is not None
            pre_srt.write_text("1\n00:00:00,000 --> 00:00:01,000\nseed\n\n", encoding="utf-8")
            assets.release_reserved_paths(reserved)
            old_sha = hashlib.sha256(pre_primary.read_bytes()).hexdigest()
            old_srt = pre_srt.read_text(encoding="utf-8")

            # Direct reservation on colliding stem must skip pre_primary and assign same_stem_1
            stem2, p2, s2, res2 = assets.reserve_capture_paths(
                rec_dir, "same_stem", "ts", split=False, include_subtitle=True
            )
            self.assertNotEqual(pre_primary, p2)
            self.assertNotEqual(pre_srt, s2)
            self.assertEqual("same_stem_1", stem2)
            assets.release_reserved_paths(res2)

            # Live FFmpeg command uses -n and stages into an OS-exclusive session dir
            cmd, ctx, primary_path, srt_path, _fmt = manager._build_capture_plan(
                manager.tasks[rid],
                resolve_live("", "", "", ""),
                "",
            )
            self.assertIn("-n", cmd)
            self.assertIsNotNone(ctx.session_dir)
            assert ctx.session_dir is not None
            self.assertTrue(ctx.session_dir.is_dir())
            self.assertTrue(ctx.session_dir.name.startswith(".oba_session_"))
            assets.cleanup_capture_session_dir(ctx.session_dir)

            # Direct real capture run + begin_writing_asset ownership rejection
            started = manager.control_task(rid, "start")
            self.assertEqual("started", started["action_status"])
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                if manager.active_recording_count() == 0 and any(a["status"] == "ready" for a in assets.list_assets()):
                    break
                time.sleep(0.1)
            new_assets = assets.list_assets()
            self.assertGreaterEqual(len(new_assets), 1)
            with self.assertRaises(FileExistsError):
                assets.begin_writing_asset(
                    room_id="other",
                    platform="自定义直播源",
                    anchor_name="Other",
                    title="other",
                    file_path=Path(new_assets[0]["file_path"]),
                    container="ts",
                )
            self.assertEqual(old_sha, hashlib.sha256(pre_primary.read_bytes()).hexdigest())
            self.assertEqual(old_srt, pre_srt.read_text(encoding="utf-8"))
            self.assertTrue(assets.probe_media(Path(new_assets[0]["file_path"]))["size_bytes"] > 0)
        finally:
            manager.stop_all(wait=True, timeout=2.0, shutdown=True)
            srv.shutdown()
            srv.server_close()

    def test_r3_2_r3_4_stop_survives_save_failure_and_pause_monitors_toggle(self) -> None:
        srv, stream_url, stop_ev = self._start_flv_fixture()
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        resolve_live = lambda u, _q, _c, _p: (
            SimpleNamespace(
                ok=False,
                is_live=False,
                platform="自定义直播源",
                anchor_name="离线等待",
                error="未开播",
                error_code="offline",
            )
            if "r3_2_c" in u
            else SimpleNamespace(
                ok=True,
                is_live=True,
                platform="自定义直播源",
                anchor_name="停录持久化",
                title="live",
                flv_url=stream_url,
                hls_url="",
                record_url=stream_url,
                codec="h264",
                selected_type="flv",
            )
        )
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            resolve_live,
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager.update_settings({"auto_remux_mp4": False})
            res = manager.add_tasks([
                {"room_url": "https://live.example.com/r3_2_a", "monitor_enabled": False},
                {"room_url": "https://live.example.com/r3_2_b", "monitor_enabled": False},
                {"room_url": "https://live.example.com/r3_2_c", "monitor_enabled": False},
            ])
            tid_a = res["snapshot"]["tasks"][0]["id"]
            tid_b = res["snapshot"]["tasks"][1]["id"]
            tid_c = res["snapshot"]["tasks"][2]["id"]
            manager.control_task(tid_a, "start")
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and manager.active_recording_count() == 0:
                time.sleep(0.05)
            self.assertEqual(1, manager.active_recording_count())

            orig_save = manager._save_tasks_locked

            def fail_save() -> None:
                import errno
                raise OSError(errno.ENOSPC, "No space left on device")

            manager._save_tasks_locked = fail_save  # type: ignore[method-assign]
            try:
                upd = manager.update_task(tid_a, {"monitor_enabled": False})
                self.assertTrue(upd["stopped"])
                self.assertFalse(upd["settings_saved"])
                self.assertIn("No space left", upd["config_save_error"])
                self.assertEqual(0, manager.active_recording_count())

                # Start tid_b then stop_task with failing save
                manager.control_task(tid_b, "start")
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline and manager.active_recording_count() == 0:
                    time.sleep(0.05)
                ctrl_stop = manager.control_task(tid_b, "stop")
                self.assertTrue(ctrl_stop["stopped"])
                self.assertFalse(ctrl_stop["settings_saved"])
                self.assertIn("No space left", ctrl_stop["config_save_error"])
                self.assertEqual(0, manager.active_recording_count())
            finally:
                manager._save_tasks_locked = orig_save  # type: ignore[method-assign]

            # R3-4: stop_all(pause_monitors=False) preserves non-recording auto-record rooms; pause_monitors=True clears all
            manager.update_task(tid_a, {"monitor_enabled": True})
            manager.update_task(tid_c, {"monitor_enabled": True})
            manager.control_task(tid_a, "start")
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and manager.active_recording_count() == 0:
                time.sleep(0.05)
            keep_res = manager.stop_all(pause_monitors=False)
            self.assertTrue(keep_res["ok"])
            self.assertFalse(keep_res["paused_monitors"])
            self.assertEqual(1, keep_res["auto_record_remaining"])

            manager.control_task(tid_a, "start")
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and manager.active_recording_count() == 0:
                time.sleep(0.05)
            pause_res = manager.stop_all(pause_monitors=True)
            self.assertTrue(pause_res["ok"])
            self.assertTrue(pause_res["paused_monitors"])
            self.assertEqual(0, pause_res["auto_record_remaining"])
        finally:
            stop_ev.set()
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)
            srv.shutdown()
            srv.server_close()

    def test_r3_5_and_obs3_manual_start_during_probe_reuses_result_and_updates_completion(self) -> None:
        srv, stream_url, stop_ev = self._start_flv_fixture()
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        notifier = PushPlusNotifier(self._data_dir, self._data_dir / "config", burst_merge_sec=0.05)
        entered = threading.Event()
        release = threading.Event()
        resolve_calls = 0

        def slow_resolve(_u, _q, _c, _p):
            nonlocal resolve_calls
            resolve_calls += 1
            entered.set()
            release.wait(timeout=4.0)
            return SimpleNamespace(
                ok=True,
                is_live=True,
                platform="自定义直播源",
                anchor_name="复用解析主播",
                title="复用",
                flv_url=stream_url,
                hls_url="",
                record_url=stream_url,
                codec="h264",
                selected_type="flv",
            )

        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            slow_resolve,
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
            notifier=notifier,
        )
        try:
            manager.update_settings({"auto_remux_mp4": False})
            rid = manager.add_tasks([
                {"room_url": "https://live.example.com/r3_5", "monitor_enabled": False, "notify_enabled": True}
            ])["snapshot"]["tasks"][0]["id"]

            t_probe = threading.Thread(target=lambda: manager._probe_room_notify_only(rid))
            t_probe.start()
            self.assertTrue(entered.wait(timeout=2.0))

            manual_box: dict[str, object] = {}
            t_manual = threading.Thread(target=lambda: manual_box.update(manager.control_task(rid, "start")))
            t_manual.start()
            time.sleep(0.15)
            release.set()
            t_probe.join(timeout=3.0)
            t_manual.join(timeout=5.0)

            self.assertEqual(1, resolve_calls, "Manual start during probe must reuse the in-flight resolve result")
            self.assertEqual("started", manual_box.get("action_status"))
            self.assertEqual(1, manager.active_recording_count())
            snap = manager.snapshot()
            self.assertIsNotNone(snap["tasks"][0]["last_check_completed_at"])

            already = manager.control_task(rid, "start")
            self.assertEqual("already_recording", already["action_status"])
            self.assertTrue(bool(already["action_message"]))
        finally:
            stop_ev.set()
            release.set()
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)
            notifier.stop()
            srv.shutdown()
            srv.server_close()

    def test_r3_6_remux_prep_save_failure_rolls_back_status_and_allows_retry(self) -> None:
        raw_ts = self._make_media(self._data_dir / "recordings" / "prep_fail.ts", "ts")
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        asset = store.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="Rollback",
            title="prep",
            file_path=raw_ts,
            container="ts",
        )
        store.finish_writing_asset(asset.id, [raw_ts])

        orig_save = store._save_locked
        fail_next = True

        def flaky_save() -> None:
            nonlocal fail_next
            if fail_next:
                fail_next = False
                raise OSError("simulated disk error during prep")
            orig_save()

        store._save_locked = flaky_save  # type: ignore[method-assign]
        with self.assertRaises(OSError):
            store.remux_asset_to_mp4(asset.id, delete_raw=False)

        after_fail = store.get_asset(asset.id)
        self.assertEqual("ready", after_fail["status"])
        self.assertEqual(0, after_fail["post_progress"])
        self.assertIsNone(after_fail.get("pending_remux"))
        self.assertEqual(0, store._ref_counts.get(asset.id, 0))

        remuxed = store.remux_asset_to_mp4(asset.id, delete_raw=False)
        self.assertEqual("mp4", remuxed["container"])
        self.assertEqual("ready", remuxed["status"])

    def test_r3_7_companion_raw_path_moves_and_subfolder_rename_delete(self) -> None:
        rec_dir = self._data_dir / "recordings"
        sub_a = rec_dir / "sub_a"
        sub_b = rec_dir / "sub_b"
        sub_a.mkdir(parents=True, exist_ok=True)
        sub_b.mkdir(parents=True, exist_ok=True)

        raw_in_a = self._make_media(sub_a / "comp.ts", "ts")
        mp4_in_root = self._make_media(rec_dir / "comp.mp4", "mp4")
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        a_comp = store.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="Comp",
            title="comp",
            file_path=raw_in_a,
            container="ts",
        )
        store.finish_writing_asset(a_comp.id, [raw_in_a])
        with store._lock:
            item = store._assets[a_comp.id]
            item.file_path = str(mp4_in_root)
            item.raw_path = str(raw_in_a)
            item.container = "mp4"
            store._save_locked()

        # list_directories and delete_subfolder dry-run must count raw_path companion inside sub_a
        subfolders = {
            s["name"]: s
            for root_node in store.list_directories()
            for s in root_node.get("subfolders", [])
        }
        self.assertEqual(1, subfolders["sub_a"]["companion_count"])
        dry = store.delete_subfolder(str(sub_a), dry_run=True)
        self.assertEqual(0, dry["primary_affected_count"])
        self.assertEqual(1, dry["companion_affected_count"])

        # rename_subfolder updates companion raw_path prefix too
        ren = store.rename_subfolder(str(sub_a), "sub_a_renamed")
        self.assertTrue(ren["ok"])
        renamed_dir = rec_dir / "sub_a_renamed"
        self.assertEqual(str(renamed_dir / "comp.ts"), store.get_asset(a_comp.id)["raw_path"])

        # move_assets moves BOTH primary file_path and companion raw_path to sub_b
        moved = store.move_assets([a_comp.id], str(sub_b))
        self.assertEqual(1, len(moved["moved"]))
        got = store.get_asset(a_comp.id)
        self.assertTrue(Path(got["file_path"]).is_file())
        self.assertTrue(Path(got["raw_path"]).is_file())
        self.assertEqual(sub_b, Path(got["file_path"]).parent)
        self.assertEqual(sub_b, Path(got["raw_path"]).parent)

    def test_r3_8_strict_delete_lease_http_409_and_idempotent_commit(self) -> None:
        raw_ts = self._make_media(self._data_dir / "recordings" / "lease.ts", "ts")
        sub = self._data_dir / "recordings" / "dest"
        sub.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        asset = store.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="Lease",
            title="lease",
            file_path=raw_ts,
            container="ts",
        )
        store.finish_writing_asset(asset.id, [raw_ts])

        prep = store.prepare_delete_asset(asset.id)
        lease_id = prep["lease_id"]
        # Force expire lease to verify AssetLeaseError + ref_count cleanup
        with store._lock:
            store._delete_leases[lease_id].expires_at = time.monotonic() - 1.0
        with self.assertRaises(AssetLeaseError):
            store.commit_delete_asset(asset.id, lease_id=lease_id)
        self.assertEqual(0, store._ref_counts.get(asset.id, 0))

        # Acquire fresh lease, commit once, then retry commit -> idempotent ok: True
        prep2 = store.prepare_delete_asset(asset.id)
        lease2 = prep2["lease_id"]
        c1 = store.commit_delete_asset(asset.id, lease_id=lease2, permanent=True)
        self.assertTrue(c1["ok"])
        c2 = store.commit_delete_asset(asset.id, lease_id=lease2, permanent=True)
        self.assertTrue(c2["ok"])

        # HTTP endpoint 409 with error_code == "lease_expired" on invalid lease
        ts2 = self._make_media(self._data_dir / "recordings" / "lease_http.ts", "ts")
        a2 = store.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="LeaseHttp",
            title="http",
            file_path=ts2,
            container="ts",
        )
        store.finish_writing_asset(a2.id, [ts2])
        orig_store = server_module.ASSET_STORE
        server_module.ASSET_STORE = store
        srv, base = _start_server()
        try:
            req = Request(
                f"{base}/api/recorder/assets/delete",
                data=json.dumps({"id": a2.id, "phase": "commit", "lease_id": "missing-lease"}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with self.assertRaises(HTTPError) as ctx:
                urlopen(req, timeout=10)
            self.assertEqual(409, ctx.exception.code)
            try:
                err_body = json.loads(ctx.exception.read().decode("utf-8"))
            finally:
                ctx.exception.close()
            self.assertEqual("lease_expired", err_body["error_code"])
        finally:
            srv.shutdown()
            srv.server_close()
            server_module.ASSET_STORE = orig_store

    def test_r3_9_offline_pending_remux_preserved_and_resumes_after_scan(self) -> None:
        import shutil

        offline_root = self._data_dir / "ext_drive"
        ts_path = self._make_media(offline_root / "remux_later.ts", "ts")
        backup_ts = self._data_dir / "backup_later.ts"
        shutil.copy2(ts_path, backup_ts)

        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        store.add_directory(str(offline_root), name="External", auto_scan=False)
        asset = store.begin_writing_asset(
            room_id="r1",
            platform="抖音直播",
            anchor_name="OfflineRemux",
            title="later",
            file_path=ts_path,
            container="ts",
        )
        store.finish_writing_asset(asset.id, [ts_path])
        with store._lock:
            item = store._assets[asset.id]
            item.status = "processing"
            item.pending_remux = {"reencode_h264": False, "delete_raw": False}
            store._save_locked()

        # Simulate offline directory when app restarts
        shutil.rmtree(offline_root)
        store2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        store2.reconcile_on_startup()
        got = store2.get_asset(asset.id)
        self.assertEqual("ready", got["status"])
        self.assertIsNotNone(got["pending_remux"])
        self.assertIn("不可访问", got["post_error"])

        # Reconnect drive -> scan + resume_pending_remux_jobs completes the MP4 remux
        offline_root.mkdir(parents=True, exist_ok=True)
        shutil.copy2(backup_ts, ts_path)
        store2.scan_directories(prune_missing=True)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            store2,
            cookies,
            lambda _u, _q, _c, _p: None,
            lambda: self.ffmpeg,
            lambda _u: "抖音直播",
        )
        try:
            resumed = manager.resume_pending_remux_jobs()
            self.assertEqual(1, resumed)
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                cur = store2.get_asset(asset.id)
                if cur["container"] == "mp4" and cur["status"] == "ready":
                    break
                time.sleep(0.1)
            cur = store2.get_asset(asset.id)
            self.assertEqual("mp4", cur["container"])
            self.assertEqual("ready", cur["status"])

            # disk_status(target_dir) checks target_dir even before it's saved as default
            disk_info = manager.disk_status(offline_root)
            self.assertEqual(str(offline_root), disk_info["save_dir"])
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_r3_10_and_obs4_tristate_none_and_channel_options_masking(self) -> None:
        from local_proxy.notifier import mask_secret
        from local_proxy.recorder import _resolve_to_tristate_live
        from local_proxy.server import normalize_platform_stream_info

        norm = normalize_platform_stream_info(
            {"is_live": None, "anchor_name": "Unknown"},
            "测试平台",
            "https://live.example.com/none",
        )
        self.assertTrue(norm.get("_status_unknown"))
        self.assertIsNone(_resolve_to_tristate_live(SimpleNamespace(ok=False, **norm)))

        cfg = PushPlusConfig()
        cfg.token = "tok_12345678"
        cfg.channels = ["wechat", "webhook", "cp"]
        cfg.channel_options = {"webhook": "secret_hook_99", "cp": "secret_cp_88"}
        pub = cfg.to_public_dict()
        self.assertEqual({}, pub["channel_options"])
        self.assertEqual({"webhook": True, "cp": True}, pub["channel_options_configured"])
        self.assertEqual(mask_secret("secret_hook_99"), pub["channel_options_preview"]["webhook"])
        self.assertNotIn("secret_hook_99", json.dumps(pub, ensure_ascii=False))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            notifier = PushPlusNotifier(root, root / "cfg", burst_merge_sec=0.05)
            try:
                notifier.update_config({
                    "token": "tok_12345678",
                    "channels": ["wechat", "webhook", "cp"],
                    "channel_options": {"webhook": "secret_hook_99", "cp": "secret_cp_88"},
                })
                # Blank update must preserve existing secrets
                notifier.update_config({"channel_options": {"webhook": "", "cp": ""}})
                with notifier._lock:
                    self.assertEqual("secret_hook_99", notifier._config.channel_options["webhook"])
                    self.assertEqual("secret_cp_88", notifier._config.channel_options["cp"])

                # Selective clear removes only webhook
                res = notifier.update_config({"clear_channel_options": ["webhook"]})
                self.assertEqual({"webhook": False, "cp": True}, res["config"]["channel_options_configured"])
            finally:
                notifier.stop()

    def test_r4_p1_1_split_and_single_late_arrival_never_overwrite_or_adopt_foreign_file(self) -> None:
        import hashlib

        flv_5s = _build_flv_bytes(self.ffmpeg, duration_sec=5)
        release_stream = threading.Event()

        class _LiveSplitHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "video/x-flv")
                self.end_headers()
                try:
                    self.wfile.write(flv_5s)
                    self.wfile.flush()
                    release_stream.wait(timeout=8.0)
                except OSError:
                    return

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _LiveSplitHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        stream_url = f"http://127.0.0.1:{srv.server_address[1]}/live.flv"

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        resolve_live = lambda _u, _q, _c, _p: SimpleNamespace(
            ok=True,
            is_live=True,
            platform="自定义直播源",
            anchor_name="分段防覆盖",
            title="race",
            flv_url=stream_url,
            hls_url="",
            record_url=stream_url,
            codec="h264",
            selected_type="flv",
        )
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            resolve_live,
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager.update_settings({
                "auto_remux_mp4": False,
                "generate_subtitles": True,
                "folder_by_platform": False,
                "folder_by_author": False,
                "split_enabled": True,
                "split_seconds": 1,
            })
            manager.settings.split_seconds = 1
            rid = manager.add_tasks([{"room_url": "https://live.example.com/r4_p1_1", "monitor_enabled": False}])["snapshot"]["tasks"][0]["id"]
            publish_dir = self._data_dir / "recordings"
            publish_dir.mkdir(parents=True, exist_ok=True)

            manager._new_capture_session_id = lambda: "fixed01"  # type: ignore[method-assign]
            now_prefix = None
            orig_build = manager._build_capture_plan

            def fixed_build(task, res_info, proxy_addr):
                nonlocal now_prefix
                cmd, ctx, p_path, s_path, fmt = orig_build(task, res_info, proxy_addr)
                assert ctx.session_dir is not None
                now_prefix = p_path.stem.rsplit("_000", 1)[0]
                return cmd, ctx, p_path, s_path, fmt

            manager._build_capture_plan = fixed_build  # type: ignore[method-assign]
            started = manager.control_task(rid, "start")
            self.assertEqual("started", started["action_status"])
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and manager.active_recording_count() == 0:
                time.sleep(0.05)
            self.assertIsNotNone(now_prefix)
            assert now_prefix is not None

            # Seed conflicting 000, 000.srt, 001 directly into publish_dir WHILE capture runs in .oba_session_*
            seed0 = self._make_media(publish_dir / f"{now_prefix}_000.ts", fmt="ts", duration=1.0)
            seed0_srt = seed0.with_suffix(".srt")
            seed0_srt.write_text("1\n00:00:00,000 --> 00:00:01,000\nforeign0\n\n", encoding="utf-8")
            seed1 = self._make_media(publish_dir / f"{now_prefix}_001.ts", fmt="ts", duration=1.0)
            sha0 = hashlib.sha256(seed0.read_bytes()).hexdigest()
            sha1 = hashlib.sha256(seed1.read_bytes()).hexdigest()
            srt0_text = seed0_srt.read_text(encoding="utf-8")

            # Wait until real FFmpeg has rotated to >= 2 segments inside .oba_session_*
            with manager._lock:
                active_ctx = manager._active_captures.get(rid)
                session_dir_path = active_ctx.session_dir if active_ctx else None
            self.assertIsNotNone(session_dir_path)
            assert session_dir_path is not None
            seg_deadline = time.monotonic() + 10.0
            while time.monotonic() < seg_deadline:
                if len(list(session_dir_path.glob("*.ts"))) >= 2:
                    break
                time.sleep(0.1)
            self.assertGreaterEqual(len(list(session_dir_path.glob("*.ts"))), 2)
            seed2 = self._make_media(publish_dir / f"{now_prefix}_002.ts", fmt="ts", duration=1.0)
            sha2 = hashlib.sha256(seed2.read_bytes()).hexdigest()
            release_stream.set()

            fin_deadline = time.monotonic() + 8.0
            while time.monotonic() < fin_deadline and manager.active_recording_count() > 0:
                time.sleep(0.05)
            manager.control_task(rid, "stop")
            self.assertEqual(sha0, hashlib.sha256(seed0.read_bytes()).hexdigest())
            self.assertEqual(sha1, hashlib.sha256(seed1.read_bytes()).hexdigest())
            self.assertEqual(sha2, hashlib.sha256(seed2.read_bytes()).hexdigest())
            self.assertEqual(srt0_text, seed0_srt.read_text(encoding="utf-8"))

            published_assets = [a for a in assets.list_assets() if a["status"] == "ready"]
            self.assertGreaterEqual(len(published_assets), 2)
            foreign_paths = {str(seed0), str(seed1), str(seed2)}
            for item in published_assets:
                self.assertNotIn(item["file_path"], foreign_paths)
                self.assertNotIn(".oba_session_", item["file_path"])
                self.assertEqual("ready", item["status"])
            self.assertEqual([], [p for p in publish_dir.iterdir() if p.name.startswith(".oba_session_")])

            # Part B: Single-file late arrival + remux(delete_raw=True) must never overwrite or delete foreign file
            session_single = assets.create_capture_session_dir(publish_dir, "single01")
            staged_single = self._make_media(session_single / "single_late.ts", fmt="ts", duration=1.0)
            foreign_single = self._make_media(publish_dir / "single_late.ts", fmt="ts", duration=1.0)
            foreign_single_sha = hashlib.sha256(foreign_single.read_bytes()).hexdigest()

            w_asset = assets.begin_writing_asset(
                room_id="r_single",
                platform="自定义直播源",
                anchor_name="Single",
                title="single",
                file_path=staged_single,
                container="ts",
            )
            fin = assets.finish_writing_asset(w_asset.id, [staged_single], publish_dir=publish_dir, session_dir=session_single)
            self.assertEqual(1, len(fin))
            self.assertEqual("single_late_1.ts", Path(fin[0].file_path).name)
            self.assertEqual(foreign_single_sha, hashlib.sha256(foreign_single.read_bytes()).hexdigest())
            remuxed = assets.remux_asset_to_mp4(fin[0].id, delete_raw=True)
            self.assertEqual("mp4", remuxed["container"])
            self.assertTrue(foreign_single.is_file())
            self.assertEqual(foreign_single_sha, hashlib.sha256(foreign_single.read_bytes()).hexdigest())

            # Part C: 0-byte capture while foreign valid file exists in publish_dir -> must NOT adopt foreign file
            session_empty = assets.create_capture_session_dir(publish_dir, "empty01")
            staged_empty = session_empty / "foreign_valid.ts"
            staged_empty.write_bytes(b"")
            foreign_valid = self._make_media(publish_dir / "foreign_valid.ts", fmt="ts", duration=1.0)
            foreign_valid_sha = hashlib.sha256(foreign_valid.read_bytes()).hexdigest()
            w_empty = assets.begin_writing_asset(
                room_id="r_empty",
                platform="自定义直播源",
                anchor_name="Empty",
                title="empty",
                file_path=staged_empty,
                container="ts",
            )
            before_count = assets.count()
            fin_empty = assets.finish_writing_asset(w_empty.id, [staged_empty], publish_dir=publish_dir, session_dir=session_empty)
            self.assertEqual([], fin_empty)
            self.assertEqual(before_count - 1, assets.count())
            self.assertFalse(session_empty.exists())
            self.assertEqual(foreign_valid_sha, hashlib.sha256(foreign_valid.read_bytes()).hexdigest())

            # Part D: Startup recovery of crashed writing asset in .oba_session_* publishes atomically without overwriting
            crash_session = assets.create_capture_session_dir(publish_dir, "crash01")
            c0 = self._make_media(crash_session / "crash_seg_000.ts", fmt="ts", duration=1.0)
            c0.with_suffix(".srt").write_text("1\n00:00:00,000 --> 00:00:01,000\ncrash\n\n", encoding="utf-8")
            c1 = self._make_media(crash_session / "crash_seg_001.ts", fmt="ts", duration=1.0)
            collide_c0 = self._make_media(publish_dir / "crash_seg_000.ts", fmt="ts", duration=1.0)
            collide_c0_sha = hashlib.sha256(collide_c0.read_bytes()).hexdigest()
            crash_asset = assets.begin_writing_asset(
                room_id="r_crash",
                platform="自定义直播源",
                anchor_name="Crash",
                title="crash",
                file_path=c0,
                container="ts",
            )

            assets_restarted = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
            assets_restarted.reconcile_on_startup()
            self.assertFalse(crash_session.exists())
            self.assertEqual(collide_c0_sha, hashlib.sha256(collide_c0.read_bytes()).hexdigest())
            recovered = [a for a in assets_restarted.list_assets() if a["room_id"] == "r_crash"]
            self.assertEqual(2, len(recovered))
            self.assertIn(crash_asset.id, {a["id"] for a in recovered})
            for item in recovered:
                self.assertEqual("ready", item["status"])
                self.assertNotIn(".oba_session_", item["file_path"])
        finally:
            release_stream.set()
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)
            srv.shutdown()
            srv.server_close()

    def test_r4_p1_2_delete_journal_retry_enospc_perm_partial_expiry_and_restart(self) -> None:
        import errno

        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        def make_ready_asset(stem: str, *, with_srt: bool = False):
            ts_path = self._make_media(self._data_dir / "recordings" / f"{stem}.ts", "ts")
            srt_path = ts_path.with_suffix(".srt") if with_srt else None
            if srt_path is not None:
                srt_path.write_text("1\n00:00:00,000 --> 00:00:01,000\ns\n\n", encoding="utf-8")
            a = store.begin_writing_asset(
                room_id="r1",
                platform="抖音直播",
                anchor_name="Journal",
                title=stem,
                file_path=ts_path,
                container="ts",
                subtitle_path=srt_path,
            )
            store.finish_writing_asset(a.id, [ts_path])
            return a.id, ts_path, srt_path

        # 1. Commit ENOSPC & PermissionError keep asset & lease alive; same-lease retry & 3rd replay succeed
        a1, p1, _ = make_ready_asset("j_retry")
        prep1 = store.prepare_delete_asset(a1)
        lid1 = prep1["lease_id"]
        p1.unlink()

        orig_save = store._save_locked
        errs = [
            OSError(errno.ENOSPC, "No space left on device"),
            PermissionError("Access denied"),
        ]

        def fail_twice() -> None:
            if errs:
                raise errs.pop(0)
            orig_save()

        store._save_locked = fail_twice  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                store.commit_delete_asset(a1, lease_id=lid1, trashed_paths=[str(p1)], failed_paths=[])
            self.assertEqual("j_retry", store.get_asset(a1)["title"])
            self.assertIn(lid1, store._delete_leases)

            with self.assertRaises(PermissionError):
                store.commit_delete_asset(a1, lease_id=lid1, trashed_paths=[str(p1)], failed_paths=[])
            self.assertIn(lid1, store._delete_leases)

            ok_retry = store.commit_delete_asset(a1, lease_id=lid1, trashed_paths=[str(p1)], failed_paths=[])
            self.assertTrue(ok_retry["ok"])
            ok_replay = store.commit_delete_asset(a1, lease_id=lid1, trashed_paths=[str(p1)], failed_paths=[])
            self.assertTrue(ok_replay["ok"])
        finally:
            store._save_locked = orig_save  # type: ignore[method-assign]

        # 2. Partial delete save failure rolls back fields, preserves lease, and retry succeeds
        a_part, p_part, srt_part = make_ready_asset("j_partial", with_srt=True)
        assert srt_part is not None
        prep_part = store.prepare_delete_asset(a_part)
        lid_part = prep_part["lease_id"]
        p_part.unlink()

        fail_once = True

        def fail_partial_once() -> None:
            nonlocal fail_once
            if fail_once:
                fail_once = False
                raise OSError(errno.ENOSPC, "disk full")
            orig_save()

        store._save_locked = fail_partial_once  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                store.commit_delete_asset(
                    a_part,
                    lease_id=lid_part,
                    trashed_paths=[str(p_part)],
                    failed_paths=[str(srt_part)],
                )
            cur_part = store.get_asset(a_part)
            self.assertEqual("", cur_part["post_error"])
            self.assertIn(lid_part, store._delete_leases)

            partial_ok = store.commit_delete_asset(
                a_part,
                lease_id=lid_part,
                trashed_paths=[str(p_part)],
                failed_paths=[str(srt_part)],
            )
            self.assertFalse(partial_ok["ok"])
            self.assertTrue(partial_ok["partial"])
            self.assertIn("部分删除", store.get_asset(a_part)["post_error"])
        finally:
            store._save_locked = orig_save  # type: ignore[method-assign]

        # 3. Lease renewal + HTTP 500 index_save_failed + HTTP 409 lease_expired
        a_http, p_http, _ = make_ready_asset("j_http")
        prep_h = store.prepare_delete_asset(a_http)
        lid_h = prep_h["lease_id"]
        with store._lock:
            store._delete_leases[lid_h].expires_at = time.monotonic() + 2.0
        renewed = store.renew_delete_lease(a_http, lid_h)
        self.assertTrue(renewed["ok"])
        with store._lock:
            self.assertGreater(store._delete_leases[lid_h].expires_at, time.monotonic() + 60.0)

        orig_store = server_module.ASSET_STORE
        server_module.ASSET_STORE = store
        srv, base = _start_server()
        try:
            store._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "enospc"))  # type: ignore[method-assign]
            req500 = Request(
                f"{base}/api/recorder/assets/delete",
                data=json.dumps({"id": a_http, "phase": "commit", "lease_id": lid_h}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with self.assertRaises(HTTPError) as ctx500:
                urlopen(req500, timeout=10)
            self.assertEqual(500, ctx500.exception.code)
            try:
                body500 = json.loads(ctx500.exception.read().decode("utf-8"))
            finally:
                ctx500.exception.close()
            self.assertEqual("index_save_failed", body500["error_code"])
            self.assertTrue(body500["retryable"])
        finally:
            store._save_locked = orig_save  # type: ignore[method-assign]
            srv.shutdown()
            srv.server_close()
            server_module.ASSET_STORE = orig_store

        # 4. Restart recovery scenarios:
        # (a) committing + files gone -> removed on startup; retry replays ok
        # a_http already transitioned to state="committing" above; unlink p_http and simulate restart
        p_http.unlink()
        # (b) trashing without commit + file gone -> preserved as needs_reconcile (never auto-deleted!)
        a_gone, p_gone, _ = make_ready_asset("j_gone")
        prep_gone = store.prepare_delete_asset(a_gone)
        store.mark_delete_trashing(a_gone, prep_gone["lease_id"])
        p_gone.unlink()
        # (c) trashing without commit + 1 of 2 files gone -> preserved as needs_reconcile (no partial commit)
        a_split_gone, p_sg, srt_sg = make_ready_asset("j_split_gone", with_srt=True)
        assert srt_sg is not None
        prep_sg = store.prepare_delete_asset(a_split_gone)
        store.mark_delete_trashing(a_split_gone, prep_sg["lease_id"])
        p_sg.unlink()
        # (d) prepared + all files intact -> safely aborted & asset kept
        a_keep, p_keep, _ = make_ready_asset("j_keep")
        store.prepare_delete_asset(a_keep)
        # (e) committing with explicit trashed_paths & failed_paths -> partial reconciliation on startup
        a_commit_part, p_cp, srt_cp = make_ready_asset("j_commit_partial", with_srt=True)
        assert srt_cp is not None
        prep_cp = store.prepare_delete_asset(a_commit_part)
        lid_cp = prep_cp["lease_id"]
        p_cp.unlink()
        orig_save_e = store._save_locked
        store._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "enospc_partial"))  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                store.commit_delete_asset(
                    a_commit_part,
                    lease_id=lid_cp,
                    trashed_paths=[str(p_cp)],
                    failed_paths=[str(srt_cp)],
                )
        finally:
            store._save_locked = orig_save_e  # type: ignore[method-assign]

        restarted = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted.reconcile_on_startup()
        remaining_ids = {item["id"] for item in restarted.list_assets()}
        self.assertNotIn(a_http, remaining_ids)
        self.assertIn(a_gone, remaining_ids)
        self.assertIn("未收到回收站结果", restarted.get_asset(a_gone)["post_error"])
        self.assertEqual("needs_reconcile", restarted._delete_journal[prep_gone["lease_id"]].state)
        self.assertIn(a_split_gone, remaining_ids)
        self.assertIn("未收到回收站结果", restarted.get_asset(a_split_gone)["post_error"])
        self.assertIn(a_commit_part, remaining_ids)
        self.assertIn("部分删除", restarted.get_asset(a_commit_part)["post_error"])
        self.assertIn(a_keep, remaining_ids)
        self.assertTrue(p_keep.is_file())
        replay_after_restart = restarted.commit_delete_asset(a_http, lease_id=lid_h)
        self.assertTrue(replay_after_restart["ok"])

    def test_r5_p1_1_publish_journal_recovers_original_id_room_and_segments_on_save_fail(self) -> None:
        import errno
        import hashlib

        publish_dir = self._data_dir / "recordings"
        publish_dir.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        # Case A: Single-file moved to publish_dir, ENOSPC hits during final _save_locked() -> restart keeps ID & room_id
        s_a = store.create_capture_session_dir(publish_dir, "r5pub_a")
        staged_a = self._make_media(s_a / "pub_a.ts", fmt="ts", duration=1.0)
        staged_a.with_suffix(".srt").write_text("1\n00:00:00,000 --> 00:00:01,000\na\n\n", encoding="utf-8")
        sha_a = hashlib.sha256(staged_a.read_bytes()).hexdigest()
        w_a = store.begin_writing_asset(
            room_id="room_alpha",
            platform="抖音直播",
            anchor_name="AnchorA",
            title="TitleA",
            file_path=staged_a,
            container="ts",
            subtitle_path=staged_a.with_suffix(".srt"),
        )
        orig_save = store._save_locked
        store._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "enospc"))  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                store.finish_writing_asset(w_a.id, [staged_a], publish_dir=publish_dir, session_dir=s_a)
        finally:
            store._save_locked = orig_save  # type: ignore[method-assign]

        # Session file moved to publish_dir; fresh restart reconciles publish_journal with original asset ID & room_id
        self.assertTrue((publish_dir / "pub_a.ts").is_file())
        restarted_a = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_a.reconcile_on_startup()
        got_a = restarted_a.get_asset(w_a.id)
        self.assertEqual("room_alpha", got_a["room_id"])
        self.assertEqual("ready", got_a["status"])
        self.assertEqual(str(publish_dir / "pub_a.ts"), got_a["file_path"])
        self.assertEqual(sha_a, hashlib.sha256(Path(got_a["file_path"]).read_bytes()).hexdigest())
        self.assertFalse(s_a.exists())
        self.assertEqual(0, len(restarted_a._publish_journal))

        # Case B: Multi-segment failure AFTER seg 0 published & saved, BEFORE seg 1 moves -> restart recovers both
        store_b = restarted_a
        s_b = store_b.create_capture_session_dir(publish_dir, "r5pub_b")
        b0 = self._make_media(s_b / "multi_b_000.ts", fmt="ts", duration=1.0)
        b1 = self._make_media(s_b / "multi_b_001.ts", fmt="ts", duration=1.0)
        sha_b0 = hashlib.sha256(b0.read_bytes()).hexdigest()
        sha_b1 = hashlib.sha256(b1.read_bytes()).hexdigest()
        w_b = store_b.begin_writing_asset(
            room_id="room_beta",
            platform="B站直播",
            anchor_name="AnchorB",
            title="TitleB",
            file_path=b0,
            container="ts",
        )
        save_calls_b = 0
        orig_save_b = store_b._save_locked

        def fail_on_second_save() -> None:
            nonlocal save_calls_b
            save_calls_b += 1
            if save_calls_b == 2:
                raise OSError(errno.ENOSPC, "disk full before seg 1 saved")
            orig_save_b()

        store_b._save_locked = fail_on_second_save  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                store_b.finish_writing_asset(w_b.id, [b0, b1], publish_dir=publish_dir, session_dir=s_b)
        finally:
            store_b._save_locked = orig_save_b  # type: ignore[method-assign]

        restarted_b = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_b.reconcile_on_startup()
        beta_assets = [a for a in restarted_b.list_assets() if a["room_id"] == "room_beta"]
        self.assertEqual(2, len(beta_assets))
        self.assertIn(w_b.id, {a["id"] for a in beta_assets})
        self.assertEqual(
            {sha_b0, sha_b1},
            {hashlib.sha256(Path(a["file_path"]).read_bytes()).hexdigest() for a in beta_assets},
        )
        self.assertFalse(s_b.exists())
        self.assertEqual(0, len(restarted_b._publish_journal))

        # Case C: Multi-segment failure on first save after seg 0 moved (or before all segments saved) -> preserves room_id & count
        store_c = restarted_b
        s_c = store_c.create_capture_session_dir(publish_dir, "r5pub_c")
        c0 = self._make_media(s_c / "multi_c_000.ts", fmt="ts", duration=1.0)
        c1 = self._make_media(s_c / "multi_c_001.ts", fmt="ts", duration=1.0)
        sha_c0 = hashlib.sha256(c0.read_bytes()).hexdigest()
        sha_c1 = hashlib.sha256(c1.read_bytes()).hexdigest()
        w_c = store_c.begin_writing_asset(
            room_id="room_gamma",
            platform="抖音直播",
            anchor_name="AnchorC",
            title="TitleC",
            file_path=c0,
            container="ts",
        )
        orig_save_c = store_c._save_locked
        store_c._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "enospc_c"))  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                store_c.finish_writing_asset(w_c.id, [c0, c1], publish_dir=publish_dir, session_dir=s_c)
        finally:
            store_c._save_locked = orig_save_c  # type: ignore[method-assign]

        restarted_c = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_c.reconcile_on_startup()
        gamma_assets = [a for a in restarted_c.list_assets() if a["room_id"] == "room_gamma"]
        self.assertEqual(2, len(gamma_assets))
        self.assertIn(w_c.id, {a["id"] for a in gamma_assets})
        self.assertEqual(
            {sha_c0, sha_c1},
            {hashlib.sha256(Path(a["file_path"]).read_bytes()).hexdigest() for a in gamma_assets},
        )
        self.assertFalse(s_c.exists())

    def test_r5_p1_2_delete_prepared_offline_preserves_asset_and_reconciles_on_reconnect(self) -> None:
        import errno

        ext_root = self._data_dir / "ext_removable"
        ext_offline = self._data_dir / "ext_removable_offline"
        ext_root.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        store.add_directory(str(ext_root), name="Removable", auto_scan=False)

        def seed_ext_asset(stem: str, *, with_srt: bool = False):
            ts = self._make_media(ext_root / f"{stem}.ts", "ts")
            srt = ts.with_suffix(".srt") if with_srt else None
            if srt is not None:
                srt.write_text("1\n00:00:00,000 --> 00:00:01,000\noffline\n\n", encoding="utf-8")
            a = store.begin_writing_asset(
                room_id="r_ext",
                platform="抖音直播",
                anchor_name="Ext",
                title=stem,
                file_path=ts,
                container="ts",
                subtitle_path=srt,
            )
            store.finish_writing_asset(a.id, [ts])
            return a.id, ts, srt

        # (a) Prepare ONLY (never trashed), then drive goes offline -> restart MUST preserve asset ID & index!
        a_prep, p_prep, _ = seed_ext_asset("prep_offline")
        store.prepare_delete_asset(a_prep)

        # (b) Trashing started on 2-file asset (primary unlinked, srt present), then drive goes offline -> MUST preserve!
        a_part, p_part, srt_part = seed_ext_asset("trash_partial_offline", with_srt=True)
        prep_part = store.prepare_delete_asset(a_part)
        store.mark_delete_trashing(a_part, prep_part["lease_id"])
        p_part.unlink()

        os.rename(ext_root, ext_offline)
        restarted_offline = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_offline.reconcile_on_startup()
        self.assertEqual("prep_offline", restarted_offline.get_asset(a_prep)["title"])
        self.assertIn("仅完成预检", restarted_offline.get_asset(a_prep)["post_error"])
        self.assertEqual("trash_partial_offline", restarted_offline.get_asset(a_part)["title"])
        self.assertIn("存储目录离线", restarted_offline.get_asset(a_part)["post_error"])

        # Reconnect drive -> scan_directories reconciles both accurately with original IDs
        os.rename(ext_offline, ext_root)
        self.assertTrue(p_prep.is_file())
        assert srt_part is not None and srt_part.is_file()
        restarted_offline.scan_directories(prune_missing=True)
        got_prep = restarted_offline.get_asset(a_prep)
        self.assertEqual(a_prep, got_prep["id"])
        self.assertEqual("", got_prep["post_error"])
        got_part = restarted_offline.get_asset(a_part)
        self.assertEqual(a_part, got_part["id"])
        self.assertIn("未收到回收站结果", got_part["post_error"])
        self.assertEqual("needs_reconcile", restarted_offline._delete_journal[prep_part["lease_id"]].state)

        # (c) Trashing succeeded + explicit commit failed with ENOSPC while files already trashed -> restart completes deletion
        a_commit, p_commit, _ = seed_ext_asset("commit_enospc")
        # Register on latest store instance
        restarted_offline.scan_directories(prune_missing=False)
        commit_asset = next(item for item in restarted_offline.list_assets() if Path(item["file_path"]) == p_commit)
        prep_c = restarted_offline.prepare_delete_asset(commit_asset["id"])
        restarted_offline.mark_delete_trashing(commit_asset["id"], prep_c["lease_id"])
        p_commit.unlink()
        orig_save = restarted_offline._save_locked
        restarted_offline._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "enospc"))  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                restarted_offline.commit_delete_asset(
                    commit_asset["id"],
                    lease_id=prep_c["lease_id"],
                    trashed_paths=[str(p_commit)],
                    failed_paths=[],
                )
        finally:
            restarted_offline._save_locked = orig_save  # type: ignore[method-assign]

        restarted_done = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_done.reconcile_on_startup()
        self.assertNotIn(commit_asset["id"], {x["id"] for x in restarted_done.list_assets()})

    def test_r6_p1_1_p1_2_p2_publish_target_save_foreign_file_and_trashing_reconcile(self) -> None:
        import errno
        import hashlib
        from local_proxy.assets import _PublishPlan, _PublishPlanItem, _compute_file_fingerprint

        publish_dir = self._data_dir / "recordings"
        publish_dir.mkdir(parents=True, exist_ok=True)

        # 1. P1-1: Simultaneous ENOSPC on publish_journal target save & _save_locked aborts BEFORE move
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        s1 = store.create_capture_session_dir(publish_dir, "r6p11")
        staged1 = self._make_media(s1 / "r6_target_fail.ts", fmt="ts", duration=1.0)
        sha1 = hashlib.sha256(staged1.read_bytes()).hexdigest()
        w1 = store.begin_writing_asset(
            room_id="room_r6_1",
            platform="抖音直播",
            anchor_name="R6Anchor1",
            title="R6Title1",
            file_path=staged1,
            container="ts",
        )
        orig_journal_save = store._save_publish_journal_locked
        orig_assets_save = store._save_locked
        journal_save_calls = 0

        def fail_second_journal_save() -> None:
            nonlocal journal_save_calls
            journal_save_calls += 1
            if journal_save_calls >= 2:
                raise OSError(errno.ENOSPC, "No space left on device")
            orig_journal_save()

        store._save_publish_journal_locked = fail_second_journal_save  # type: ignore[method-assign]
        store._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "disk full"))  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                store.finish_writing_asset(w1.id, [staged1], publish_dir=publish_dir, session_dir=s1)
        finally:
            store._save_publish_journal_locked = orig_journal_save  # type: ignore[method-assign]
            store._save_locked = orig_assets_save  # type: ignore[method-assign]

        # Must have aborted BEFORE moving staged1 out of s1
        self.assertTrue(staged1.is_file())
        self.assertFalse((publish_dir / "r6_target_fail.ts").exists())
        restarted1 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted1.reconcile_on_startup()
        got1 = restarted1.get_asset(w1.id)
        self.assertEqual("room_r6_1", got1["room_id"])
        self.assertEqual("ready", got1["status"])
        self.assertEqual(sha1, hashlib.sha256(Path(got1["file_path"]).read_bytes()).hexdigest())
        self.assertFalse(s1.exists())
        self.assertEqual(0, len(restarted1._publish_journal))

        # 2. P1-1: Unresolved plan (missing staged_path & empty target_path) must NOT drop plan or asset
        s_unres = restarted1.create_capture_session_dir(publish_dir, "r6unres")
        staged_unres = s_unres / "missing_staged.ts"
        w_unres = restarted1.begin_writing_asset(
            room_id="room_unres",
            platform="抖音直播",
            anchor_name="Unres",
            title="UnresTitle",
            file_path=staged_unres,
            container="ts",
        )
        with restarted1._lock:
            restarted1._publish_journal["plan_unres"] = _PublishPlan(
                plan_id="plan_unres",
                primary_asset_id=w_unres.id,
                room_id="room_unres",
                platform="抖音直播",
                anchor_name="Unres",
                title="UnresTitle",
                container="ts",
                session_dir=str(s_unres),
                publish_dir=str(publish_dir),
                created_at=time.time(),
                items=[
                    _PublishPlanItem(
                        asset_id=w_unres.id,
                        staged_path=str(staged_unres),
                        target_path="",
                        source_size=4096,
                        source_fingerprint="deadbeef",
                    )
                ],
            )
            restarted1._save_publish_journal_locked()
        restarted_unres = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_unres.reconcile_on_startup()
        self.assertIn("plan_unres", restarted_unres._publish_journal)
        self.assertEqual("writing", restarted_unres.get_asset(w_unres.id)["status"])
        with restarted_unres._lock:
            restarted_unres._publish_journal.pop("plan_unres", None)
            restarted_unres._save_publish_journal_locked()
            restarted_unres._assets.pop(w_unres.id, None)
            restarted_unres._save_locked()
        restarted_unres.cleanup_capture_session_dir(s_unres)

        # 3. P1-2 Case A: staged still exists AND foreign file sits at reserved target_path (published=False)
        s_clash = restarted_unres.create_capture_session_dir(publish_dir, "r6clash")
        real_staged = self._make_media(s_clash / "clash.ts", fmt="ts", duration=2.0)
        real_sha = hashlib.sha256(real_staged.read_bytes()).hexdigest()
        real_size, real_fp = _compute_file_fingerprint(real_staged)
        foreign_target = self._make_media(publish_dir / "clash.ts", fmt="ts", duration=1.0)
        foreign_sha = hashlib.sha256(foreign_target.read_bytes()).hexdigest()
        self.assertNotEqual(real_sha, foreign_sha)
        w_clash = restarted_unres.begin_writing_asset(
            room_id="room_clash",
            platform="抖音直播",
            anchor_name="Clash",
            title="ClashTitle",
            file_path=real_staged,
            container="ts",
        )
        with restarted_unres._lock:
            restarted_unres._publish_journal["plan_clash"] = _PublishPlan(
                plan_id="plan_clash",
                primary_asset_id=w_clash.id,
                room_id="room_clash",
                platform="抖音直播",
                anchor_name="Clash",
                title="ClashTitle",
                container="ts",
                session_dir=str(s_clash),
                publish_dir=str(publish_dir),
                created_at=time.time(),
                items=[
                    _PublishPlanItem(
                        asset_id=w_clash.id,
                        staged_path=str(real_staged),
                        target_path=str(foreign_target),
                        source_size=real_size,
                        source_fingerprint=real_fp,
                        published=False,
                    )
                ],
            )
            restarted_unres._save_publish_journal_locked()
        restarted_clash = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_clash.reconcile_on_startup()
        got_clash = restarted_clash.get_asset(w_clash.id)
        self.assertEqual("clash_1.ts", Path(got_clash["file_path"]).name)
        self.assertEqual(real_sha, hashlib.sha256(Path(got_clash["file_path"]).read_bytes()).hexdigest())
        self.assertEqual(foreign_sha, hashlib.sha256(foreign_target.read_bytes()).hexdigest())
        self.assertFalse(s_clash.exists())
        self.assertEqual(0, len(restarted_clash._publish_journal))

        # 4. P1-2 Case B & C: staged gone, target_path present -> only adopt when fingerprint matches
        s_moved = restarted_clash.create_capture_session_dir(publish_dir, "r6moved")
        moved_staged = self._make_media(s_moved / "moved_match.ts", fmt="ts", duration=2.0)
        moved_sha = hashlib.sha256(moved_staged.read_bytes()).hexdigest()
        moved_size, moved_fp = _compute_file_fingerprint(moved_staged)
        w_moved = restarted_clash.begin_writing_asset(
            room_id="room_moved",
            platform="抖音直播",
            anchor_name="Moved",
            title="MovedTitle",
            file_path=moved_staged,
            container="ts",
        )
        moved_target = publish_dir / "moved_match.ts"
        os.replace(moved_staged, moved_target)
        with restarted_clash._lock:
            restarted_clash._publish_journal["plan_moved"] = _PublishPlan(
                plan_id="plan_moved",
                primary_asset_id=w_moved.id,
                room_id="room_moved",
                platform="抖音直播",
                anchor_name="Moved",
                title="MovedTitle",
                container="ts",
                session_dir=str(s_moved),
                publish_dir=str(publish_dir),
                created_at=time.time(),
                items=[
                    _PublishPlanItem(
                        asset_id=w_moved.id,
                        staged_path=str(moved_staged),
                        target_path=str(moved_target),
                        source_size=moved_size,
                        source_fingerprint=moved_fp,
                        published=False,
                    )
                ],
            )
            restarted_clash._save_publish_journal_locked()

        # Also plant a DIFFERENT foreign file where staged is gone -> must NOT adopt!
        s_mismatch = restarted_clash.create_capture_session_dir(publish_dir, "r6mismatch")
        mismatch_staged = self._make_media(s_mismatch / "mismatch_rec.ts", fmt="ts", duration=2.0)
        mis_size, mis_fp = _compute_file_fingerprint(mismatch_staged)
        mismatch_staged.unlink()
        foreign_imp = self._make_media(publish_dir / "mismatch_rec.ts", fmt="ts", duration=1.0)
        w_mis = restarted_clash.begin_writing_asset(
            room_id="room_mis",
            platform="抖音直播",
            anchor_name="Mis",
            title="MisTitle",
            file_path=mismatch_staged,
            container="ts",
        )
        with restarted_clash._lock:
            restarted_clash._publish_journal["plan_mis"] = _PublishPlan(
                plan_id="plan_mis",
                primary_asset_id=w_mis.id,
                room_id="room_mis",
                platform="抖音直播",
                anchor_name="Mis",
                title="MisTitle",
                container="ts",
                session_dir=str(s_mismatch),
                publish_dir=str(publish_dir),
                created_at=time.time(),
                items=[
                    _PublishPlanItem(
                        asset_id=w_mis.id,
                        staged_path=str(mismatch_staged),
                        target_path=str(foreign_imp),
                        source_size=mis_size,
                        source_fingerprint=mis_fp,
                        published=False,
                    )
                ],
            )
            restarted_clash._save_publish_journal_locked()

        restarted_verify = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_verify.reconcile_on_startup()
        got_moved = restarted_verify.get_asset(w_moved.id)
        self.assertEqual("ready", got_moved["status"])
        self.assertEqual("room_moved", got_moved["room_id"])
        self.assertEqual(str(moved_target), got_moved["file_path"])
        self.assertEqual(moved_sha, hashlib.sha256(moved_target.read_bytes()).hexdigest())
        self.assertNotIn("plan_moved", restarted_verify._publish_journal)

        got_mis = restarted_verify.get_asset(w_mis.id)
        self.assertEqual("writing", got_mis["status"])
        self.assertNotEqual(str(foreign_imp), got_mis["file_path"])
        self.assertIn("plan_mis", restarted_verify._publish_journal)
        with restarted_verify._lock:
            restarted_verify._publish_journal.pop("plan_mis", None)
            restarted_verify._save_publish_journal_locked()
            restarted_verify._assets.pop(w_mis.id, None)
            restarted_verify._save_locked()
        restarted_verify.cleanup_capture_session_dir(s_mismatch)

        # 5. P2: trashing without commit + external move while parent dir stays online -> preserve record & recover on restore
        del_ts = self._make_media(publish_dir / "p2_ext_move.ts", fmt="ts", duration=1.0)
        w_p2 = restarted_verify.begin_writing_asset(
            room_id="room_p2",
            platform="抖音直播",
            anchor_name="P2Anchor",
            title="P2Title",
            file_path=del_ts,
            container="ts",
        )
        restarted_verify.finish_writing_asset(w_p2.id, [del_ts])
        prep_p2 = restarted_verify.prepare_delete_asset(w_p2.id)
        restarted_verify.mark_delete_trashing(w_p2.id, prep_p2["lease_id"])
        backup_ts = self._data_dir / "p2_ext_move_backup.ts"
        os.replace(del_ts, backup_ts)

        restarted_p2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_p2.reconcile_on_startup()
        got_p2 = restarted_p2.get_asset(w_p2.id)
        self.assertEqual("P2Title", got_p2["title"])
        self.assertIn("未收到回收站结果", got_p2["post_error"])
        self.assertEqual("needs_reconcile", restarted_p2._delete_journal[prep_p2["lease_id"]].state)

        restarted_p2.scan_directories(prune_missing=True)
        self.assertIn(w_p2.id, {a["id"] for a in restarted_p2.list_assets()})

        # Return file externally -> scan clears post_error & journal while preserving original asset ID
        os.replace(backup_ts, del_ts)
        restarted_p2.scan_directories(prune_missing=True)
        restored_p2 = restarted_p2.get_asset(w_p2.id)
        self.assertEqual(w_p2.id, restored_p2["id"])
        self.assertEqual("", restored_p2["post_error"])
        self.assertNotIn(prep_p2["lease_id"], restarted_p2._delete_journal)

    def test_r7_p1_recovery_interrupted_again_keeps_asset_room_segments_and_srt(self) -> None:
        import errno
        import hashlib
        from local_proxy.assets import _PublishPlan, _PublishPlanItem, _compute_file_fingerprint

        publish_dir = self._data_dir / "recordings"
        publish_dir.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        # 1. Double interrupt across 2 segments + SRT + foreign files occupying reserved paths
        s1 = store.create_capture_session_dir(publish_dir, "r7p1_double")
        seg0 = self._make_media(s1 / "r7_seg_000.ts", fmt="ts", duration=2.0)
        seg0_srt = seg0.with_suffix(".srt")
        seg0_srt_text = "1\n00:00:00,000 --> 00:00:02,000\nreal subtitle 0\n\n"
        seg0_srt.write_text(seg0_srt_text, encoding="utf-8")
        seg1 = self._make_media(s1 / "r7_seg_001.ts", fmt="ts", duration=2.5)
        sha0 = hashlib.sha256(seg0.read_bytes()).hexdigest()
        sha1 = hashlib.sha256(seg1.read_bytes()).hexdigest()
        sz0, fp0 = _compute_file_fingerprint(seg0)
        sz_s0, fp_s0 = _compute_file_fingerprint(seg0_srt)
        sz1, fp1 = _compute_file_fingerprint(seg1)

        w1 = store.begin_writing_asset(
            room_id="room_r7_p1",
            platform="抖音直播",
            anchor_name="R7Anchor",
            title="R7DoubleCrash",
            file_path=seg0,
            container="ts",
            subtitle_path=seg0_srt,
        )
        foreign0 = self._make_media(publish_dir / "r7_seg_000.ts", fmt="ts", duration=1.0)
        foreign0_sha = hashlib.sha256(foreign0.read_bytes()).hexdigest()
        foreign0_srt = publish_dir / "r7_seg_000.srt"
        foreign0_srt_text = "1\n00:00:00,000 --> 00:00:01,000\nforeign sub\n\n"
        foreign0_srt.write_text(foreign0_srt_text, encoding="utf-8")

        seg1_id = "r7seg1fixed01"
        with store._lock:
            store._publish_journal["plan_r7_double"] = _PublishPlan(
                plan_id="plan_r7_double",
                primary_asset_id=w1.id,
                room_id="room_r7_p1",
                platform="抖音直播",
                anchor_name="R7Anchor",
                title="R7DoubleCrash",
                container="ts",
                session_dir=str(s1),
                publish_dir=str(publish_dir),
                created_at=time.time(),
                items=[
                    _PublishPlanItem(
                        asset_id=w1.id,
                        staged_path=str(seg0),
                        staged_srt=str(seg0_srt),
                        target_path=str(foreign0),
                        target_srt=str(foreign0_srt),
                        source_size=sz0,
                        source_fingerprint=fp0,
                        srt_size=sz_s0,
                        srt_fingerprint=fp_s0,
                        published=False,
                    ),
                    _PublishPlanItem(
                        asset_id=seg1_id,
                        staged_path=str(seg1),
                        target_path=str(publish_dir / "r7_seg_001.ts"),
                        source_size=sz1,
                        source_fingerprint=fp1,
                        published=False,
                    ),
                ],
            )
            store._save_publish_journal_locked()

        # First restart: abort right after moving seg0 -> r7_seg_000_1.ts, BEFORE moving seg0.srt or saving assets.json
        restarted1 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        def crash_before_srt(*_args, **_kwargs):
            raise RuntimeError("simulated second crash mid-recovery")

        restarted1._publish_companion_srt = crash_before_srt  # type: ignore[method-assign]
        with self.assertRaises(RuntimeError):
            restarted1.reconcile_on_startup()

        # Verify seg0 already moved to r7_seg_000_1.ts, seg0_srt remains staged, AND publish_journal on disk points to _1.ts
        self.assertFalse(seg0.exists())
        self.assertTrue(seg0_srt.is_file())
        self.assertTrue((publish_dir / "r7_seg_000_1.ts").is_file())
        persisted_plan = json.loads((self._data_dir / "recorder" / "publish_journal.json").read_text(encoding="utf-8"))
        self.assertEqual(str(publish_dir / "r7_seg_000_1.ts"), persisted_plan[0]["items"][0]["target_path"])

        # Second restart completes recovery across both segments and SRT without touching foreign files
        restarted2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted2.reconcile_on_startup()
        self.assertEqual(foreign0_sha, hashlib.sha256(foreign0.read_bytes()).hexdigest())
        self.assertEqual(foreign0_srt_text, foreign0_srt.read_text(encoding="utf-8"))

        r7_assets = [a for a in restarted2.list_assets() if a["room_id"] == "room_r7_p1"]
        self.assertEqual(2, len(r7_assets))
        by_id = {a["id"]: a for a in r7_assets}
        self.assertIn(w1.id, by_id)
        self.assertIn(seg1_id, by_id)
        got0 = by_id[w1.id]
        self.assertEqual("ready", got0["status"])
        self.assertEqual(str(publish_dir / "r7_seg_000_1.ts"), got0["file_path"])
        self.assertEqual(sha0, hashlib.sha256(Path(got0["file_path"]).read_bytes()).hexdigest())
        self.assertTrue(got0["has_subtitles"])
        self.assertEqual(str(publish_dir / "r7_seg_000_1.srt"), got0["subtitle_path"])
        self.assertEqual(seg0_srt_text, Path(got0["subtitle_path"]).read_text(encoding="utf-8"))

        got1 = by_id[seg1_id]
        self.assertEqual("ready", got1["status"])
        self.assertEqual(sha1, hashlib.sha256(Path(got1["file_path"]).read_bytes()).hexdigest())
        self.assertFalse(s1.exists())
        self.assertEqual(0, len(restarted2._publish_journal))

        # 2. Recovery journal ENOSPC before moving staged file leaves staged file in session dir, then succeeds on retry
        s_enospc = restarted2.create_capture_session_dir(publish_dir, "r7enospc")
        staged_e = self._make_media(s_enospc / "r7_rec_enospc.ts", fmt="ts", duration=1.5)
        sha_e = hashlib.sha256(staged_e.read_bytes()).hexdigest()
        sz_e, fp_e = _compute_file_fingerprint(staged_e)
        foreign_e = self._make_media(publish_dir / "r7_rec_enospc.ts", fmt="ts", duration=1.0)
        w_e = restarted2.begin_writing_asset(
            room_id="room_r7_enospc",
            platform="抖音直播",
            anchor_name="R7Enospc",
            title="R7Enospc",
            file_path=staged_e,
            container="ts",
        )
        with restarted2._lock:
            restarted2._publish_journal["plan_r7_enospc"] = _PublishPlan(
                plan_id="plan_r7_enospc",
                primary_asset_id=w_e.id,
                room_id="room_r7_enospc",
                platform="抖音直播",
                anchor_name="R7Enospc",
                title="R7Enospc",
                container="ts",
                session_dir=str(s_enospc),
                publish_dir=str(publish_dir),
                created_at=time.time(),
                items=[
                    _PublishPlanItem(
                        asset_id=w_e.id,
                        staged_path=str(staged_e),
                        target_path=str(foreign_e),
                        source_size=sz_e,
                        source_fingerprint=fp_e,
                        published=False,
                    )
                ],
            )
            restarted2._save_publish_journal_locked()

        restarted_fail = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_fail._save_publish_journal_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "disk full"))  # type: ignore[method-assign]
        restarted_fail.reconcile_on_startup()
        self.assertTrue(staged_e.is_file())
        self.assertIn("plan_r7_enospc", restarted_fail._publish_journal)
        self.assertEqual("writing", restarted_fail.get_asset(w_e.id)["status"])

        restarted_ok = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_ok.reconcile_on_startup()
        got_e = restarted_ok.get_asset(w_e.id)
        self.assertEqual("ready", got_e["status"])
        self.assertEqual(sha_e, hashlib.sha256(Path(got_e["file_path"]).read_bytes()).hexdigest())
        self.assertEqual("r7_rec_enospc_1.ts", Path(got_e["file_path"]).name)
        self.assertEqual(0, len(restarted_ok._publish_journal))

        # 3. Double-interrupt on companion .srt fallback rename (FileExistsError -> alt_srt)
        s_srt = restarted_ok.create_capture_session_dir(publish_dir, "r7srtalt")
        srt_vid = self._make_media(s_srt / "r7_srt_alt.ts", fmt="ts", duration=1.5)
        srt_sub = srt_vid.with_suffix(".srt")
        srt_sub_text = "1\n00:00:00,000 --> 00:00:01,500\nalt srt payload\n\n"
        srt_sub.write_text(srt_sub_text, encoding="utf-8")
        sz_sv, fp_sv = _compute_file_fingerprint(srt_vid)
        sz_ss, fp_ss = _compute_file_fingerprint(srt_sub)
        w_sv = restarted_ok.begin_writing_asset(
            room_id="room_r7_srt_alt",
            platform="抖音直播",
            anchor_name="R7SrtAlt",
            title="R7SrtAlt",
            file_path=srt_vid,
            container="ts",
            subtitle_path=srt_sub,
        )
        moved_vid = publish_dir / "r7_srt_alt.ts"
        os.replace(srt_vid, moved_vid)
        foreign_alt_srt = publish_dir / "r7_srt_alt.srt"
        foreign_alt_srt_text = "1\n00:00:00,000 --> 00:00:01,000\nforeign occupied srt\n\n"
        foreign_alt_srt.write_text(foreign_alt_srt_text, encoding="utf-8")
        with restarted_ok._lock:
            restarted_ok._publish_journal["plan_r7_srt_alt"] = _PublishPlan(
                plan_id="plan_r7_srt_alt",
                primary_asset_id=w_sv.id,
                room_id="room_r7_srt_alt",
                platform="抖音直播",
                anchor_name="R7SrtAlt",
                title="R7SrtAlt",
                container="ts",
                session_dir=str(s_srt),
                publish_dir=str(publish_dir),
                created_at=time.time(),
                items=[
                    _PublishPlanItem(
                        asset_id=w_sv.id,
                        staged_path=str(srt_vid),
                        staged_srt=str(srt_sub),
                        target_path=str(moved_vid),
                        source_size=sz_sv,
                        source_fingerprint=fp_sv,
                        srt_size=sz_ss,
                        srt_fingerprint=fp_ss,
                        published=False,
                    )
                ],
            )
            restarted_ok._save_publish_journal_locked()

        restarted_srt1 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_srt1._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "crash before saving assets after alt_srt move"))  # type: ignore[method-assign]
        restarted_srt1.reconcile_on_startup()
        self.assertTrue((publish_dir / "r7_srt_alt_1.srt").is_file())
        self.assertEqual(foreign_alt_srt_text, foreign_alt_srt.read_text(encoding="utf-8"))
        persisted_srt_plan = json.loads((self._data_dir / "recorder" / "publish_journal.json").read_text(encoding="utf-8"))
        self.assertEqual(str(publish_dir / "r7_srt_alt_1.srt"), persisted_srt_plan[0]["items"][0]["target_srt"])

        restarted_srt2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_srt2.reconcile_on_startup()
        got_sv = restarted_srt2.get_asset(w_sv.id)
        self.assertEqual("ready", got_sv["status"])
        self.assertEqual(str(moved_vid), got_sv["file_path"])
        self.assertTrue(got_sv["has_subtitles"])
        self.assertEqual(str(publish_dir / "r7_srt_alt_1.srt"), got_sv["subtitle_path"])
        self.assertEqual(srt_sub_text, Path(got_sv["subtitle_path"]).read_text(encoding="utf-8"))
        self.assertEqual(0, len(restarted_srt2._publish_journal))

    def test_r7_p2_concurrent_scan_during_finish_and_auto_remux_once(self) -> None:
        import hashlib
        from types import SimpleNamespace
        from local_proxy.recorder import _ActiveCapture

        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            assets,
            cookies,
            lambda _u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager.update_settings({"auto_remux_mp4": True, "delete_raw_after_remux": True})
            rid = manager.add_tasks([{"room_url": "https://live.example.com/r7p2", "monitor_enabled": False}])["snapshot"]["tasks"][0]["id"]
            publish_dir = self._data_dir / "recordings"
            session_dir = assets.create_capture_session_dir(publish_dir, "r7p2")
            staged_ts = self._make_media(session_dir / "concurrent_finish.ts", fmt="ts", duration=2.0)
            staged_srt = staged_ts.with_suffix(".srt")
            staged_srt.write_text("1\n00:00:00,000 --> 00:00:02,000\nline\n\n", encoding="utf-8")
            sha_ts = hashlib.sha256(staged_ts.read_bytes()).hexdigest()

            asset = assets.begin_writing_asset(
                room_id=rid,
                platform="自定义直播源",
                anchor_name="R7P2",
                title="concurrent",
                file_path=staged_ts,
                container="ts",
                subtitle_path=staged_srt,
            )

            # Hook BOTH pre-move (_publish_staged_file) and post-move/pre-save (probe_media) to fire concurrent scans
            orig_publish = assets._publish_staged_file
            orig_probe = assets.probe_media
            scan_errors: list[Exception] = []
            scan_results: list[dict[str, object]] = []

            def run_concurrent_scan() -> None:
                try:
                    scan_results.append(assets.scan_directories(prune_missing=True))
                except Exception as exc:  # pragma: no cover
                    scan_errors.append(exc)

            hook_state = {"pre_done": False, "post_done": False}

            def hooked_publish(staged_file: Path, pub_dir: Path, **kwargs):
                if not hook_state["pre_done"]:
                    hook_state["pre_done"] = True
                    t = threading.Thread(target=run_concurrent_scan)
                    t.start()
                    t.join(timeout=5.0)
                return orig_publish(staged_file, pub_dir, **kwargs)

            def hooked_probe(path: Path):
                res = orig_probe(path)
                if not hook_state["post_done"] and Path(path).parent == publish_dir:
                    hook_state["post_done"] = True
                    t = threading.Thread(target=run_concurrent_scan)
                    t.start()
                    t.join(timeout=5.0)
                return res

            remux_calls = 0
            orig_remux = assets.remux_asset_to_mp4

            def counted_remux(aid: str, **kwargs):
                nonlocal remux_calls
                remux_calls += 1
                return orig_remux(aid, **kwargs)

            assets._publish_staged_file = hooked_publish  # type: ignore[method-assign]
            assets.probe_media = hooked_probe  # type: ignore[method-assign]
            assets.remux_asset_to_mp4 = counted_remux  # type: ignore[method-assign]

            fake_proc = SimpleNamespace(
                poll=lambda: 0,
                returncode=0,
                stdin=None,
                stderr=None,
            )
            ctx = _ActiveCapture(
                room_id=rid,
                generation=0,
                asset_id=asset.id,
                process=fake_proc,  # type: ignore[arg-type]
                output_dir=session_dir,
                publish_dir=publish_dir,
                session_dir=session_dir,
                single_file=staged_ts,
                started_mono=time.monotonic(),
                stop_requested=True,
            )
            with manager._lock:
                manager._active_captures[rid] = ctx
            manager._watch_capture_worker(rid, ctx)

            remux_deadline = time.monotonic() + 8.0
            while time.monotonic() < remux_deadline:
                with manager._lock:
                    post_alive = any(t.is_alive() for t in manager._post_threads)
                cur_a = assets.get_asset(asset.id)
                if not post_alive and cur_a["container"] == "mp4":
                    break
                time.sleep(0.05)

            self.assertTrue(hook_state["pre_done"])
            self.assertTrue(hook_state["post_done"])
            self.assertEqual([], scan_errors)
            self.assertEqual(2, len(scan_results))
            self.assertEqual(1, remux_calls, "auto_remux_mp4 must execute exactly once")

            snap = manager.snapshot()
            self.assertEqual("", snap["tasks"][0]["error"])
            self.assertFalse(any(l["level"] == "error" for l in snap["logs"]))
            self.assertFalse(any(e["kind"] == "recording_error" for e in snap["events"]))

            all_assets = assets.list_assets()
            self.assertEqual(1, len(all_assets), f"Expected exactly 1 asset, got {all_assets}")
            final = all_assets[0]
            self.assertEqual(asset.id, final["id"])
            self.assertEqual(rid, final["room_id"])
            self.assertEqual("mp4", final["container"])
            self.assertEqual("ready", final["status"])
            self.assertFalse(session_dir.exists())
            self.assertEqual(0, len(assets._publish_journal))
            self.assertGreater(len(sha_ts), 0)
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_r8_p1_stale_completed_publish_journal_never_clobbers_edits_or_remux_mp4(self) -> None:
        import errno

        publish_dir = self._data_dir / "recordings"
        publish_dir.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        # Subtest A: Final publish_journal cleanup fails (leaving saved=True plan on disk),
        # user edits title/tags/starred, repeated restarts preserve edits & clean stale plan.
        s_a = store.create_capture_session_dir(publish_dir, "r8p1_a")
        staged_a = self._make_media(s_a / "r8_edit_keep.ts", fmt="ts", duration=2.0)
        w_a = store.begin_writing_asset(
            room_id="room_r8_a",
            platform="抖音直播",
            anchor_name="R8AnchorA",
            title="原始录制标题",
            file_path=staged_a,
            container="ts",
        )
        orig_journal_save = store._save_publish_journal_locked
        calls_a = 0

        def fail_cleanup_only_a() -> None:
            nonlocal calls_a
            calls_a += 1
            if calls_a >= 5:
                raise OSError(errno.EIO, "cleanup write failed")
            orig_journal_save()

        store._save_publish_journal_locked = fail_cleanup_only_a  # type: ignore[method-assign]
        try:
            published_a = store.finish_writing_asset(w_a.id, [staged_a], publish_dir=publish_dir, session_dir=s_a)
        finally:
            store._save_publish_journal_locked = orig_journal_save  # type: ignore[method-assign]

        self.assertEqual(1, len(published_a))
        persisted_a = json.loads((self._data_dir / "recorder" / "publish_journal.json").read_text(encoding="utf-8"))
        self.assertEqual(1, len(persisted_a))
        self.assertTrue(persisted_a[0]["items"][0]["saved"])

        store.update_asset(w_a.id, title="用户修改后的新标题", tags=["高光", "复查"], starred=True)
        edited_version = store.get_asset(w_a.id)["version"]

        # Restart 1 with cleanup STILL failing -> edits untouched
        restarted_a1 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_a1._save_publish_journal_locked = lambda: (_ for _ in ()).throw(OSError(errno.EIO, "still failing"))  # type: ignore[method-assign]
        restarted_a1.reconcile_on_startup()
        got_a1 = restarted_a1.get_asset(w_a.id)
        self.assertEqual("用户修改后的新标题", got_a1["title"])
        self.assertEqual(["高光", "复查"], got_a1["tags"])
        self.assertTrue(got_a1["starred"])
        self.assertEqual(edited_version, got_a1["version"])

        # Restart 2 with normal disk -> edits untouched, stale plan & session_dir cleaned
        restarted_a2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_a2.reconcile_on_startup()
        got_a2 = restarted_a2.get_asset(w_a.id)
        self.assertEqual("用户修改后的新标题", got_a2["title"])
        self.assertEqual(["高光", "复查"], got_a2["tags"])
        self.assertTrue(got_a2["starred"])
        self.assertEqual(edited_version, got_a2["version"])
        self.assertEqual(0, len(restarted_a2._publish_journal))
        self.assertFalse(s_a.exists())

        # Subtest B: Final cleanup fails -> real FFmpeg remux_asset_to_mp4(delete_raw=False) -> restart keeps MP4
        s_b = restarted_a2.create_capture_session_dir(publish_dir, "r8p1_b")
        staged_b = self._make_media(s_b / "r8_remux_keep.ts", fmt="ts", duration=2.0)
        w_b = restarted_a2.begin_writing_asset(
            room_id="room_r8_b",
            platform="抖音直播",
            anchor_name="R8AnchorB",
            title="转封装原标题",
            file_path=staged_b,
            container="ts",
        )
        orig_journal_save_b = restarted_a2._save_publish_journal_locked
        calls_b = 0

        def fail_cleanup_only_b() -> None:
            nonlocal calls_b
            calls_b += 1
            if calls_b >= 5:
                raise OSError(errno.EIO, "cleanup write failed b")
            orig_journal_save_b()

        restarted_a2._save_publish_journal_locked = fail_cleanup_only_b  # type: ignore[method-assign]
        try:
            restarted_a2.finish_writing_asset(w_b.id, [staged_b], publish_dir=publish_dir, session_dir=s_b)
        finally:
            restarted_a2._save_publish_journal_locked = orig_journal_save_b  # type: ignore[method-assign]

        remuxed_b = restarted_a2.remux_asset_to_mp4(w_b.id, delete_raw=False)
        self.assertEqual("mp4", remuxed_b["container"])
        self.assertTrue(remuxed_b["file_path"].endswith(".mp4"))
        self.assertTrue(remuxed_b["raw_path"].endswith(".ts"))
        self.assertTrue(Path(remuxed_b["file_path"]).is_file())
        self.assertTrue(Path(remuxed_b["raw_path"]).is_file())

        restarted_b = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_b.reconcile_on_startup()
        got_b = restarted_b.get_asset(w_b.id)
        self.assertEqual("mp4", got_b["container"])
        self.assertEqual(remuxed_b["file_path"], got_b["file_path"])
        self.assertEqual(remuxed_b["raw_path"], got_b["raw_path"])
        self.assertEqual(0, len(restarted_b._publish_journal))
        self.assertFalse(s_b.exists())

        # Subtest C: BOTH post-save item.saved update AND final cleanup fail -> saved=False on disk while asset committed
        s_c = restarted_b.create_capture_session_dir(publish_dir, "r8p1_c")
        staged_c = self._make_media(s_c / "r8_saved_false_keep.ts", fmt="ts", duration=2.0)
        w_c = restarted_b.begin_writing_asset(
            room_id="room_r8_c",
            platform="抖音直播",
            anchor_name="R8AnchorC",
            title="原始标题C",
            file_path=staged_c,
            container="ts",
        )
        orig_journal_save_c = restarted_b._save_publish_journal_locked
        calls_c = 0

        def fail_after_post_move_c() -> None:
            nonlocal calls_c
            calls_c += 1
            if calls_c >= 4:
                raise OSError(errno.ENOSPC, "journal save failed after assets save")
            orig_journal_save_c()

        restarted_b._save_publish_journal_locked = fail_after_post_move_c  # type: ignore[method-assign]
        try:
            restarted_b.finish_writing_asset(w_c.id, [staged_c], publish_dir=publish_dir, session_dir=s_c)
        finally:
            restarted_b._save_publish_journal_locked = orig_journal_save_c  # type: ignore[method-assign]

        persisted_c = [
            p for p in json.loads((self._data_dir / "recorder" / "publish_journal.json").read_text(encoding="utf-8"))
            if p["primary_asset_id"] == w_c.id
        ]
        self.assertEqual(1, len(persisted_c))
        self.assertFalse(persisted_c[0]["items"][0]["saved"])

        restarted_b.update_asset(w_c.id, title="二次改名C")
        remuxed_c = restarted_b.remux_asset_to_mp4(w_c.id, delete_raw=False)

        restarted_c = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_c.reconcile_on_startup()
        got_c = restarted_c.get_asset(w_c.id)
        self.assertEqual("二次改名C", got_c["title"])
        self.assertEqual("mp4", got_c["container"])
        self.assertEqual(remuxed_c["file_path"], got_c["file_path"])
        self.assertEqual(0, len(restarted_c._publish_journal))
        self.assertFalse(s_c.exists())

    def test_r8_p2_transient_srt_permission_error_recovers_without_overwriting_edits_or_remux(self) -> None:
        import local_proxy.assets as assets_mod

        publish_dir = self._data_dir / "recordings"
        publish_dir.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        # Subtest A: .srt fails with PermissionError during finish_writing_asset; user edits title & remuxes;
        # restart recovers .srt next to MP4 without overwriting title or MP4!
        s_a = store.create_capture_session_dir(publish_dir, "r8p2_a")
        vid_a = self._make_media(s_a / "r8_srt_perm.ts", fmt="ts", duration=2.0)
        srt_a = vid_a.with_suffix(".srt")
        srt_a_text = "1\n00:00:00,000 --> 00:00:02,000\nr8 srt recovered\n\n"
        srt_a.write_text(srt_a_text, encoding="utf-8")
        w_a = store.begin_writing_asset(
            room_id="room_r8p2_a",
            platform="抖音直播",
            anchor_name="R8P2A",
            title="字幕失败原标题",
            file_path=vid_a,
            container="ts",
            subtitle_path=srt_a,
        )

        orig_move = assets_mod._move_no_overwrite

        def perm_fail_on_srt(src: Path, dst: Path, **kwargs):
            if src.suffix.lower() == ".srt":
                raise PermissionError("simulated AV lock on srt")
            return orig_move(src, dst, **kwargs)

        assets_mod._move_no_overwrite = perm_fail_on_srt
        try:
            finished_a = store.finish_writing_asset(w_a.id, [vid_a], publish_dir=publish_dir, session_dir=s_a)
        finally:
            assets_mod._move_no_overwrite = orig_move

        self.assertEqual(1, len(finished_a))
        cur_a = store.get_asset(w_a.id)
        self.assertEqual("ready", cur_a["status"])
        self.assertFalse(cur_a["has_subtitles"])
        self.assertEqual(assets_mod.PENDING_SRT_NOTICE, cur_a["post_error"])
        self.assertTrue(srt_a.is_file())
        self.assertTrue(s_a.is_dir())
        self.assertEqual(1, len(store._publish_journal))

        store.update_asset(w_a.id, title="先改标题再补字幕")
        remuxed_a = store.remux_asset_to_mp4(w_a.id, delete_raw=False)
        self.assertEqual("mp4", remuxed_a["container"])

        restarted_a = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_a.reconcile_on_startup()
        got_a = restarted_a.get_asset(w_a.id)
        self.assertEqual("先改标题再补字幕", got_a["title"])
        self.assertEqual("mp4", got_a["container"])
        self.assertEqual(remuxed_a["file_path"], got_a["file_path"])
        self.assertEqual(remuxed_a["raw_path"], got_a["raw_path"])
        self.assertTrue(got_a["has_subtitles"])
        self.assertEqual(str(Path(remuxed_a["file_path"]).with_suffix(".srt")), got_a["subtitle_path"])
        self.assertEqual(srt_a_text, Path(got_a["subtitle_path"]).read_text(encoding="utf-8"))
        self.assertEqual("", got_a["post_error"])
        self.assertFalse(s_a.exists())
        self.assertEqual(0, len(restarted_a._publish_journal))

        # Subtest B: In-process recovery via scan_directories once transient lock clears
        s_b = restarted_a.create_capture_session_dir(publish_dir, "r8p2_b")
        vid_b = self._make_media(s_b / "r8_srt_scan.ts", fmt="ts", duration=2.0)
        srt_b = vid_b.with_suffix(".srt")
        srt_b_text = "1\n00:00:00,000 --> 00:00:02,000\nr8 srt scan recovered\n\n"
        srt_b.write_text(srt_b_text, encoding="utf-8")
        w_b = restarted_a.begin_writing_asset(
            room_id="room_r8p2_b",
            platform="抖音直播",
            anchor_name="R8P2B",
            title="扫描补字幕",
            file_path=vid_b,
            container="ts",
            subtitle_path=srt_b,
        )
        assets_mod._move_no_overwrite = perm_fail_on_srt
        try:
            restarted_a.finish_writing_asset(w_b.id, [vid_b], publish_dir=publish_dir, session_dir=s_b)
        finally:
            assets_mod._move_no_overwrite = orig_move

        self.assertTrue(srt_b.is_file())
        restarted_a.scan_directories(prune_missing=True)
        got_b = restarted_a.get_asset(w_b.id)
        self.assertTrue(got_b["has_subtitles"])
        self.assertEqual(srt_b_text, Path(got_b["subtitle_path"]).read_text(encoding="utf-8"))
        self.assertEqual("", got_b["post_error"])
        self.assertFalse(s_b.exists())
        self.assertEqual(0, len(restarted_a._publish_journal))

    def test_r9_p2_1_index_only_delete_persists_tombstone_vs_real_first_save_failure(self) -> None:
        import errno
        import hashlib

        publish_dir = self._data_dir / "recordings"
        publish_dir.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        # Case A: Asset saved cleanly while publish_journal retained saved=False -> index_only delete keeps disk file
        # and persists tombstone so restart cleans stale plan WITHOUT resurrecting the removed asset ID!
        s_a = store.create_capture_session_dir(publish_dir, "r9_idx_del")
        vid_a = self._make_media(s_a / "r9_index_only.ts", fmt="ts", duration=2.0)
        srt_a = vid_a.with_suffix(".srt")
        srt_a.write_text("1\n00:00:00,000 --> 00:00:02,000\nr9 a\n\n", encoding="utf-8")
        sha_a = hashlib.sha256(vid_a.read_bytes()).hexdigest()
        w_a = store.begin_writing_asset(
            room_id="room_r9_a",
            platform="抖音直播",
            anchor_name="R9A",
            title="仅删索引标题",
            file_path=vid_a,
            container="ts",
            subtitle_path=srt_a,
        )
        orig_journal_save = store._save_publish_journal_locked
        calls_a = 0

        def fail_post_commit_journal() -> None:
            nonlocal calls_a
            calls_a += 1
            if calls_a >= 4:
                raise OSError(errno.ENOSPC, "journal write failed after assets save")
            orig_journal_save()

        store._save_publish_journal_locked = fail_post_commit_journal  # type: ignore[method-assign]
        try:
            store.finish_writing_asset(w_a.id, [vid_a], publish_dir=publish_dir, session_dir=s_a)
        finally:
            store._save_publish_journal_locked = orig_journal_save  # type: ignore[method-assign]

        persisted_plan = [
            p for p in json.loads((self._data_dir / "recorder" / "publish_journal.json").read_text(encoding="utf-8"))
            if p["primary_asset_id"] == w_a.id
        ]
        self.assertEqual(1, len(persisted_plan))
        self.assertFalse(persisted_plan[0]["items"][0]["saved"])

        # Fault clears; remove ONLY the index entry (keeping disk file)
        del_res = store.delete_asset(w_a.id, permanent=False)
        self.assertTrue(del_res["ok"])
        self.assertNotIn(w_a.id, {a["id"] for a in store.list_assets()})
        published_vid_a = publish_dir / "r9_index_only.ts"
        self.assertTrue(published_vid_a.is_file())
        self.assertEqual(sha_a, hashlib.sha256(published_vid_a.read_bytes()).hexdigest())

        # Simulate a memory-only prune: the on-disk plan still references this asset.
        with store._lock:
            store._publish_journal.clear()
            for i in range(2200):
                store._record_deleted_asset_id_locked(f"later_delete_{i}")
            store._save_locked()
        self.assertIn(w_a.id, store._deleted_asset_ids)

        restarted_a = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        self.assertNotIn(w_a.id, {a["id"] for a in restarted_a.list_assets()})
        restarted_a.reconcile_on_startup()
        self.assertNotIn(w_a.id, {a["id"] for a in restarted_a.list_assets()})
        self.assertTrue(published_vid_a.is_file())
        self.assertEqual(sha_a, hashlib.sha256(published_vid_a.read_bytes()).hexdigest())
        self.assertEqual(0, len(restarted_a._publish_journal))
        self.assertFalse(s_a.exists())

        # Case B: Genuine first-time index save failure across 2 segments must still recover BOTH segments & original ID
        s_b = restarted_a.create_capture_session_dir(publish_dir, "r9_real_fail")
        seg0 = self._make_media(s_b / "r9_first_fail_000.ts", fmt="ts", duration=2.0)
        seg1 = self._make_media(s_b / "r9_first_fail_001.ts", fmt="ts", duration=2.0)
        sha_b0 = hashlib.sha256(seg0.read_bytes()).hexdigest()
        sha_b1 = hashlib.sha256(seg1.read_bytes()).hexdigest()
        w_b = restarted_a.begin_writing_asset(
            room_id="room_r9_b",
            platform="抖音直播",
            anchor_name="R9B",
            title="真实首次失败恢复",
            file_path=seg0,
            container="ts",
        )
        orig_save_b = restarted_a._save_locked
        restarted_a._save_locked = lambda: (_ for _ in ()).throw(OSError(errno.ENOSPC, "first index save failed"))  # type: ignore[method-assign]
        try:
            with self.assertRaises(OSError):
                restarted_a.finish_writing_asset(w_b.id, [seg0, seg1], publish_dir=publish_dir, session_dir=s_b)
        finally:
            restarted_a._save_locked = orig_save_b  # type: ignore[method-assign]

        restarted_b = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        restarted_b.reconcile_on_startup()
        b_assets = [a for a in restarted_b.list_assets() if a["room_id"] == "room_r9_b"]
        self.assertEqual(2, len(b_assets))
        self.assertIn(w_b.id, {a["id"] for a in b_assets})
        for item in b_assets:
            self.assertEqual("ready", item["status"])
        self.assertEqual(
            {sha_b0, sha_b1},
            {hashlib.sha256(Path(a["file_path"]).read_bytes()).hexdigest() for a in b_assets},
        )
        self.assertEqual(0, len(restarted_b._publish_journal))
        self.assertFalse(s_b.exists())

    def test_r10_same_process_video_recovery_retries_failed_index_save(self) -> None:
        from unittest.mock import patch

        publish_dir = self._data_dir / "recordings"
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        session = store.create_capture_session_dir(publish_dir, "r10_video_retry")
        segments = [
            self._make_media(session / f"r10_{i:03d}.ts", fmt="ts", duration=2.0)
            for i in range(2)
        ]
        asset = store.begin_writing_asset(
            room_id="r10_retry", platform="test", anchor_name="test", title="test",
            file_path=segments[0], container="ts",
        )
        with patch.object(store, "_save_locked", side_effect=OSError("recording save failed")):
            with self.assertRaises(OSError):
                store.finish_writing_asset(asset.id, segments, publish_dir=publish_dir, session_dir=session)
        with patch.object(store, "_save_locked", side_effect=OSError("first recovery save failed")):
            with store._lock:
                store._reconcile_publish_journal_locked()
        self.assertEqual("writing", store._assets[asset.id].status)
        self.assertEqual(1, len(store._assets))
        self.assertTrue(store._publish_journal)

        # An I/O error while examining the second segment can interrupt a
        # recovery after it staged the first segment's index update.
        original_stat = Path.stat
        def second_segment_disappears(path: Path, *args, **kwargs):
            if (path.name == segments[1].name
                    and store._assets[asset.id].status == "ready"):
                raise FileNotFoundError("second segment temporarily unavailable")
            return original_stat(path, *args, **kwargs)

        with patch.object(Path, "stat", new=second_segment_disappears):
            with store._lock:
                store._reconcile_publish_journal_locked()
        self.assertEqual("writing", store._assets[asset.id].status)
        self.assertEqual(1, len(store._assets))
        self.assertTrue(store._publish_journal)
        store.scan_directories()
        restarted = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        self.assertEqual("ready", restarted._assets[asset.id].status)
        self.assertEqual(2, len(restarted._assets))
        self.assertFalse(restarted._publish_journal)

    def test_r10_pending_srt_recovery_rejects_inferred_foreign_attachment(self) -> None:
        from unittest.mock import patch
        from local_proxy import assets as assets_module

        publish_dir = self._data_dir / "recordings"
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        session = store.create_capture_session_dir(publish_dir, "r10_pending")
        video = self._make_media(session / "r10_pending.ts", fmt="ts", duration=2.0)
        staged_srt = video.with_suffix(".srt")
        staged_srt.write_text("recorded subtitle", encoding="utf-8")
        asset = store.begin_writing_asset(
            room_id="r10", platform="test", anchor_name="test", title="test",
            file_path=video, container="ts", subtitle_path=staged_srt,
        )
        original_move = assets_module._move_no_overwrite

        def fail_srt(src: Path, dst: Path, **kwargs) -> None:
            if src.suffix == ".srt":
                raise PermissionError("temporary subtitle lock")
            original_move(src, dst, **kwargs)

        foreign_srt = publish_dir / "r10_pending.srt"
        with patch.object(assets_module, "_move_no_overwrite", side_effect=fail_srt):
            store.finish_writing_asset(asset.id, [video], publish_dir=publish_dir, session_dir=session)
            foreign_srt.write_text("foreign subtitle", encoding="utf-8")
            asset.file_mtime_ns = 0
            store.scan_directories()
            self.assertFalse(asset.has_subtitles)
            self.assertTrue(staged_srt.is_file())
            self.assertTrue(store._publish_journal)
            # Older versions could already have persisted a guessed binding.
            asset.has_subtitles = True
            asset.subtitle_path = str(foreign_srt)
            store._save_locked()

        restarted = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        with patch.object(restarted, "_save_locked", side_effect=OSError("subtitle index save failed")):
            with restarted._lock:
                restarted._reconcile_publish_journal_locked()
        self.assertEqual(str(foreign_srt), restarted._assets[asset.id].subtitle_path)
        self.assertTrue(restarted._publish_journal)
        restarted.scan_directories()
        restarted = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        attached = Path(restarted._assets[asset.id].subtitle_path)
        self.assertEqual("recorded subtitle", attached.read_text(encoding="utf-8"))
        self.assertEqual("foreign subtitle", foreign_srt.read_text(encoding="utf-8"))
        self.assertFalse(staged_srt.exists())
        self.assertFalse(restarted._publish_journal)

    def test_r9_p2_2_reprobe_scan_preserves_explicit_disambiguated_srt_over_external_same_stem(self) -> None:
        publish_dir = self._data_dir / "recordings"
        publish_dir.mkdir(parents=True, exist_ok=True)
        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)

        session_dir = store.create_capture_session_dir(publish_dir, "r9_srt_reprobe")
        staged_vid = self._make_media(session_dir / "sample.ts", fmt="ts", duration=2.0)
        staged_srt = staged_vid.with_suffix(".srt")
        real_srt_text = "1\n00:00:00,000 --> 00:00:02,000\nreal recorded srt\n\n"
        staged_srt.write_text(real_srt_text, encoding="utf-8")

        w_item = store.begin_writing_asset(
            room_id="room_r9_srt",
            platform="抖音直播",
            anchor_name="R9Srt",
            title="字幕防篡改",
            file_path=staged_vid,
            container="ts",
            subtitle_path=staged_srt,
        )

        # Plant a foreign same-stem sample.srt right before moving staged_srt -> forces sample_1.srt
        foreign_srt = publish_dir / "sample.srt"
        foreign_srt_text = "1\n00:00:00,000 --> 00:00:01,000\nexternal foreign srt\n\n"
        orig_pub_srt = store._publish_companion_srt

        def plant_foreign_then_pub(s_srt: Path, f_file: Path, p_dir: Path, **kwargs):
            if not foreign_srt.exists():
                foreign_srt.write_text(foreign_srt_text, encoding="utf-8")
            return orig_pub_srt(s_srt, f_file, p_dir, **kwargs)

        store._publish_companion_srt = plant_foreign_then_pub  # type: ignore[method-assign]
        try:
            finished = store.finish_writing_asset(w_item.id, [staged_vid], publish_dir=publish_dir, session_dir=session_dir)
        finally:
            store._publish_companion_srt = orig_pub_srt  # type: ignore[method-assign]

        self.assertEqual(1, len(finished))
        expected_vid = publish_dir / "sample.ts"
        expected_srt = publish_dir / "sample_1.srt"
        self.assertEqual(str(expected_vid), finished[0].file_path)
        self.assertEqual(str(expected_srt), finished[0].subtitle_path)
        self.assertTrue(expected_srt.is_file())
        self.assertEqual(foreign_srt_text, foreign_srt.read_text(encoding="utf-8"))

        # Bump video mtime so scan_directories enters to_probe_update -> must keep sample_1.srt!
        cur_stat = expected_vid.stat()
        os.utime(expected_vid, ns=(cur_stat.st_atime_ns, cur_stat.st_mtime_ns + 5_000_000_000))
        scan1 = store.scan_directories(prune_missing=True)
        self.assertEqual(1, scan1["scan"]["updated"])
        after_scan1 = store.get_asset(w_item.id)
        self.assertTrue(after_scan1["has_subtitles"])
        self.assertEqual(str(expected_srt), after_scan1["subtitle_path"])
        self.assertEqual(real_srt_text, Path(after_scan1["subtitle_path"]).read_text(encoding="utf-8"))
        self.assertEqual(foreign_srt_text, foreign_srt.read_text(encoding="utf-8"))

        # Only when sample_1.srt is actually gone should fallback re-discover sample.srt
        expected_srt.unlink()
        cur_stat2 = expected_vid.stat()
        os.utime(expected_vid, ns=(cur_stat2.st_atime_ns, cur_stat2.st_mtime_ns + 10_000_000_000))
        scan2 = store.scan_directories(prune_missing=True)
        self.assertEqual(1, scan2["scan"]["updated"])
        after_scan2 = store.get_asset(w_item.id)
        self.assertTrue(after_scan2["has_subtitles"])
        self.assertEqual(str(foreign_srt), after_scan2["subtitle_path"])

    def test_asset_library_extended_sort_keys_and_created_after_http_filter(self) -> None:
        from local_proxy.assets import MediaAsset as AssetRecord

        store = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        now = time.time()
        older = self._make_media(self._data_dir / "recordings" / "beta_clip.ts", fmt="ts", duration=2.0)
        newer = self._make_media(self._data_dir / "recordings" / "alpha_clip.mp4", fmt="mp4", duration=4.0)
        with store._lock:
            store._assets["a_older"] = AssetRecord(
                id="a_older",
                room_id="r1",
                platform="抖音直播",
                anchor_name="A",
                title="Beta Clip",
                file_path=str(older),
                container="ts",
                duration_sec=120.0,
                size_bytes=5000,
                status="ready",
                created_at=now - 20 * 86400,
                updated_at=now - 20 * 86400,
            )
            store._assets["b_newer"] = AssetRecord(
                id="b_newer",
                room_id="r1",
                platform="B站直播",
                anchor_name="B",
                title="Alpha Clip",
                file_path=str(newer),
                container="mp4",
                duration_sec=30.0,
                size_bytes=2000,
                status="ready",
                created_at=now - 3600,
                updated_at=now - 3600,
            )

        self.assertEqual(
            ["b_newer", "a_older"],
            [item["id"] for item in store.list_assets_with_facets(sort="duration_asc")["assets"]],
        )
        self.assertEqual(
            ["a_older", "b_newer"],
            [item["id"] for item in store.list_assets_with_facets(sort="title_desc")["assets"]],
        )
        self.assertEqual(
            ["b_newer", "a_older"],
            [item["id"] for item in store.list_assets_with_facets(sort="container_asc")["assets"]],
        )
        self.assertEqual(
            ["a_older", "b_newer"],
            [item["id"] for item in store.list_assets_with_facets(sort="container_desc")["assets"]],
        )

        orig_asset_store = server_module.ASSET_STORE
        server_module.ASSET_STORE = store
        server, base_url = _start_server()
        try:
            res_recent = _get_json(f"{base_url}/api/recorder/assets?{urlencode({'created_after': now - 7 * 86400, 'sort': 'duration_asc'})}")
            self.assertTrue(res_recent["ok"])
            self.assertEqual(["b_newer"], [item["id"] for item in res_recent["assets"]])

            for invalid in ("invalid", "inf", "1e999", "NaN", "-1", "0"):
                with self.subTest(created_after=invalid):
                    query = urlencode({"created_after": invalid, "sort": "container_desc"})
                    res = _get_json(f"{base_url}/api/recorder/assets?{query}")
                    self.assertEqual(["a_older", "b_newer"], [item["id"] for item in res["assets"]])
        finally:
            server.shutdown()
            server.server_close()
            server_module.ASSET_STORE = orig_asset_store

    def test_offline_poll_with_platform_echo_never_overwrites_saved_anchor_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = AssetStore(root, lambda: "", lambda: "")
            cookies = PlatformCookieStore(root / "config")
            notifier = PushPlusNotifier(root, root / "config", burst_merge_sec=0.05)
            fake_resolve = SimpleNamespace(
                ok=False,
                is_live=False,
                platform="抖音直播",
                anchor_name="抖音直播",
                title="",
                error="offline",
                error_code="offline",
                codec="",
                selected_type="",
            )
            manager = RecorderManager(
                root,
                assets,
                cookies,
                lambda _u, _q, _c, _p: fake_resolve,
                lambda: "",
                lambda _u: "抖音直播",
                notifier=notifier,
            )
            try:
                added = manager.add_tasks([{
                    "room_url": "https://live.douyin.com/preserve123",
                    "monitor_enabled": True,
                    "notify_enabled": True,
                }])
                self.assertEqual(1, added["added"])
                task_id = added["snapshot"]["tasks"][0]["id"]
                with manager._lock:
                    manager.tasks[task_id].anchor_name = "主播保留测试"

                manager._probe_room_notify_only(task_id)
                with manager._lock:
                    self.assertEqual("主播保留测试", manager.tasks[task_id].anchor_name)

                ok, _finalized, _state, _err = manager._start_task_capture_with_probe_info(
                    task_id,
                    prefetched_resolve=fake_resolve,
                )
                self.assertFalse(ok)
                with manager._lock:
                    self.assertEqual("主播保留测试", manager.tasks[task_id].anchor_name)
            finally:
                manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_build_capture_plan_prepares_hls_and_http_fallbacks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = AssetStore(root, lambda: self.ffmpeg, lambda: self.ffprobe)
            cookies = PlatformCookieStore(root / "config")
            manager = RecorderManager(
                root,
                assets,
                cookies,
                lambda _u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False),
                lambda: self.ffmpeg,
                lambda _u: "抖音直播",
            )
            try:
                added = manager.add_tasks([{
                    "room_url": "https://v.douyin.com/fallback-plan",
                    "monitor_enabled": False,
                }])
                tid = added["snapshot"]["tasks"][0]["id"]
                with manager._lock:
                    task = manager.tasks[tid]
                    task.platform = "抖音直播"
                    task.anchor_name = "主播F"
                    task.title = "测试"
                resolve_res = SimpleNamespace(
                    ok=True,
                    is_live=True,
                    flv_url="http://pull-flv-c11.douyincdn.com/stage/live.flv",
                    m3u8_url="http://pull-hls-c11.douyincdn.com/stage/live.m3u8",
                    selected_url="http://pull-flv-c11.douyincdn.com/stage/live.flv",
                    codec="h264",
                )
                cmd, ctx, _primary, _srt, _fmt = manager._build_capture_plan(task, resolve_res, "")
                try:
                    self.assertIn("https://pull-flv-c11.douyincdn.com/stage/live.flv", cmd)
                    self.assertEqual(2, len(ctx.fallback_commands))
                    labels = [label for label, _ in ctx.fallback_commands]
                    self.assertEqual(["HLS 备用流", "HTTP 回退流"], labels)
                    self.assertIn(
                        "https://pull-hls-c11.douyincdn.com/stage/live.m3u8",
                        ctx.fallback_commands[0][1],
                    )
                    self.assertIn(
                        "http://pull-flv-c11.douyincdn.com/stage/live.flv",
                        ctx.fallback_commands[1][1],
                    )
                finally:
                    if ctx.session_dir is not None:
                        assets.cleanup_capture_session_dir(ctx.session_dir)

                with manager._lock:
                    task.platform = "自定义直播源"
                _cmd2, ctx2, _p2, _s2, _f2 = manager._build_capture_plan(task, resolve_res, "")
                try:
                    self.assertEqual([], ctx2.fallback_commands)
                finally:
                    if ctx2.session_dir is not None:
                        assets.cleanup_capture_session_dir(ctx2.session_dir)
            finally:
                manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_startup_dns_failure_falls_back_to_hls_and_publishes_ready_asset(self) -> None:
        from local_proxy.recorder import _ActiveCapture

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = AssetStore(root, lambda: self.ffmpeg, lambda: self.ffprobe)
            cookies = PlatformCookieStore(root / "config")
            manager = RecorderManager(
                root,
                assets,
                cookies,
                lambda _u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False),
                lambda: self.ffmpeg,
                lambda _u: "抖音直播",
            )
            try:
                added = manager.add_tasks([{
                    "room_url": "https://v.douyin.com/dns-fallback",
                    "monitor_enabled": False,
                }])
                tid = added["snapshot"]["tasks"][0]["id"]
                manager.update_settings({"auto_remux_mp4": False})
                publish_dir = root / "recordings"
                session_dir = assets.create_capture_session_dir(publish_dir, "fb01")
                target_ts = session_dir / "fallback_test.ts"
                # Simulate FFmpeg creating a 0-byte stub before DNS failure.
                target_ts.write_bytes(b"")

                asset = assets.begin_writing_asset(
                    room_id=tid,
                    platform="抖音直播",
                    anchor_name="抖音测试主播",
                    title="DNS回退",
                    file_path=target_ts,
                    container="ts",
                )

                fail_cmd = [
                    sys.executable,
                    "-c",
                    (
                        "import sys; "
                        "sys.stderr.write('[tcp @ 0001] Failed to resolve hostname "
                        "a32f66ab.v.smtcdns.net: The name does not resolve for the supplied parameters\\n'); "
                        "sys.exit(1)"
                    ),
                ]
                fallback_cmd = [
                    self.ffmpeg,
                    "-n",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc=size=320x180:rate=10:duration=1",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=1",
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
                    str(target_ts),
                ]
                proc = subprocess.Popen(
                    fail_cmd,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                )
                ctx = _ActiveCapture(
                    room_id=tid,
                    generation=0,
                    asset_id=asset.id,
                    process=proc,
                    output_dir=session_dir,
                    single_file=target_ts,
                    started_mono=time.monotonic(),
                    publish_dir=publish_dir,
                    session_dir=session_dir,
                    fallback_commands=[("HLS 备用流", fallback_cmd)],
                )
                with manager._lock:
                    manager._active_captures[tid] = ctx
                    manager.tasks[tid].state = "recording"
                    manager.tasks[tid].active_asset_id = asset.id

                manager._watch_capture_worker(tid, ctx)

                snap = manager.snapshot()
                task_pub = snap["tasks"][0]
                self.assertEqual("", task_pub["error"])
                self.assertNotEqual("error", task_pub["state"])
                ready = [item for item in assets.list_assets() if item["status"] == "ready"]
                self.assertEqual(1, len(ready))
                self.assertGreater(ready[0]["size_bytes"], 0)
                self.assertTrue(
                    any("已自动切换至HLS 备用流重试录制" in entry["message"] for entry in snap["logs"])
                )
            finally:
                manager.stop_all(wait=True, timeout=2.0, shutdown=True)

    def test_startup_fallback_respects_stop_request_and_low_disk_guard(self) -> None:
        from local_proxy.recorder import _ActiveCapture

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = AssetStore(root, lambda: self.ffmpeg, lambda: self.ffprobe)
            cookies = PlatformCookieStore(root / "config")
            disk_free = {"bytes": 100 * 1024 * 1024 * 1024}

            def custom_disk(_path: Path):
                return SimpleNamespace(
                    total=200 * 1024 * 1024 * 1024,
                    used=200 * 1024 * 1024 * 1024 - disk_free["bytes"],
                    free=disk_free["bytes"],
                )

            manager = RecorderManager(
                root,
                assets,
                cookies,
                lambda _u, _q, _c, _p: SimpleNamespace(ok=False, is_live=False),
                lambda: self.ffmpeg,
                lambda _u: "抖音直播",
                disk_usage_fn=custom_disk,
            )
            try:
                added = manager.add_tasks([{
                    "room_url": "https://v.douyin.com/no-fallback",
                    "monitor_enabled": False,
                }])
                tid = added["snapshot"]["tasks"][0]["id"]
                publish_dir = root / "recordings"

                for case in ("stopped", "low_disk"):
                    with self.subTest(case=case):
                        disk_free["bytes"] = (
                            100 * 1024 * 1024 if case == "low_disk" else 100 * 1024 * 1024 * 1024
                        )
                        session_dir = assets.create_capture_session_dir(publish_dir, f"guard_{case}")
                        target_ts = session_dir / f"{case}.ts"
                        marker = root / f"fallback_ran_{case}.flag"
                        asset = assets.begin_writing_asset(
                            room_id=tid,
                            platform="抖音直播",
                            anchor_name="GuardAnchor",
                            title=case,
                            file_path=target_ts,
                            container="ts",
                        )
                        fail_cmd = [
                            sys.executable,
                            "-c",
                            "import sys; sys.stderr.write('Failed to resolve hostname x.v.smtcdns.net\\n'); sys.exit(1)",
                        ]
                        fb_cmd = [
                            sys.executable,
                            "-c",
                            f"from pathlib import Path; Path({str(marker)!r}).write_text('ran')",
                        ]
                        proc = subprocess.Popen(
                            fail_cmd,
                            stdin=subprocess.PIPE,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE,
                        )
                        ctx = _ActiveCapture(
                            room_id=tid,
                            generation=0,
                            asset_id=asset.id,
                            process=proc,
                            output_dir=session_dir,
                            single_file=target_ts,
                            started_mono=time.monotonic(),
                            stop_requested=(case == "stopped"),
                            publish_dir=publish_dir,
                            session_dir=session_dir,
                            fallback_commands=[("HLS 备用流", fb_cmd)],
                        )
                        with manager._lock:
                            manager._active_captures[tid] = ctx
                            manager.tasks[tid].state = "recording"
                            manager.tasks[tid].active_asset_id = asset.id
                        manager._watch_capture_worker(tid, ctx)
                        self.assertFalse(
                            marker.exists(),
                            f"Fallback must NOT spawn when guard={case}",
                        )
            finally:
                manager.stop_all(wait=True, timeout=2.0, shutdown=True)

    def test_crash_mid_recording_with_pending_remux_recovers_and_converts_to_mp4(self) -> None:
        publish_dir = self._data_dir / "recordings" / "CrashRoom"
        publish_dir.mkdir(parents=True, exist_ok=True)
        assets1 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        session_dir = assets1.create_capture_session_dir(publish_dir, "crash01")
        seg0 = self._make_media(session_dir / "crash_seg_000.ts", fmt="ts", duration=2.0)
        seg1 = self._make_media(session_dir / "crash_seg_001.ts", fmt="ts", duration=2.0)

        writing = assets1.begin_writing_asset(
            room_id="r_crash",
            platform="自定义直播源",
            anchor_name="CrashAnchor",
            title="crash_live",
            file_path=seg0,
            container="ts",
            pending_remux={"reencode_h264": False, "delete_raw": True},
        )
        self.assertEqual(
            {"reencode_h264": False, "delete_raw": True},
            assets1.get_asset(writing.id)["pending_remux"],
        )

        # Simulate abrupt process death without finish_writing_asset, then fresh startup
        assets2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies2 = PlatformCookieStore(self._data_dir / "config")
        manager2 = RecorderManager(
            self._data_dir,
            assets2,
            cookies2,
            lambda _u, _q, _c, _p: server_module.ResolveResult(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager2.reconcile_on_startup()
            deadline = time.monotonic() + 20.0
            while time.monotonic() < deadline:
                cur_assets = assets2.list_assets()
                if (
                    len(cur_assets) == 2
                    and all(
                        a["status"] == "ready"
                        and a["container"] == "mp4"
                        and not a.get("pending_remux")
                        and not a.get("raw_path")
                        for a in cur_assets
                    )
                ):
                    break
                time.sleep(0.15)
            cur_assets = assets2.list_assets()
            self.assertEqual(2, len(cur_assets))
            for item in cur_assets:
                self.assertEqual("ready", item["status"])
                self.assertEqual("mp4", item["container"])
                self.assertIsNone(item.get("pending_remux"))
                self.assertEqual("", item["raw_path"])
                mp4_path = Path(item["file_path"])
                self.assertTrue(mp4_path.is_file())
                self.assertFalse(mp4_path.with_suffix(".ts").exists())
                probed = assets2.probe_media(mp4_path)
                self.assertGreater(probed["duration_sec"], 0.5)
            self.assertFalse(session_dir.exists())
            self.assertFalse(seg0.exists())
            self.assertFalse(seg1.exists())
        finally:
            manager2.stop_all(wait=True, timeout=4.0, shutdown=True)

    def test_truncated_crash_ts_remuxes_cleanly_to_valid_mp4(self) -> None:
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        full_ts = self._make_media(self._data_dir / "recordings" / "full_src.ts", fmt="ts", duration=3.0)
        raw_bytes = full_ts.read_bytes()
        # Cut mid-188-byte MPEG-TS packet to simulate power-loss truncation
        cut_len = int(len(raw_bytes) * 0.72)
        if cut_len % 188 == 0:
            cut_len -= 73
        self.assertNotEqual(0, cut_len % 188)
        truncated_ts = self._data_dir / "recordings" / "truncated_crash.ts"
        truncated_ts.write_bytes(raw_bytes[:cut_len])
        full_ts.unlink()

        asset = assets.begin_writing_asset(
            room_id="r_trunc",
            platform="自定义直播源",
            anchor_name="TruncAnchor",
            title="trunc",
            file_path=truncated_ts,
            container="ts",
        )
        assets.finish_writing_asset(asset.id, [truncated_ts])

        remuxed = assets.remux_asset_to_mp4(asset.id, reencode_h264=False, delete_raw=True)
        self.assertEqual("ready", remuxed["status"])
        self.assertEqual("mp4", remuxed["container"])
        self.assertIsNone(remuxed.get("pending_remux"))
        mp4_path = Path(remuxed["file_path"])
        self.assertTrue(mp4_path.is_file())
        self.assertFalse(truncated_ts.exists())
        probed = assets.probe_media(mp4_path)
        self.assertTrue(probed["has_video"])
        self.assertGreater(probed["duration_sec"], 0.5)

    def test_imported_ts_remux_keep_raw_populates_raw_path_and_scan_never_duplicates(self) -> None:
        assets = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        imported_ts = self._make_media(self._data_dir / "recordings" / "ImportedAnchor" / "imported.ts", fmt="ts", duration=2.0)

        scan1 = assets.scan_directories(prune_missing=True)
        self.assertEqual(1, scan1["scan"]["added"])
        listed1 = assets.list_assets()
        self.assertEqual(1, len(listed1))
        self.assertEqual("", listed1[0]["raw_path"])
        self.assertEqual("ts", listed1[0]["container"])

        remuxed = assets.remux_asset_to_mp4(listed1[0]["id"], reencode_h264=False, delete_raw=False)
        self.assertEqual("mp4", remuxed["container"])
        self.assertEqual(str(imported_ts.resolve()), str(Path(remuxed["raw_path"]).resolve()))
        self.assertTrue(imported_ts.is_file())
        self.assertTrue(Path(remuxed["file_path"]).is_file())

        scan2 = assets.scan_directories(prune_missing=True)
        self.assertEqual(0, scan2["scan"]["added"])
        listed2 = assets.list_assets()
        self.assertEqual(1, len(listed2))
        self.assertEqual(remuxed["id"], listed2[0]["id"])
        self.assertEqual("mp4", listed2[0]["container"])
        self.assertEqual(str(imported_ts.resolve()), str(Path(listed2[0]["raw_path"]).resolve()))

    def test_batch_remux_queue_http_route_dedup_skip_reasons_delete_raw_and_shutdown(self) -> None:
        server_module.configure_data_dir(str(self._data_dir))
        proxy_srv, proxy_base = _start_server()
        try:
            rec_dir = self._data_dir / "recordings" / "BatchRoom"
            ts1 = self._make_media(rec_dir / "batch_1.ts", fmt="ts", duration=2.0)
            ts2 = self._make_media(rec_dir / "batch_2.ts", fmt="ts", duration=2.0)
            mov1 = self._make_media(rec_dir / "batch_3.mov", fmt="mov", duration=1.5)
            mp4_existing = self._make_media(rec_dir / "already.mp4", fmt="mp4", duration=1.5)
            mp3_audio = rec_dir / "audio_only.mp3"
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
                    "sine=frequency=440:duration=1",
                    "-c:a",
                    "libmp3lame",
                    str(mp3_audio),
                ],
                check=True,
                capture_output=True,
                timeout=20,
            )
            missing_ts = self._make_media(rec_dir / "vanished.ts", fmt="ts", duration=1.0)
            corrupted_ts = self._make_media(rec_dir / "salvage.ts", fmt="ts", duration=1.5)

            server_module.ASSET_STORE.scan_directories(prune_missing=True)
            by_name = {Path(a["file_path"]).name: a for a in server_module.ASSET_STORE.list_assets()}
            id_ts1 = by_name["batch_1.ts"]["id"]
            id_ts2 = by_name["batch_2.ts"]["id"]
            id_mov1 = by_name["batch_3.mov"]["id"]
            id_mp4 = by_name["already.mp4"]["id"]
            id_mp3 = by_name["audio_only.mp3"]["id"]
            id_missing = by_name["vanished.ts"]["id"]
            id_corrupted = by_name["salvage.ts"]["id"]

            missing_ts.unlink()
            with server_module.ASSET_STORE._lock:
                server_module.ASSET_STORE._assets[id_corrupted].status = "corrupted"
                server_module.ASSET_STORE._save_locked()

            # Invalid payloads must return HTTP 400
            for bad_payload in ({}, {"ids": []}, {"ids": "not-a-list"}, {"ids": [123]}):
                req = Request(
                    f"{proxy_base}/api/recorder/assets/remux-batch",
                    data=json.dumps(bad_payload).encode("utf-8"),
                    method="POST",
                    headers={"Content-Type": "application/json"},
                )
                with self.assertRaises(HTTPError) as bad_err:
                    urlopen(req, timeout=5)
                self.assertEqual(HTTPStatus.BAD_REQUEST, bad_err.exception.status)
                bad_err.exception.close()

            # Hold worker on first job so second batch request observes already_queued_ids
            gate_started = threading.Event()
            release_gate = threading.Event()
            orig_remux = server_module.ASSET_STORE.remux_asset_to_mp4

            def gated_remux(aid: str, **kwargs):
                if aid == id_ts1 and not gate_started.is_set():
                    gate_started.set()
                    release_gate.wait(timeout=5.0)
                return orig_remux(aid, **kwargs)

            with patch.object(server_module.ASSET_STORE, "remux_asset_to_mp4", side_effect=gated_remux):
                res1 = _post_json(
                    f"{proxy_base}/api/recorder/assets/remux-batch",
                    {
                        "ids": [
                            id_ts1,
                            id_ts1,
                            id_ts2,
                            id_mov1,
                            id_corrupted,
                            id_mp4,
                            id_mp3,
                            id_missing,
                            "does-not-exist",
                        ],
                        "reencode_h264": False,
                        "delete_raw": True,
                    },
                )
                self.assertTrue(res1["ok"])
                self.assertEqual([id_ts1, id_ts2, id_mov1, id_corrupted], res1["queued_ids"])
                self.assertEqual([], res1["already_queued_ids"])
                skip_map = {item["id"]: item["reason"] for item in res1["skipped"]}
                self.assertEqual(
                    {
                        id_mp4: "already_mp4",
                        id_mp3: "unsupported_container",
                        id_missing: "file_missing",
                        "does-not-exist": "not_found",
                    },
                    skip_map,
                )

                self.assertTrue(gate_started.wait(timeout=5.0))
                snap_while_queued = server_module.RECORDER.snapshot()
                self.assertEqual(
                    sorted([id_ts1, id_ts2, id_mov1, id_corrupted]),
                    snap_while_queued["queued_remux_ids"],
                )
                res2 = _post_json(
                    f"{proxy_base}/api/recorder/assets/remux-batch",
                    {"ids": [id_ts1, id_ts2, id_mp4]},
                )
                self.assertTrue(res2["ok"])
                self.assertEqual([], res2["queued_ids"])
                self.assertEqual([id_ts1, id_ts2], res2["already_queued_ids"])
                self.assertEqual([{"id": id_mp4, "reason": "already_mp4"}], res2["skipped"])
                release_gate.set()

                deadline = time.monotonic() + 20.0
                while time.monotonic() < deadline:
                    cur = [server_module.ASSET_STORE.get_asset(aid) for aid in (id_ts1, id_ts2, id_mov1, id_corrupted)]
                    if all(
                        a["status"] == "ready"
                        and a["container"] == "mp4"
                        and not a.get("pending_remux")
                        and not a.get("raw_path")
                        for a in cur
                    ):
                        break
                    time.sleep(0.15)

            for aid, orig_raw in ((id_ts1, ts1), (id_ts2, ts2), (id_mov1, mov1), (id_corrupted, corrupted_ts)):
                final = server_module.ASSET_STORE.get_asset(aid)
                self.assertEqual("ready", final["status"])
                self.assertEqual("mp4", final["container"])
                self.assertIsNone(final.get("pending_remux"))
                self.assertEqual("", final["raw_path"])
                self.assertFalse(orig_raw.exists())
                mp4_file = Path(final["file_path"])
                self.assertTrue(mp4_file.is_file())
                probed = server_module.ASSET_STORE.probe_media(mp4_file)
                self.assertGreater(probed["duration_sec"], 0.5)

            self.assertEqual([], server_module.RECORDER.snapshot()["queued_remux_ids"])
            self.assertTrue(mp4_existing.is_file())
            self.assertTrue(mp3_audio.is_file())

            # Shutdown rejects new batch remux requests with HTTP 409
            server_module.RECORDER.stop_all(wait=True, timeout=3.0, shutdown=True)
            req_shutdown = Request(
                f"{proxy_base}/api/recorder/assets/remux-batch",
                data=json.dumps({"ids": [id_mp4], "reencode_h264": True}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with self.assertRaises(HTTPError) as shut_err:
                urlopen(req_shutdown, timeout=5)
            self.assertEqual(HTTPStatus.CONFLICT, shut_err.exception.status)
            body = json.loads(shut_err.exception.read().decode("utf-8"))
            self.assertEqual("录制服务正在退出，无法新建转封装任务。", body["error"])
            shut_err.exception.close()

            with self.assertRaises(AssetBusyError):
                server_module.RECORDER.enqueue_remux_batch([id_mp4], reencode_h264=True)
        finally:
            server_module.RECORDER.stop_all(wait=True, timeout=3.0, shutdown=False)
            proxy_srv.shutdown()
            proxy_srv.server_close()

    def test_publish_journal_and_shutdown_preserve_pending_remux_while_toggle_off_clears(self) -> None:
        from local_proxy.recorder import _ActiveCapture

        # Part A: Crash mid-finish_writing_asset (publish_journal exists with pending_remux) -> restart auto-remuxes
        publish_dir = self._data_dir / "recordings" / "JournalRoom"
        publish_dir.mkdir(parents=True, exist_ok=True)
        assets1 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        session_a = assets1.create_capture_session_dir(publish_dir, "jremux")
        staged_a = self._make_media(session_a / "journal_remux.ts", fmt="ts", duration=2.0)
        writing_a = assets1.begin_writing_asset(
            room_id="r_journal",
            platform="自定义直播源",
            anchor_name="JournalAnchor",
            title="journal_live",
            file_path=staged_a,
            container="ts",
            pending_remux={"reencode_h264": False, "delete_raw": True},
        )
        orig_save = assets1._save_locked
        with patch.object(assets1, "_save_locked", side_effect=OSError("simulated crash on index save")):
            with self.assertRaises(OSError):
                assets1.finish_writing_asset(
                    writing_a.id,
                    [staged_a],
                    publish_dir=publish_dir,
                    session_dir=session_a,
                )
        assets1._save_locked = orig_save  # type: ignore[method-assign]
        self.assertEqual(1, len(assets1._publish_journal))

        assets2 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies2 = PlatformCookieStore(self._data_dir / "config")
        manager2 = RecorderManager(
            self._data_dir,
            assets2,
            cookies2,
            lambda _u, _q, _c, _p: server_module.ResolveResult(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager2.reconcile_on_startup()
            deadline = time.monotonic() + 20.0
            while time.monotonic() < deadline:
                cur_a = assets2.get_asset(writing_a.id)
                if cur_a["container"] == "mp4" and cur_a["status"] == "ready" and not cur_a.get("pending_remux"):
                    break
                time.sleep(0.15)
            cur_a = assets2.get_asset(writing_a.id)
            self.assertEqual("mp4", cur_a["container"])
            self.assertEqual("ready", cur_a["status"])
            self.assertIsNone(cur_a.get("pending_remux"))
            self.assertEqual("", cur_a["raw_path"])
            self.assertTrue(Path(cur_a["file_path"]).is_file())
            self.assertEqual(0, len(assets2._publish_journal))

            # Part B: Disabling auto_remux_mp4 mid-recording clears pending_remux on finish
            manager2.update_settings({"auto_remux_mp4": False, "delete_raw_after_remux": True})
            rid = manager2.add_tasks([{"room_url": "https://live.example.com/toggle-off", "monitor_enabled": False}])["snapshot"]["tasks"][0]["id"]
            session_b = assets2.create_capture_session_dir(publish_dir, "toggleoff")
            staged_b = self._make_media(session_b / "toggle_off.ts", fmt="ts", duration=1.5)
            writing_b = assets2.begin_writing_asset(
                room_id=rid,
                platform="自定义直播源",
                anchor_name="ToggleAnchor",
                title="toggle",
                file_path=staged_b,
                container="ts",
                pending_remux={"reencode_h264": False, "delete_raw": True},
            )
            fake_proc_b = SimpleNamespace(poll=lambda: 0, returncode=0, stdin=None, stderr=None)
            ctx_b = _ActiveCapture(
                room_id=rid,
                generation=0,
                asset_id=writing_b.id,
                process=fake_proc_b,  # type: ignore[arg-type]
                output_dir=session_b,
                publish_dir=publish_dir,
                session_dir=session_b,
                single_file=staged_b,
                started_mono=time.monotonic(),
                stop_requested=True,
            )
            with manager2._lock:
                manager2._active_captures[rid] = ctx_b
            manager2._watch_capture_worker(rid, ctx_b)
            got_b = assets2.get_asset(writing_b.id)
            self.assertEqual("ts", got_b["container"])
            self.assertEqual("ready", got_b["status"])
            self.assertIsNone(got_b.get("pending_remux"))

            # Part C: Graceful shutdown during capture preserves pending_remux without starting remux now
            manager2.update_settings({"auto_remux_mp4": True, "delete_raw_after_remux": True})
            session_c = assets2.create_capture_session_dir(publish_dir, "shutkeep")
            staged_c = self._make_media(session_c / "shut_keep.ts", fmt="ts", duration=1.5)
            writing_c = assets2.begin_writing_asset(
                room_id=rid,
                platform="自定义直播源",
                anchor_name="ShutAnchor",
                title="shut",
                file_path=staged_c,
                container="ts",
                pending_remux={"reencode_h264": False, "delete_raw": True},
            )
            fake_proc_c = SimpleNamespace(poll=lambda: 0, returncode=0, stdin=None, stderr=None)
            ctx_c = _ActiveCapture(
                room_id=rid,
                generation=0,
                asset_id=writing_c.id,
                process=fake_proc_c,  # type: ignore[arg-type]
                output_dir=session_c,
                publish_dir=publish_dir,
                session_dir=session_c,
                single_file=staged_c,
                started_mono=time.monotonic(),
                stop_requested=True,
            )
            with manager2._lock:
                manager2._shutting_down = True
                manager2._active_captures[rid] = ctx_c
            manager2._watch_capture_worker(rid, ctx_c)
            got_c = assets2.get_asset(writing_c.id)
            self.assertEqual("ts", got_c["container"])
            self.assertEqual("ready", got_c["status"])
            self.assertEqual({"reencode_h264": False, "delete_raw": True}, got_c.get("pending_remux"))
        finally:
            manager2.stop_all(wait=True, timeout=4.0, shutdown=True)

        # Fresh restart converts Part C's TS to MP4 while leaving Part B's TS untouched
        assets3 = AssetStore(self._data_dir, lambda: self.ffmpeg, lambda: self.ffprobe)
        cookies3 = PlatformCookieStore(self._data_dir / "config")
        manager3 = RecorderManager(
            self._data_dir,
            assets3,
            cookies3,
            lambda _u, _q, _c, _p: server_module.ResolveResult(ok=False, is_live=False, error="offline", error_code="offline"),
            lambda: self.ffmpeg,
            lambda _u: "自定义直播源",
        )
        try:
            manager3.reconcile_on_startup()
            deadline = time.monotonic() + 20.0
            while time.monotonic() < deadline:
                cur_c = assets3.get_asset(writing_c.id)
                if cur_c["container"] == "mp4" and cur_c["status"] == "ready" and not cur_c.get("pending_remux"):
                    break
                time.sleep(0.15)
            cur_c = assets3.get_asset(writing_c.id)
            self.assertEqual("mp4", cur_c["container"])
            self.assertIsNone(cur_c.get("pending_remux"))
            self.assertTrue(Path(cur_c["file_path"]).is_file())
            cur_b = assets3.get_asset(writing_b.id)
            self.assertEqual("ts", cur_b["container"])
            self.assertIsNone(cur_b.get("pending_remux"))
        finally:
            manager3.stop_all(wait=True, timeout=4.0, shutdown=True)


if __name__ == "__main__":
    unittest.main()
