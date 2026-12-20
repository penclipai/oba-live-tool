from __future__ import annotations

import json
import subprocess
import tempfile
import threading
import time
import unittest
from http import HTTPStatus
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import MethodType
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import local_proxy.server as server_module
from local_proxy.assets import MediaAsset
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


if __name__ == "__main__":
    unittest.main()
