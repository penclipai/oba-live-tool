from __future__ import annotations

import io
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from http import HTTPStatus
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import MethodType
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import local_proxy.server as server_module
from local_proxy.assets import MediaAsset
from local_proxy.lan_push import MAX_PUSH_CHUNK_BYTES, PUSH_CHUNK_SIZE, LanPushStore
from local_proxy.lan_sharing import hash_token
from local_proxy.server import LocalProxyHandler


def _start_server() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), LocalProxyHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    return server, f"http://127.0.0.1:{port}"


def _request(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, object] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 10,
):
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req_headers = dict(headers or {})
    if payload is not None:
        req_headers.setdefault("Content-Type", "application/json")
    req = Request(url, data=data, method=method, headers=req_headers)
    return urlopen(req, timeout=timeout)


def _json(url: str, **kwargs) -> tuple[int, dict[str, object]]:
    try:
        with _request(url, **kwargs) as resp:
            body = json.loads(resp.read().decode("utf-8") or "{}")
            return resp.status, body
    except HTTPError as exc:
        body = json.loads(exc.read().decode("utf-8") or "{}")
        return exc.code, body


def _write_mp4(target: Path) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=160x90:rate=10:duration=1",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            str(target),
        ],
        check=True,
        capture_output=True,
        timeout=20,
    )
    return target


class LanSharingApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        server_module.configure_data_dir(str(self.root))
        self.server, self.base = _start_server()
        self.recordings = self.root / "recordings"
        self.recordings.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        server_module.LAN_PREVIEW.stop_all()
        server_module.PREVIEW.stop_all()
        server_module.LAN_PUSH.cleanup_all()
        self._tmp.cleanup()

    def _enable_sharing(self) -> dict[str, object]:
        status, body = _json(
            f"{self.base}/api/recorder/lan/config",
            method="POST",
            payload={"enabled": True, "device_name": "客厅主机"},
        )
        self.assertEqual(HTTPStatus.OK, status)
        return body

    def _pair(self) -> str:
        cfg = _json(f"{self.base}/api/recorder/lan/config")[1]
        status, body = _json(
            f"{self.base}/api/lan/pair",
            method="POST",
            payload={
                "pairing_code": cfg["pairing_code"],
                "client_id": "client-a",
                "client_name": "书房电脑",
            },
        )
        self.assertEqual(HTTPStatus.OK, status)
        token = str(body["token"])
        self.assertEqual(64, len(token))
        return token

    def test_lan_endpoints_are_forbidden_when_disabled(self) -> None:
        status, body = _json(f"{self.base}/api/lan/ping")
        self.assertEqual(HTTPStatus.FORBIDDEN, status)
        self.assertIn("未开启", str(body.get("error")))

        status, _ = _json(
            f"{self.base}/api/lan/pair",
            method="POST",
            payload={"pairing_code": "000000", "client_id": "x", "client_name": "x"},
        )
        self.assertEqual(HTTPStatus.FORBIDDEN, status)

    def test_local_config_never_returns_token_hashes(self) -> None:
        self._enable_sharing()
        token = self._pair()
        status, body = _json(f"{self.base}/api/recorder/lan/config")
        self.assertEqual(HTTPStatus.OK, status)
        dumped = json.dumps(body)
        self.assertNotIn("token_hash", dumped)
        self.assertNotIn(token, dumped)
        self.assertNotIn(hash_token(token), dumped)
        self.assertEqual("客厅主机", body["device_name"])
        self.assertTrue(body["paired_clients"])

    def test_ping_pair_and_token_auth(self) -> None:
        self._enable_sharing()
        status, ping = _json(f"{self.base}/api/lan/ping")
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(ping["ok"])
        self.assertEqual(1, ping["protocol_version"])
        self.assertTrue(ping["device_id"])

        token = self._pair()
        status, _ = _json(f"{self.base}/api/lan/assets")
        self.assertEqual(HTTPStatus.UNAUTHORIZED, status)

        status, assets = _json(
            f"{self.base}/api/lan/assets",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(assets["ok"])

        status, assets_q = _json(f"{self.base}/api/lan/assets?token={token}")
        self.assertEqual(HTTPStatus.OK, status)
        self.assertEqual(assets["assets_revision"], assets_q["assets_revision"])

    def test_pair_rate_limit(self) -> None:
        self._enable_sharing()
        last_status = 0
        for _ in range(5):
            last_status, _ = _json(
                f"{self.base}/api/lan/pair",
                method="POST",
                payload={
                    "pairing_code": "000000",
                    "client_id": "brute",
                    "client_name": "brute",
                },
            )
        self.assertIn(last_status, {HTTPStatus.FORBIDDEN, HTTPStatus.TOO_MANY_REQUESTS})
        status, body = _json(
            f"{self.base}/api/lan/pair",
            method="POST",
            payload={
                "pairing_code": "000000",
                "client_id": "brute",
                "client_name": "brute",
            },
        )
        self.assertEqual(HTTPStatus.TOO_MANY_REQUESTS, status)
        self.assertIn("频繁", str(body.get("error")))

    def test_assets_strip_local_paths_and_range_media(self) -> None:
        media = _write_mp4(self.recordings / "clip.mp4")
        imported = server_module.ASSET_STORE.import_files([str(media)])
        asset = imported["imported"][0]
        thumb = self.root / "recorder" / "thumbs" / f"{asset['id']}.jpg"
        thumb.parent.mkdir(parents=True, exist_ok=True)
        if not thumb.is_file():
            thumb.write_bytes(
                b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
            )
            server_module.ASSET_STORE._assets[asset["id"]].has_thumb = True
            server_module.ASSET_STORE._assets[asset["id"]].thumb_path = str(thumb)

        self._enable_sharing()
        token = self._pair()
        status, body = _json(
            f"{self.base}/api/lan/assets",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(HTTPStatus.OK, status)
        dumped = json.dumps(body)
        for leak in (
            str(self.root),
            "file_path",
            "raw_path",
            "thumb_path",
            "subtitle_path",
            "folder_path",
        ):
            self.assertNotIn(leak, dumped)
        lan_asset = body["assets"][0]
        self.assertEqual(asset["id"], lan_asset["id"])
        self.assertTrue(str(lan_asset["lan_media_url"]).startswith("/api/lan/media/"))
        self.assertNotIn("path", body["directories"][0])

        req = Request(
            f"{self.base}{lan_asset['lan_media_url']}",
            headers={"Authorization": f"Bearer {token}", "Range": "bytes=0-15"},
        )
        with urlopen(req, timeout=10) as resp:
            self.assertEqual(HTTPStatus.PARTIAL_CONTENT, resp.status)
            self.assertEqual("bytes", resp.headers.get("Accept-Ranges"))
            self.assertTrue(str(resp.headers.get("Content-Range", "")).startswith("bytes 0-15/"))
            self.assertEqual("16", resp.headers.get("Content-Length"))
            self.assertIn("filename=", str(resp.headers.get("Content-Disposition", "")))
            self.assertEqual(16, len(resp.read()))

        head = Request(
            f"{self.base}{lan_asset['lan_media_url']}",
            method="HEAD",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urlopen(head, timeout=10) as resp:
            self.assertEqual(HTTPStatus.OK, resp.status)
            self.assertEqual("bytes", resp.headers.get("Accept-Ranges"))

        if lan_asset.get("lan_thumb_url"):
            thumb_req = Request(
                f"{self.base}{lan_asset['lan_thumb_url']}?token={token}",
            )
            with urlopen(thumb_req, timeout=10) as resp:
                self.assertEqual(HTTPStatus.OK, resp.status)
                self.assertEqual("image/jpeg", resp.headers.get("Content-Type"))

    def test_lan_media_encodes_non_ascii_filename(self) -> None:
        media = _write_mp4(self.recordings / "主播_夜场标题.mp4")
        imported = server_module.ASSET_STORE.import_files([str(media)])
        asset = imported["imported"][0]
        self._enable_sharing()
        token = self._pair()
        req = Request(
            f"{self.base}/api/lan/media/{asset['id']}",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urlopen(req, timeout=10) as resp:
            self.assertEqual(HTTPStatus.OK, resp.status)
            disposition = str(resp.headers.get("Content-Disposition", ""))
            disposition.encode("latin-1")
            self.assertIn("filename=", disposition)
            self.assertIn("filename*=UTF-8''", disposition)
            self.assertIn("%E4%B8%BB%E6%92%AD", disposition)
            self.assertGreater(len(resp.read()), 0)

    def test_writing_asset_media_returns_conflict(self) -> None:
        writing_path = self.recordings / "live.ts"
        writing_path.write_bytes(b"\x00" * 2048)
        asset = MediaAsset(
            id="writing01",
            room_id="room",
            platform="抖音直播",
            anchor_name="主播",
            title="直播中",
            file_path=str(writing_path),
            status="writing",
            container="ts",
            created_at=time.time(),
            updated_at=time.time(),
        )
        server_module.ASSET_STORE._assets[asset.id] = asset
        self._enable_sharing()
        token = self._pair()
        status, body = _json(
            f"{self.base}/api/lan/media/{asset.id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(HTTPStatus.CONFLICT, status)
        self.assertIn("录制", str(body.get("error")))

    def test_isolated_lan_preview_quota(self) -> None:
        self.assertIsNot(server_module.PREVIEW, server_module.LAN_PREVIEW)
        self.assertEqual(2, server_module.LAN_PREVIEW._max_sessions)
        self.assertEqual(4, server_module.PREVIEW._max_sessions)
        self.assertEqual(0, server_module.PREVIEW.active_session_count())
        self.assertEqual(0, server_module.LAN_PREVIEW.active_session_count())

    def test_register_pulled_preserves_metadata_without_copy(self) -> None:
        media = _write_mp4(self.recordings / "pulled.mp4")
        before = media.read_bytes()
        status, body = _json(
            f"{self.base}/api/recorder/assets/register-pulled",
            method="POST",
            payload={
                "file_path": str(media),
                "directory_id": "default",
                "title": "远程标题",
                "anchor_name": "远程主播",
                "platform": "快手直播",
                "starred": True,
                "tags": ["精选", "LAN"],
                "note": "来自客厅主机",
            },
        )
        self.assertEqual(HTTPStatus.OK, status)
        asset = body["asset"]
        self.assertEqual("远程标题", asset["title"])
        self.assertEqual("远程主播", asset["anchor_name"])
        self.assertEqual("快手直播", asset["platform"])
        self.assertTrue(asset["starred"])
        self.assertEqual(["精选", "LAN"], asset["tags"])
        self.assertEqual("来自客厅主机", asset["note"])
        self.assertEqual(str(media), asset["file_path"])
        self.assertEqual(before, media.read_bytes())
        self.assertEqual("pulled", asset["source"])

    def test_recorder_routes_remain_localhost_only(self) -> None:
        request = LocalProxyHandler.__new__(LocalProxyHandler)
        request.client_address = ("192.168.1.20", 54321)
        request.headers = {"Host": "192.168.1.20:5000"}
        request.path = "/api/recorder/assets"
        request.server = type("S", (), {"server_address": ("0.0.0.0", 5000)})()
        captured: dict[str, object] = {}

        def send_json(data, status=HTTPStatus.OK):
            captured["status"] = status
            captured["data"] = data

        request.send_json = send_json  # type: ignore[method-assign]
        request.require_local_control = MethodType(LocalProxyHandler.require_local_control, request)
        request.is_local_control_origin = LocalProxyHandler.is_local_control_origin
        request.handle_recorder_assets_list = MethodType(
            LocalProxyHandler.handle_recorder_assets_list, request
        )
        LocalProxyHandler.do_GET(request)
        self.assertEqual(HTTPStatus.FORBIDDEN, captured.get("status"))

        lan_request = LocalProxyHandler.__new__(LocalProxyHandler)
        lan_request.client_address = ("192.168.1.20", 54321)
        lan_request.headers = {"Host": "192.168.1.20:5000"}
        lan_request.path = "/api/lan/ping"
        lan_request.server = type("S", (), {"server_address": ("0.0.0.0", 5000)})()
        lan_captured: dict[str, object] = {}

        def lan_send_json(data, status=HTTPStatus.OK):
            lan_captured["status"] = status
            lan_captured["data"] = data

        lan_request.send_json = lan_send_json  # type: ignore[method-assign]
        lan_request.require_lan_enabled = MethodType(LocalProxyHandler.require_lan_enabled, lan_request)
        lan_request.handle_lan_ping = MethodType(LocalProxyHandler.handle_lan_ping, lan_request)
        server_module.LAN_SHARING.update_config(enabled=True)
        LocalProxyHandler.do_GET(lan_request)
        self.assertEqual(HTTPStatus.OK, lan_captured.get("status"))
        self.assertTrue(lan_captured.get("data", {}).get("ok"))  # type: ignore[union-attr]

    def _grant_manage(self, token: str) -> None:
        status, body = _json(
            f"{self.base}/api/recorder/lan/config",
            method="POST",
            payload={"allow_remote_manage": True},
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(body["allow_remote_manage"])
        status, body = _json(
            f"{self.base}/api/recorder/lan/clients/permission",
            method="POST",
            payload={"client_id": "client-a", "permission": "manage"},
        )
        self.assertEqual(HTTPStatus.OK, status)
        client = body["paired_clients"][0]
        self.assertEqual("manage", client["permission"])
        self.assertTrue(token)

    def _assert_no_local_paths(self, payload: object) -> None:
        dumped = json.dumps(payload)
        for leak in (
            str(self.root),
            "file_path",
            "raw_path",
            "thumb_path",
            "subtitle_path",
            "folder_path",
        ):
            self.assertNotIn(leak, dumped)

    def test_remote_manage_defaults_and_permission_gate(self) -> None:
        media = _write_mp4(self.recordings / "clip.mp4")
        imported = server_module.ASSET_STORE.import_files([str(media)])
        asset_id = imported["imported"][0]["id"]
        self._enable_sharing()
        token = self._pair()
        status, cfg = _json(f"{self.base}/api/recorder/lan/config")
        self.assertEqual(HTTPStatus.OK, status)
        self.assertFalse(cfg["allow_remote_manage"])
        self.assertEqual("read", cfg["paired_clients"][0]["permission"])

        status, assets = _json(
            f"{self.base}/api/lan/assets",
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertFalse(assets["can_manage"])

        headers = {"Authorization": f"Bearer {token}"}
        status, body = _json(
            f"{self.base}/api/lan/assets/{asset_id}/metadata",
            method="POST",
            payload={"starred": True},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.FORBIDDEN, status)
        self.assertIn("未授权", str(body.get("error")))

        status, _ = _json(
            f"{self.base}/api/lan/assets/{asset_id}/delete",
            method="POST",
            payload={},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.FORBIDDEN, status)

        status, _ = _json(
            f"{self.base}/api/lan/push/init",
            method="POST",
            payload={"filename": "clip.mp4", "total_bytes": 12},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.FORBIDDEN, status)

        self._grant_manage(token)
        status, assets = _json(
            f"{self.base}/api/lan/assets",
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(assets["can_manage"])

        status, _ = _json(
            f"{self.base}/api/recorder/lan/config",
            method="POST",
            payload={"allow_remote_manage": False},
        )
        self.assertEqual(HTTPStatus.OK, status)
        status, body = _json(
            f"{self.base}/api/lan/assets/{asset_id}/metadata",
            method="POST",
            payload={"starred": True},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.FORBIDDEN, status)
        self.assertIn("未授权", str(body.get("error")))

    def test_remote_metadata_and_delete_without_path_leak(self) -> None:
        media = _write_mp4(self.recordings / "edit-me.mp4")
        imported = server_module.ASSET_STORE.import_files([str(media)])
        asset_id = imported["imported"][0]["id"]
        self._enable_sharing()
        token = self._pair()
        self._grant_manage(token)
        headers = {"Authorization": f"Bearer {token}"}

        status, body = _json(
            f"{self.base}/api/lan/assets/{asset_id}/metadata",
            method="POST",
            payload={
                "title": "远程改标题",
                "starred": True,
                "tags": ["精选", "LAN"],
                "note": "来自书房",
            },
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self._assert_no_local_paths(body)
        asset = body["asset"]
        self.assertEqual("远程改标题", asset["title"])
        self.assertTrue(asset["starred"])
        self.assertEqual(["精选", "LAN"], asset["tags"])
        self.assertEqual("来自书房", asset["note"])

        status, missing = _json(
            f"{self.base}/api/lan/assets/missing-id/delete",
            method="POST",
            payload={},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.NOT_FOUND, status)
        self.assertIn("找不到", str(missing.get("error")))

        writing_path = self.recordings / "live.ts"
        writing_path.write_bytes(b"\x00" * 2048)
        writing = MediaAsset(
            id="writing02",
            room_id="room",
            platform="抖音直播",
            anchor_name="主播",
            title="直播中",
            file_path=str(writing_path),
            status="writing",
            container="ts",
            created_at=time.time(),
            updated_at=time.time(),
        )
        server_module.ASSET_STORE._assets[writing.id] = writing
        status, busy = _json(
            f"{self.base}/api/lan/assets/{writing.id}/delete",
            method="POST",
            payload={},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.CONFLICT, status)
        self.assertIn("录制", str(busy.get("error")))

        status, deleted = _json(
            f"{self.base}/api/lan/assets/{asset_id}/delete",
            method="POST",
            payload={},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(deleted["ok"])
        self._assert_no_local_paths(deleted)
        status, listed = _json(f"{self.base}/api/lan/assets", headers=headers)
        self.assertEqual(HTTPStatus.OK, status)
        self.assertFalse(any(item["id"] == asset_id for item in listed["assets"]))

    def test_chunked_push_resume_commit_and_cancel(self) -> None:
        source = _write_mp4(self.recordings / "source.mp4")
        payload = source.read_bytes()
        self.assertGreater(len(payload), 32)
        self._enable_sharing()
        token = self._pair()
        self._grant_manage(token)
        headers = {"Authorization": f"Bearer {token}"}

        status, denied = _json(
            f"{self.base}/api/lan/push/init",
            method="POST",
            payload={"filename": "../escape.mp4", "total_bytes": len(payload)},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        traversal_session = str(denied["session_id"])
        part = self.recordings / f".oba-push-{traversal_session}.oba.part"
        self.assertTrue(part.is_file())
        self.assertFalse((self.root / "escape.mp4").exists())
        status, _ = _json(
            f"{self.base}/api/lan/push/{traversal_session}",
            method="DELETE",
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertFalse(part.exists())

        status, init = _json(
            f"{self.base}/api/lan/push/init",
            method="POST",
            payload={
                "filename": "夜场_推送成片.mp4",
                "total_bytes": len(payload),
                "metadata": {
                    "title": "推送标题",
                    "anchor_name": "远程主播",
                    "platform": "快手直播",
                    "starred": True,
                    "tags": ["推送", "LAN"],
                    "note": "来自书房电脑",
                },
            },
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(init["ok"])
        session_id = str(init["session_id"])
        self.assertEqual(0, init["uploaded_bytes"])
        self.assertEqual(PUSH_CHUNK_SIZE, int(init["chunk_size"]))
        self.assertEqual(16 * 1024 * 1024, PUSH_CHUNK_SIZE)
        self.assertEqual(PUSH_CHUNK_SIZE, MAX_PUSH_CHUNK_BYTES)

        first = payload[:16]
        rest = payload[16:]
        put_headers = {
            **headers,
            "Content-Type": "application/octet-stream",
            "X-Upload-Offset": "0",
        }
        req = Request(
            f"{self.base}/api/lan/push/{session_id}/chunk",
            data=first,
            method="PUT",
            headers=put_headers,
        )
        with urlopen(req, timeout=10) as resp:
            chunk_body = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(HTTPStatus.OK, resp.status)
            self.assertEqual(16, chunk_body["uploaded_bytes"])

        mismatch = Request(
            f"{self.base}/api/lan/push/{session_id}/chunk",
            data=rest[:8],
            method="PUT",
            headers={**headers, "Content-Type": "application/octet-stream", "X-Upload-Offset": "0"},
        )
        try:
            urlopen(mismatch, timeout=10)
            self.fail("expected offset mismatch")
        except HTTPError as exc:
            self.assertEqual(HTTPStatus.CONFLICT, exc.code)
            body = json.loads(exc.read().decode("utf-8"))
            self.assertEqual(16, body["uploaded_bytes"])

        resume = Request(
            f"{self.base}/api/lan/push/{session_id}/chunk",
            data=rest,
            method="PUT",
            headers={
                **headers,
                "Content-Type": "application/octet-stream",
                "X-Upload-Offset": "16",
            },
        )
        with urlopen(resume, timeout=10) as resp:
            chunk_body = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(len(payload), chunk_body["uploaded_bytes"])

        status, committed = _json(
            f"{self.base}/api/lan/push/{session_id}/commit",
            method="POST",
            payload={},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self._assert_no_local_paths(committed)
        asset = committed["asset"]
        self.assertEqual("推送标题", asset["title"])
        self.assertEqual("远程主播", asset["anchor_name"])
        self.assertEqual("快手直播", asset["platform"])
        self.assertTrue(asset["starred"])
        self.assertEqual(["推送", "LAN"], asset["tags"])
        self.assertEqual("来自书房电脑", asset["note"])
        stored = server_module.ASSET_STORE.get_asset(asset["id"])
        self.assertTrue(str(stored["file_path"]).endswith("夜场_推送成片.mp4"))
        self.assertEqual(payload, Path(stored["file_path"]).read_bytes())
        self.assertEqual("pushed", stored["source"])

        status, cancel_init = _json(
            f"{self.base}/api/lan/push/init",
            method="POST",
            payload={"filename": "cancel-me.mp4", "total_bytes": 8},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        cancel_id = str(cancel_init["session_id"])
        cancel_part = self.recordings / f".oba-push-{cancel_id}.oba.part"
        self.assertTrue(cancel_part.is_file())
        status, cancelled = _json(
            f"{self.base}/api/lan/push/{cancel_id}",
            method="DELETE",
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(cancelled["ok"])
        self.assertFalse(cancel_part.exists())

    def test_trash_asset_reconciles_partial_companion_failure(self) -> None:
        media = _write_mp4(self.recordings / "with-raw.mp4")
        imported = server_module.ASSET_STORE.import_files([str(media)])
        asset = imported["imported"][0]
        raw_path = self.recordings / "with-raw.ts"
        raw_path.write_bytes(b"raw-companion")
        stored = server_module.ASSET_STORE._assets[asset["id"]]
        stored.raw_path = str(raw_path)

        original_move = server_module.ASSET_STORE._move_path_to_trash

        def flaky_move(file_path: str) -> None:
            if Path(file_path) == media:
                raise OSError("locked")
            original_move(file_path)

        server_module.ASSET_STORE._move_path_to_trash = flaky_move  # type: ignore[method-assign]
        try:
            with self.assertRaises(RuntimeError) as raised:
                server_module.ASSET_STORE.trash_asset(asset["id"])
            self.assertIn("回收站", str(raised.exception))
        finally:
            server_module.ASSET_STORE._move_path_to_trash = original_move  # type: ignore[method-assign]

        remaining = server_module.ASSET_STORE.get_asset(asset["id"])
        self.assertEqual(asset["id"], remaining["id"])
        self.assertTrue(media.is_file())
        self.assertFalse(raw_path.is_file())
        self.assertNotEqual(str(raw_path), str(remaining.get("raw_path") or ""))
        self.assertIn("部分删除", str(remaining.get("post_error") or ""))

    def test_push_init_creates_missing_default_recordings_dir(self) -> None:
        if self.recordings.exists():
            for child in self.recordings.iterdir():
                if child.is_file():
                    child.unlink()
            self.recordings.rmdir()
        self.assertFalse(self.recordings.exists())
        self._enable_sharing()
        token = self._pair()
        self._grant_manage(token)
        headers = {"Authorization": f"Bearer {token}"}
        status, listed = _json(f"{self.base}/api/lan/assets", headers=headers)
        self.assertEqual(HTTPStatus.OK, status)
        default_dir = next(item for item in listed["directories"] if item["id"] == "default")
        self.assertTrue(default_dir["accessible"])
        self.assertNotIn("path", default_dir)
        status, init = _json(
            f"{self.base}/api/lan/push/init",
            method="POST",
            payload={"filename": "fresh-machine.mp4", "total_bytes": 16},
            headers=headers,
        )
        self.assertEqual(HTTPStatus.OK, status)
        self.assertTrue(init["ok"])
        self.assertTrue(self.recordings.is_dir())
        part = self.recordings / f".oba-push-{init['session_id']}.oba.part"
        self.assertTrue(part.is_file())

    def test_rebind_sweeps_orphaned_push_part_files(self) -> None:
        orphan = self.recordings / ".oba-push-deadbeef.oba.part"
        orphan.write_bytes(b"partial-upload")
        manifest = self.root / "recorder" / "lan_push_sessions.json"
        manifest.parent.mkdir(parents=True, exist_ok=True)
        manifest.write_text(
            json.dumps(
                [
                    {
                        "session_id": "deadbeef",
                        "part_path": str(orphan),
                        "target_dir": str(self.recordings),
                        "updated_at": time.time(),
                    }
                ]
            ),
            encoding="utf-8",
        )
        restarted = LanPushStore(self.root)
        restarted.rebind(
            self.root,
            library_dirs=[self.recordings],
        )
        self.assertFalse(orphan.exists())
        leftover = json.loads(manifest.read_text(encoding="utf-8") or "[]")
        self.assertEqual([], leftover)

    def test_http11_keep_alive_reuses_connection_for_lan_json(self) -> None:
        self._enable_sharing()
        token = self._pair()
        parsed = self.base.replace("http://", "").split(":")
        conn = HTTPConnection(parsed[0], int(parsed[1]), timeout=10)
        try:
            conn.request("GET", "/api/lan/ping")
            first = conn.getresponse()
            self.assertEqual(HTTPStatus.OK, first.status)
            self.assertEqual(11, first.version)
            self.assertTrue(first.getheader("Content-Length"))
            first.read()
            conn.request(
                "GET",
                "/api/lan/assets",
                headers={"Authorization": f"Bearer {token}"},
            )
            second = conn.getresponse()
            self.assertEqual(HTTPStatus.OK, second.status)
            body = json.loads(second.read().decode("utf-8"))
            self.assertTrue(body["ok"])
        finally:
            conn.close()

    def test_lan_media_range_and_full_body_match_file_bytes(self) -> None:
        media = _write_mp4(self.recordings / "range-full.mp4")
        imported = server_module.ASSET_STORE.import_files([str(media)])
        asset = imported["imported"][0]
        payload = media.read_bytes()
        self._enable_sharing()
        token = self._pair()
        req = Request(
            f"{self.base}/api/lan/media/{asset['id']}",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urlopen(req, timeout=10) as resp:
            self.assertEqual(HTTPStatus.OK, resp.status)
            self.assertEqual(str(len(payload)), resp.headers.get("Content-Length"))
            self.assertEqual(payload, resp.read())
        ranged = Request(
            f"{self.base}/api/lan/media/{asset['id']}",
            headers={"Authorization": f"Bearer {token}", "Range": "bytes=10-25"},
        )
        with urlopen(ranged, timeout=10) as resp:
            self.assertEqual(HTTPStatus.PARTIAL_CONTENT, resp.status)
            self.assertEqual(payload[10:26], resp.read())

    def test_push_chunk_streams_without_requiring_small_reads(self) -> None:
        self._enable_sharing()
        token = self._pair()
        self._grant_manage(token)
        payload = b"abcdefghij" * 8000
        status, init = _json(
            f"{self.base}/api/lan/push/init",
            method="POST",
            payload={"filename": "stream-chunk.mp4", "total_bytes": len(payload)},
            headers={"Authorization": f"Bearer {token}"},
        )
        self.assertEqual(HTTPStatus.OK, status)
        session_id = str(init["session_id"])
        req = Request(
            f"{self.base}/api/lan/push/{session_id}/chunk",
            data=payload,
            method="PUT",
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/octet-stream",
                "X-Upload-Offset": "0",
            },
        )
        with urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(len(payload), body["uploaded_bytes"])
        part = self.recordings / f".oba-push-{session_id}.oba.part"
        self.assertEqual(payload, part.read_bytes())

    def test_keep_alive_delete_with_json_body_does_not_poison_next_request(self) -> None:
        media = _write_mp4(self.recordings / "delete-keepalive.mp4")
        imported = server_module.ASSET_STORE.import_files([str(media)])
        asset_id = imported["imported"][0]["id"]
        self._enable_sharing()
        token = self._pair()
        self._grant_manage(token)
        parsed = self.base.replace("http://", "").split(":")
        conn = HTTPConnection(parsed[0], int(parsed[1]), timeout=10)
        try:
            conn.request(
                "POST",
                f"/api/lan/assets/{asset_id}/delete",
                body=b"{}",
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                    "Content-Length": "2",
                },
            )
            deleted = conn.getresponse()
            self.assertEqual(HTTPStatus.OK, deleted.status)
            self.assertEqual(11, deleted.version)
            self.assertNotEqual("close", str(deleted.getheader("Connection") or "").lower())
            payload = json.loads(deleted.read().decode("utf-8"))
            self.assertTrue(payload["ok"])
            conn.request(
                "GET",
                "/api/lan/assets",
                headers={"Authorization": f"Bearer {token}"},
            )
            listed = conn.getresponse()
            self.assertEqual(HTTPStatus.OK, listed.status)
            body = json.loads(listed.read().decode("utf-8"))
            self.assertTrue(body["ok"])
            self.assertFalse(any(item.get("id") == asset_id for item in body.get("assets") or []))
        finally:
            conn.close()

    def test_blocked_chunk_read_does_not_stall_another_push_session(self) -> None:
        store = LanPushStore(self.root)
        store.rebind(self.root, library_dirs=[self.recordings])
        first = store.init_session(
            client_id="client-a",
            filename="slow.mp4",
            total_bytes=8,
            target_dir=self.recordings,
            directory_id="default",
        )
        second = store.init_session(
            client_id="client-b",
            filename="fast.mp4",
            total_bytes=8,
            target_dir=self.recordings,
            directory_id="default",
        )
        started = threading.Event()
        release = threading.Event()
        errors: list[BaseException] = []

        class BlockingReader:
            def __init__(self) -> None:
                self._payload = b"abcdefgh"
                self._offset = 0
                self._blocked = False

            def read(self, size: int) -> bytes:
                if not self._blocked:
                    self._blocked = True
                    started.set()
                    if not release.wait(5):
                        raise TimeoutError("slow reader was not released")
                if self._offset >= len(self._payload):
                    return b""
                end = min(len(self._payload), self._offset + max(1, size))
                chunk = self._payload[self._offset : end]
                self._offset = end
                return chunk

        def slow_upload() -> None:
            try:
                store.append_chunk_from_reader(
                    str(first["session_id"]),
                    client_id="client-a",
                    offset=0,
                    content_length=8,
                    reader=BlockingReader(),
                )
            except Exception as exc:
                errors.append(exc)

        worker = threading.Thread(target=slow_upload)
        worker.start()
        self.assertTrue(started.wait(2), "slow reader did not start")
        began = time.monotonic()
        third = store.init_session(
            client_id="client-c",
            filename="other.mp4",
            total_bytes=4,
            target_dir=self.recordings,
            directory_id="default",
        )
        uploaded = store.append_chunk(
            str(second["session_id"]),
            client_id="client-b",
            offset=0,
            data=b"12345678",
        )
        elapsed = time.monotonic() - began
        self.assertLess(elapsed, 1.0)
        self.assertEqual(8, uploaded["uploaded_bytes"])
        self.assertTrue(third["session_id"])
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual([], errors)
        store.cleanup_all()


@contextmanager
def _os_sendfile_support(enabled: bool):
    had_sendfile = hasattr(os, "sendfile")
    original = getattr(os, "sendfile", None)
    if enabled and not had_sendfile:
        os.sendfile = lambda *args, **kwargs: 0  # type: ignore[attr-defined]
    elif not enabled and had_sendfile:
        delattr(os, "sendfile")
    try:
        yield
    finally:
        if had_sendfile:
            os.sendfile = original  # type: ignore[attr-defined]
        elif hasattr(os, "sendfile"):
            delattr(os, "sendfile")


class _RecordingLanConnection:
    def __init__(self, *, allow_sendfile: bool) -> None:
        self.allow_sendfile = allow_sendfile
        self.sendfile_calls: list[tuple[int | None, int | None]] = []
        self.sendall_sizes: list[int] = []
        self.payload = bytearray()

    def sendfile(self, fp, offset: int = 0, count: int | None = None) -> int:
        self.sendfile_calls.append((offset, count))
        if not self.allow_sendfile:
            raise AssertionError("connection.sendfile must not run without kernel os.sendfile")
        fp.seek(offset)
        data = fp.read() if count is None else fp.read(count)
        self.payload.extend(data)
        return len(data)

    def sendall(self, data) -> None:
        chunk = bytes(data)
        self.sendall_sizes.append(len(chunk))
        self.payload.extend(chunk)


def _send_file_range_handler(connection: _RecordingLanConnection) -> LocalProxyHandler:
    handler = LocalProxyHandler.__new__(LocalProxyHandler)
    handler.wfile = io.BytesIO()
    handler.connection = connection  # type: ignore[assignment]
    return handler


class LanSendFileRangeTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        size = server_module.LAN_FILE_SEND_BUFFER_BYTES + 8192
        self.payload = bytes((index * 17 + 3) % 256 for index in range(size))
        self.media = self.root / "lan-send.bin"
        self.media.write_bytes(self.payload)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_supports_kernel_sendfile_tracks_os_sendfile(self) -> None:
        with _os_sendfile_support(False):
            self.assertFalse(hasattr(os, "sendfile"))
            self.assertFalse(server_module.supports_kernel_sendfile())
        with _os_sendfile_support(True):
            self.assertTrue(hasattr(os, "sendfile"))
            self.assertTrue(server_module.supports_kernel_sendfile())

    def test_send_file_range_uses_large_buffer_without_kernel_sendfile(self) -> None:
        start = 128
        length = len(self.payload) - 256
        connection = _RecordingLanConnection(allow_sendfile=False)
        handler = _send_file_range_handler(connection)
        with _os_sendfile_support(False):
            handler.send_file_range(self.media, start, length)
        self.assertEqual([], connection.sendfile_calls)
        self.assertGreaterEqual(len(connection.sendall_sizes), 2)
        self.assertEqual(server_module.LAN_FILE_SEND_BUFFER_BYTES, connection.sendall_sizes[0])
        self.assertTrue(all(size <= server_module.LAN_FILE_SEND_BUFFER_BYTES for size in connection.sendall_sizes))
        self.assertEqual(self.payload[start : start + length], bytes(connection.payload))

    def test_send_file_range_prefers_kernel_sendfile_when_available(self) -> None:
        start = 64
        length = len(self.payload) - 128
        connection = _RecordingLanConnection(allow_sendfile=True)
        handler = _send_file_range_handler(connection)
        with _os_sendfile_support(True):
            handler.send_file_range(self.media, start, length)
        self.assertTrue(connection.sendfile_calls)
        self.assertEqual((start, length), connection.sendfile_calls[0])
        self.assertEqual([], connection.sendall_sizes)
        self.assertEqual(self.payload[start : start + length], bytes(connection.payload))

    def test_push_append_chunk_skips_orphan_directory_sweep_when_nothing_expired(self) -> None:
        list_calls = 0

        def counting_dirs() -> list[Path]:
            nonlocal list_calls
            list_calls += 1
            return [self.root]

        store = LanPushStore(self.root)
        store.rebind(self.root, list_library_dirs=counting_dirs)
        self.assertEqual(1, list_calls)

        session = store.init_session(
            client_id="client-fast",
            filename="fast.mp4",
            total_bytes=12,
            target_dir=self.root,
            directory_id="default",
        )
        after_init = list_calls
        store.append_chunk(
            str(session["session_id"]),
            client_id="client-fast",
            offset=0,
            data=b"abcdef",
        )
        store.append_chunk(
            str(session["session_id"]),
            client_id="client-fast",
            offset=6,
            data=b"ghijkl",
        )
        self.assertEqual(after_init, list_calls)

        committed = store.commit_session(str(session["session_id"]), client_id="client-fast")
        self.assertEqual(b"abcdefghijkl", Path(committed["file_path"]).read_bytes())
        self.assertGreater(list_calls, after_init)


if __name__ == "__main__":
    unittest.main()
