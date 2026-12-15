---
name: verify-recorder-lifecycle
description: Verify the Live Recorder lifecycle, atomic TS->MP4 remuxing, asset lock safety, disk space guard, and clean shutdown against the TLA+ formal specification and implementation tests. Use after modifying vendor/video-box/local_proxy/{recorder,assets,cookies,server}.py, electron/main/services/Video{Relay,Recorder}Service.ts, or verification/recorder/*.
---

# Verify Recorder Lifecycle

Re-check the formal TLA+ state machine and replay its invariants against the Python recorder backend and Electron host service.

## Coverage Map

| Formal Model Element | Real Implementation Target | Purpose |
|---|---|---|
| `generation`, `BeginResolveForCapture`, `SpawnWriter` | `RecorderManager.start_task_capture` (`_starting_rooms`, `_active_captures`, `task.generation`) in `vendor/video-box/local_proxy/recorder.py` | Enforces `NoDuplicateWriter` (at most 1 FFmpeg writer per room). |
| `BeginRemux`, `VerifyPart`, `AtomicPublishMp4`, `DeleteRawAfterPublish`, `RemuxFailRollback` | `AssetStore.remux_asset_to_mp4` (`<target>.part`, `probe_media`, `os.replace`, post-commit raw `.ts` unlink) in `vendor/video-box/local_proxy/assets.py` | Enforces `NoDataLossOnPostProcess` and `AtomicPublishOnly`. |
| `refCount`, `_hold_ref`, `UserDeleteAsset` | `AssetStore._ref_counts`, `AssetStore._hold_ref`, `AssetStore.delete_asset` (`AssetBusyError`) and `VideoRecorderService.deleteAsset` | Enforces `NoDeleteWhileBusy` (HTTP 409 before any `shell.trashItem`). |
| `diskLow`, `DiskBecomesLow`, `DiskGuardStopActive` | `RecorderManager.disk_status`, `start_task_capture`, `_watch_capture_worker` (`disk_usage_fn`, `min_free_gb`) | Enforces `DiskGuardRespected`. |
| `BeginAppExit`, `CompleteAppExit` | `RecorderManager.stop_all` (`AssetStore.purge_part_files`), `LocalProxyHandler.handle_shutdown` (`server.py`), and `VideoRelayService.cleanup` (PID-verified `/api/recorder/stop-all`) | Enforces `CleanShutdownConvergence`. |
| `AppRestart`, `partFile' = "none"` | `RecorderManager.reconcile_on_startup` and `AssetStore.reconcile_on_startup` | Purges orphan `*.part` files and reconciles interrupted assets via `ffprobe`. |

## Bounds and Assumptions

- **Single-room bound:** `RecorderLifecycle.tla` models one room task and one active asset across `MaxGen = 1` capture cycle to keep exhaustive TLC verification fast (182 states, 422 steps). Global multi-room concurrency (`max_concurrent_tasks`) is tested empirically in Python unit/E2E tests.
- **Filesystem atomicity assumption:** TLC assumes `os.replace` on the host NTFS volume is atomic within the same directory.
- **FFmpeg shutdown flush assumption:** `CompleteAppExit` assumes `proc.stdin.write(b"q\n")` finishes flushing container trailers within the 4.0-4.5s grace timeout before `taskkill` runs in `VideoRelayService.cleanup`.

## Verification Commands

1. **Check the clean TLA+ specification (expects exit 0, 0 invariant violations, 0 deadlocks):**
   ```powershell
   Remove-Item -Recurse -Force verification/recorder/out -ErrorAction SilentlyContinue
   node --disable-warning=ExperimentalWarning "C:\Users\chenj\.gemini\config\plugins\pstack\skills\statechart\scripts\statechart.ts" verification/recorder/RecorderLifecycle.tla --config verification/recorder/RecorderLifecycle.cfg --view verification/recorder/RecorderLifecycle.view.mjs --out verification/recorder/out
   ```

2. **Confirm the broken variant still fails (able-to-fail check, expects exit 1):**
   ```powershell
   $brokenOut = Join-Path $env:TEMP "oba-recorder-broken-check"
   Remove-Item -Recurse -Force $brokenOut -ErrorAction SilentlyContinue
   node --disable-warning=ExperimentalWarning "C:\Users\chenj\.gemini\config\plugins\pstack\skills\statechart\scripts\statechart.ts" verification/recorder/RecorderLifecycleBroken.tla --config verification/recorder/RecorderLifecycleBroken.cfg --out $brokenOut
   ```

3. **Run Python implementation invariant & media tests:**
   ```powershell
   Push-Location vendor\video-box
   ..\..\build\video-box-venv\Scripts\python.exe -m unittest tests/test_recorder.py -v
   Pop-Location
   ```

4. **Run Electron host service lock & shutdown tests:**
   ```powershell
   node --import tsx --test tests/recorder-service.test.mjs
   ```

## Sync Baseline

- TLA+ Spec: `verification/recorder/RecorderLifecycle.tla` (182 states, all 7 rules hold)
- Covered code files: `vendor/video-box/local_proxy/recorder.py`, `vendor/video-box/local_proxy/assets.py`, `vendor/video-box/local_proxy/cookies.py`, `vendor/video-box/local_proxy/server.py`, `electron/main/services/VideoRelayService.ts`, `electron/main/services/VideoRecorderService.ts`
