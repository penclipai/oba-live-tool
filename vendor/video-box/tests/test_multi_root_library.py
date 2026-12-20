from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path

from local_proxy.assets import AssetStore, MediaAsset, _is_within_dir, _norm_key
from local_proxy.cookies import PlatformCookieStore
from local_proxy.recorder import RecorderManager


def _write_dummy_media(path: Path, payload: bytes = b"oba-media") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
    return path


def _insert_ready_asset(store: AssetStore, file_path: Path, title: str = "clip") -> MediaAsset:
    asset = MediaAsset(
        id=f"asset-{file_path.stem}-{os.urandom(3).hex()}",
        room_id="room-1",
        platform="抖音直播",
        anchor_name="主播",
        title=title,
        file_path=str(file_path),
        raw_path=str(file_path),
        container=file_path.suffix.lstrip(".") or "mp4",
        size_bytes=file_path.stat().st_size if file_path.is_file() else 0,
        status="ready",
        created_at=time.time(),
        updated_at=time.time(),
    )
    with store._lock:
        store._assets[asset.id] = asset
        store._save_locked()
    return asset


class MultiRootLibraryTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._data_dir = Path(self._tmp.name)
        self.store = AssetStore(self._data_dir, lambda: "ffmpeg", lambda: "ffprobe")
        self.default_dir = Path(self.store._default_dir.path)
        self.default_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_switch_save_dir_preserves_old_root_and_reassociates_assets(self) -> None:
        old_clip = _write_dummy_media(self.default_dir / "old_clip.mp4")
        old_asset = _insert_ready_asset(self.store, old_clip, "old")
        new_dir = self._data_dir / "disk_e" / "recordings"
        new_dir.mkdir(parents=True)

        listed_before = self.store.list_assets()
        self.assertEqual("default", listed_before[0]["directory_id"])

        result = self.store.set_default_directory(new_dir)
        self.assertTrue(result["changed"])
        self.assertIsNotNone(result["preserved_directory"])
        preserved_path = Path(result["preserved_directory"]["path"])
        self.assertEqual(_norm_key(self.default_dir), _norm_key(preserved_path))

        dirs = self.store.list_directories()
        paths = {_norm_key(item["path"]) for item in dirs}
        self.assertIn(_norm_key(self.default_dir), paths)
        self.assertIn(_norm_key(new_dir), paths)
        default_entry = next(item for item in dirs if item["is_default"])
        self.assertEqual(_norm_key(new_dir), _norm_key(default_entry["path"]))

        listed_after = {item["id"]: item for item in self.store.list_assets()}
        self.assertNotEqual("external", listed_after[old_asset.id]["directory_id"])
        owner = next(item for item in dirs if item["id"] == listed_after[old_asset.id]["directory_id"])
        self.assertEqual(_norm_key(self.default_dir), _norm_key(owner["path"]))
        self.assertEqual(0, self.store.unmanaged_assets_summary()["count"])

    def test_set_recording_to_existing_root_swaps_without_duplicating(self) -> None:
        extra_dir = self._data_dir / "archive_disk"
        extra_dir.mkdir()
        extra_id = self.store.add_directory(str(extra_dir), name="归档盘", auto_scan=False)["directory"]["id"]
        old_default = Path(self.store._default_dir.path)

        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            self.store,
            cookies,
            lambda _u, _q, _c, _p: None,
            lambda: "ffmpeg",
            lambda _u: "抖音直播",
        )
        try:
            snapshot = manager.set_recording_directory(extra_id)
            self.assertEqual(_norm_key(extra_dir), _norm_key(snapshot["settings"]["save_dir"]))
            dirs = self.store.list_directories()
            self.assertEqual(2, len(dirs))
            self.assertEqual(1, sum(1 for item in dirs if item["is_default"]))
            default_entry = next(item for item in dirs if item["is_default"])
            self.assertEqual(_norm_key(extra_dir), _norm_key(default_entry["path"]))
            preserved = next(item for item in dirs if not item["is_default"])
            self.assertEqual(_norm_key(old_default), _norm_key(preserved["path"]))
            self.assertEqual("归档盘", default_entry["name"])
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_nested_path_cases_and_same_path_noop(self) -> None:
        old_default = Path(self.store._default_dir.path)
        nested = old_default / "nested_recordings"
        nested.mkdir()
        nested_clip = _write_dummy_media(nested / "nested.mp4")
        nested_asset = _insert_ready_asset(self.store, nested_clip, "nested")
        sibling_clip = _write_dummy_media(old_default / "sibling.mp4")
        sibling_asset = _insert_ready_asset(self.store, sibling_clip, "sibling")

        nested_result = self.store.set_default_directory(nested)
        self.assertTrue(nested_result["changed"])
        dirs_after_nested = self.store.list_directories()
        self.assertTrue(any(_norm_key(item["path"]) == _norm_key(old_default) for item in dirs_after_nested))
        listed = {item["id"]: item for item in self.store.list_assets()}
        self.assertNotEqual("external", listed[nested_asset.id]["directory_id"])
        self.assertNotEqual("external", listed[sibling_asset.id]["directory_id"])

        parent = self._data_dir / "parent_library"
        child = parent / "child_recordings"
        child.mkdir(parents=True)
        child_clip = _write_dummy_media(child / "child.mp4")
        self.store.set_default_directory(child)
        child_asset = _insert_ready_asset(self.store, child_clip, "child")
        parent_result = self.store.set_default_directory(parent)
        self.assertTrue(parent_result["changed"])
        dirs_after_parent = self.store.list_directories()
        self.assertFalse(
            any(_norm_key(item["path"]) == _norm_key(child) and not item["is_default"] for item in dirs_after_parent)
        )
        listed_parent = {item["id"]: item for item in self.store.list_assets()}
        self.assertEqual("default", listed_parent[child_asset.id]["directory_id"])

        same = self.store.set_default_directory(parent)
        self.assertFalse(same["changed"])
        slash_variant = Path(str(parent) + os.sep)
        slash_result = self.store.set_default_directory(slash_variant)
        self.assertFalse(slash_result["changed"])
        if os.name == "nt":
            case_variant = Path(str(parent).swapcase())
            case_result = self.store.set_default_directory(case_variant)
            self.assertFalse(case_result["changed"])

    def test_directories_json_persists_preserved_root_across_restart(self) -> None:
        old_default = Path(self.store._default_dir.path)
        _write_dummy_media(old_default / "keep.mp4")
        new_dir = self._data_dir / "restart_disk"
        new_dir.mkdir()
        self.store.set_default_directory(new_dir)

        payload = json.loads((self._data_dir / "recorder" / "directories.json").read_text(encoding="utf-8"))
        saved_paths = {_norm_key(item["path"]) for item in payload}
        self.assertIn(_norm_key(old_default), saved_paths)
        self.assertIn(_norm_key(new_dir), saved_paths)

        restarted = AssetStore(self._data_dir, lambda: "ffmpeg", lambda: "ffprobe")
        restarted.set_default_directory(new_dir)
        dirs = restarted.list_directories()
        paths = {_norm_key(item["path"]) for item in dirs}
        self.assertIn(_norm_key(old_default), paths)
        self.assertIn(_norm_key(new_dir), paths)
        self.assertEqual(_norm_key(new_dir), _norm_key(restarted._default_dir.path))

    def test_offline_prune_protects_managed_and_external_assets(self) -> None:
        managed_dir = self._data_dir / "usb_managed"
        managed_clip = _write_dummy_media(managed_dir / "usb.mp4")
        managed_id = self.store.add_directory(str(managed_dir), name="移动硬盘", auto_scan=False)["directory"]["id"]
        managed_asset = _insert_ready_asset(self.store, managed_clip, "usb")

        external_dir = self._data_dir / "legacy_external"
        external_clip = _write_dummy_media(external_dir / "legacy.mp4")
        external_asset = _insert_ready_asset(self.store, external_clip, "legacy")
        self.assertEqual("external", self.store.get_asset(external_asset.id)["directory_id"])

        shutil.rmtree(managed_dir)
        shutil.rmtree(external_dir)

        pruned = self.store.prune_missing_assets()
        self.assertEqual(0, pruned["removed"])
        self.assertIsNotNone(self.store.get_asset(managed_asset.id))
        self.assertIsNotNone(self.store.get_asset(external_asset.id))

        self.store.refresh_missing_cache()
        self.assertNotIn(external_asset.id, self.store._missing_ids)
        listed_managed = self.store.list_assets(directory_id=managed_id)
        self.assertEqual(1, len(listed_managed))

    def test_unmanaged_assets_suggest_safe_parents_excluding_drive_roots(self) -> None:
        safe_dir = self._data_dir / "history_recordings"
        safe_clip = _write_dummy_media(safe_dir / "history.mp4")
        _insert_ready_asset(self.store, safe_clip, "history")

        drive_root = Path(safe_dir.anchor)
        root_clip = drive_root / f"oba-unmanaged-{os.urandom(3).hex()}.mp4"
        created_root_clip = False
        try:
            if os.access(drive_root, os.W_OK):
                _write_dummy_media(root_clip)
                _insert_ready_asset(self.store, root_clip, "root")
                created_root_clip = True
        except OSError:
            created_root_clip = False

        summary = self.store.unmanaged_assets_summary()
        self.assertGreaterEqual(summary["count"], 1)
        self.assertTrue(any(_norm_key(path) == _norm_key(safe_dir) for path in summary["suggested_paths"]))
        for suggested in summary["suggested_paths"]:
            suggested_path = Path(suggested)
            self.assertNotEqual(suggested_path.parent, suggested_path)
            self.assertNotIn(_norm_key(suggested_path), {_norm_key("/"), _norm_key(drive_root)})

        if created_root_clip:
            root_clip.unlink(missing_ok=True)

    def test_unmanaged_suggestions_skip_ancestors_that_overlap_managed_roots(self) -> None:
        archive = self._data_dir / "archive"
        managed = archive / "managed"
        one = archive / "one"
        two = archive / "two"
        managed.mkdir(parents=True)
        self.store.add_directory(str(managed), name="已纳管归档", auto_scan=False)
        _insert_ready_asset(self.store, _write_dummy_media(one / "one.mp4"), "one")
        _insert_ready_asset(self.store, _write_dummy_media(two / "two.mp4"), "two")

        summary = self.store.unmanaged_assets_summary()
        self.assertEqual(2, summary["count"])
        suggested_keys = {_norm_key(path) for path in summary["suggested_paths"]}
        self.assertNotIn(_norm_key(archive), suggested_keys)
        self.assertIn(_norm_key(one), suggested_keys)
        self.assertIn(_norm_key(two), suggested_keys)

        registered = [Path(item["path"]) for item in self.store.list_directories()]
        for suggested in summary["suggested_paths"]:
            candidate = Path(suggested)
            for root in registered:
                self.assertFalse(_is_within_dir(candidate, root))
                self.assertFalse(_is_within_dir(root, candidate))
            added = self.store.add_directory(suggested, auto_scan=False)
            self.assertTrue(added["ok"])

    def test_update_settings_can_switch_recording_to_nested_child_or_parent(self) -> None:
        old_default = Path(self.store._default_dir.path)
        child = old_default / "nested_child"
        child.mkdir()
        cookies = PlatformCookieStore(self._data_dir / "config")
        manager = RecorderManager(
            self._data_dir,
            self.store,
            cookies,
            lambda _u, _q, _c, _p: None,
            lambda: "ffmpeg",
            lambda _u: "抖音直播",
        )
        try:
            child_snap = manager.update_settings({"save_dir": str(child)})
            self.assertEqual(_norm_key(child), _norm_key(child_snap["settings"]["save_dir"]))
            self.assertIsNotNone(child_snap.get("preserved_directory"))
            self.assertEqual(
                _norm_key(old_default),
                _norm_key(child_snap["preserved_directory"]["path"]),
            )

            parent_snap = manager.update_settings({"save_dir": str(old_default)})
            self.assertEqual(_norm_key(old_default), _norm_key(parent_snap["settings"]["save_dir"]))
            dirs = self.store.list_directories()
            self.assertEqual(
                _norm_key(old_default),
                _norm_key(next(item["path"] for item in dirs if item["is_default"])),
            )
        finally:
            manager.stop_all(wait=True, timeout=1.0, shutdown=True)

    def test_list_directories_includes_disk_usage_fields(self) -> None:
        dirs = self.store.list_directories()
        self.assertGreaterEqual(len(dirs), 1)
        entry = dirs[0]
        self.assertIn("disk_free_bytes", entry)
        self.assertIn("disk_total_bytes", entry)
        self.assertIn(entry["disk_state"], {"ok", "low", "critical", "unavailable"})
        if entry["accessible"]:
            self.assertIsInstance(entry["disk_free_bytes"], int)
            self.assertIsInstance(entry["disk_total_bytes"], int)
            self.assertGreater(entry["disk_total_bytes"], 0)

        missing = self._data_dir / "not_created_yet" / "recordings"
        self.store.set_default_directory(missing)
        listed = next(item for item in self.store.list_directories() if item["is_default"])
        self.assertIn(listed["disk_state"], {"ok", "low", "critical", "unavailable"})

        offline = self._data_dir / "offline_disk"
        offline.mkdir()
        offline_id = self.store.add_directory(str(offline), name="离线盘", auto_scan=False)["directory"]["id"]
        offline.rmdir()
        offline_entry = next(item for item in self.store.list_directories() if item["id"] == offline_id)
        self.assertFalse(offline_entry["accessible"])
        self.assertIn(offline_entry["disk_state"], {"ok", "low", "critical", "unavailable"})

    def test_unrelated_roots_are_kept_when_switching(self) -> None:
        extra = self._data_dir / "keep_me"
        extra.mkdir()
        extra_id = self.store.add_directory(str(extra), name="保留盘", auto_scan=False)["directory"]["id"]
        new_dir = self._data_dir / "brand_new"
        new_dir.mkdir()
        self.store.set_default_directory(new_dir)
        ids = {item["id"] for item in self.store.list_directories()}
        self.assertIn(extra_id, ids)
        self.assertIn("default", ids)


if __name__ == "__main__":
    unittest.main()
