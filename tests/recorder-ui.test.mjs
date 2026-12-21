import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import {
  ASSET_GRID_SIZE_DEFAULT,
  ASSET_GRID_SIZE_MAX,
  ASSET_GRID_SIZE_MIN,
  AUDIO_ONLY_CONTAINERS,
  assetGridTier,
  assetPosterFit,
  buildAssetBreadcrumbs,
  buildFolderPickerNodes,
  buildWritingPreviewSrc,
  buildWritingPreviewStatusUrl,
  canRemoveLibraryDirectory,
  canRemuxAssetToMp4,
  clampAssetGridSize,
  deriveMonitorHealth,
  deriveRecorderSummary,
  deriveRoomMode,
  directoryDiskTone,
  formatAssetDate,
  formatAssetDateFull,
  formatAssetGridSizeLabel,
  formatAssetSubtitle,
  formatAssetSubtitleShort,
  formatBitrate,
  formatBytes,
  formatDirectoryFreeSpace,
  formatDurationSec,
  formatRecordingDirectorySwitchToast,
  formatRemuxQueueToast,
  formatResolutionLabel,
  formatScanSummaryToast,
  formatTimecode,
  isHevcCodec,
  isWritingPreviewSeekKey,
  leftoverTsBannerKey,
  parseBatchRoomLines,
  parseTimecode,
  REMUXABLE_VIDEO_CONTAINERS,
  roomModeToFlags,
  roomWriteHealthLabel,
  selectConvertibleAssets,
  selectLeftoverTsAssets,
  shouldCommitWritingPreviewSeek,
  shouldResumeWritingPreviewAfterRestart,
  shouldShowUnmanagedAssetsBanner,
  summarizeAssets,
  toggleAssetColumnSort,
  unmanagedAssetsBannerKey,
  updateAssetSelection,
  writingPreviewDisplayDuration,
  writingPreviewLatestOffset,
  writingPreviewSeekDisplayTime,
  writingPreviewStatusLabel,
} from '../src/pages/Recorder/recorderModel.ts'
import { matchMonitorRoom, roomSearchTerms } from '../src/pages/Recorder/roomSearch.ts'

const repoRoot = path.resolve(import.meta.dirname, '..')

test('room search pairs a product with its own commission and preserves regular room matches', () => {
  const room = {
    anchor_name: '小王',
    custom_name: '食品供应商',
    platform: '抖音直播',
    title: '夜场',
    room_url: 'https://example.com/Room123',
    room_note:
      '视频号有链接：\r\n生猪舌头：59.9/5斤\r\n佣金12.5-13/单\n卤肥肠：69.9/6斤\n佣金7.5-8/单\n卤猪舌：59.9/3斤\n佣金：13/单',
  }
  const search = query => matchMonitorRoom(room, roomSearchTerms(query))
  for (const q of ['', '小王', '食品供应商', '夜场', 'room123', '抖音']) {
    assert.deepEqual(search(q), [])
  }
  assert.equal(search('视频号有链接').length, 1)
  assert.equal(search('59.9').length, 2)
  assert.equal(search('佣金').length, 3)
  assert.equal(search('猪舌 6斤'), null)
  assert.equal(search('.*'), null)
  for (const q of ['卤肥肠', '小王 7.5', '７.５～８', '肥肠 6斤']) {
    assert.deepEqual(
      search(q).map(hit => hit.text),
      ['卤肥肠：69.9/6斤 · 佣金7.5-8/单'],
    )
  }
  assert.deepEqual(
    search('猪舌 3斤').map(hit => hit.text),
    ['卤猪舌：59.9/3斤 · 佣金：13/单'],
  )
  assert.equal(matchMonitorRoom({ ...room, room_note: undefined }, roomSearchTerms('佣金')), null)
  assert.equal(
    matchMonitorRoom({ ...room, room_note: '牛肉\n\n佣金10' }, roomSearchTerms('牛肉 佣金10')),
    null,
  )
})

function deferred() {
  let resolve
  const promise = new Promise(nextResolve => {
    resolve = nextResolve
  })
  return { promise, resolve }
}

function loadRecorderStore(invoke, storageMap = new Map()) {
  const createZustandStub = initializer => {
    const build = nextInitializer => {
      const listeners = new Set()
      let storeState
      const set = partial => {
        const next = typeof partial === 'function' ? partial(storeState) : partial
        storeState = { ...storeState, ...next }
        for (const listener of listeners) listener(storeState)
      }
      const get = () => storeState
      storeState = nextInitializer(set, get)
      const storeApi = selector => (selector ? selector(storeState) : storeState)
      storeApi.getState = get
      storeApi.subscribe = listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
      return storeApi
    }
    if (typeof initializer === 'function') return build(initializer)
    return build
  }

  const persistStub = (initializer, options) => (set, get) => {
    const persistSet = partial => {
      set(partial)
      const current = get()
      const snapshot = options.partialize ? options.partialize(current) : current
      storageMap.set(
        options.name,
        JSON.stringify({ state: snapshot, version: options.version ?? 0 }),
      )
    }
    const baseState = initializer(persistSet, get)
    const raw = storageMap.get(options.name)
    if (!raw) return baseState
    try {
      const parsed = JSON.parse(raw)
      const stored =
        options.migrate && parsed?.version !== options.version
          ? options.migrate(parsed?.state, parsed?.version)
          : parsed?.state
      return { ...baseState, ...(stored ?? {}) }
    } catch {
      return baseState
    }
  }

  const source = fs.readFileSync(path.join(repoRoot, 'src/hooks/useRecorderStore.ts'), 'utf8')
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ESNext,
    },
  }).outputText

  const mod = { exports: {} }
  const intervals = []
  vm.runInNewContext(compiled, {
    module: mod,
    exports: mod.exports,
    require: id => {
      if (id === 'zustand') return { create: createZustandStub }
      if (id === 'zustand/middleware') return { persist: persistStub }
      if (id === '@/utils/storage') {
        return { STORAGE_KEYS: { RECORDER_UI: 'recorder-ui-storage' } }
      }
      if (id === 'shared/ipcChannels') {
        return {
          IPC_CHANNELS: {
            tasks: {
              recorder: {
                status: 'recorderStatus',
                listAssets: 'recorderListAssets',
                listDirectories: 'recorderListDirectories',
                scanDirectories: 'recorderScanDirectories',
              },
            },
          },
        }
      }
      throw new Error(`Unexpected store import: ${id}`)
    },
    window: {
      ipcRenderer: { invoke },
      setInterval(fn, ms) {
        const handle = { fn, ms }
        intervals.push(handle)
        return handle
      },
      clearInterval() {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
  })

  return { useRecorderStore: mod.exports.useRecorderStore, intervals }
}

test('formatters and timecode parsers behave cleanly for telemetry and quick trim', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB')
  assert.equal(formatBitrate(2 * 1024 * 1024), '2.0 MB/s')
  assert.equal(formatDurationSec(3665), '01:01:05')
  assert.equal(formatTimecode(65.4), '00:01:05.4')
  assert.equal(parseTimecode('00:01:05.5'), 65.5)
  assert.equal(parseTimecode('02:30'), 150)
  assert.equal(parseTimecode('42'), 42)
  assert.equal(parseTimecode('bad'), null)
})

test('parseBatchRoomLines validates platform URLs, optional custom names, and deduplicates', () => {
  const input = [
    '# comment line',
    'https://live.douyin.com/123456,一号直播间',
    'https://live.douyin.com/123456,重复链接',
    'https://live.bilibili.com/9988 | B站房间',
    'https://unsupported.example.com/room',
  ].join('\n')

  const parsed = parseBatchRoomLines(input, 'BD')
  assert.equal(parsed.valid.length, 2)
  assert.equal(parsed.invalid.length, 1)
  assert.equal(parsed.valid[0].custom_name, '一号直播间')
  assert.equal(parsed.valid[0].quality, 'BD')
  assert.equal(parsed.valid[1].custom_name, 'B站房间')
})

test('deriveRecorderSummary counts states and formats disk free status', () => {
  const summary = deriveRecorderSummary({
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      service_id: 'oba-video-recorder',
      protocol_version: 1,
      monitor_running: true,
      active_recordings: 1,
      active_post_processes: 1,
      asset_count: 3,
      disk: {
        save_dir: 'D:\\rec',
        free_bytes: 10 * 1024 ** 3,
        total_bytes: 100 * 1024 ** 3,
        threshold_bytes: 2 * 1024 ** 3,
        disk_low: false,
      },
      settings: {},
      shared_cookies: {},
      tasks: [
        { id: '1', state: 'recording' },
        { id: '2', state: 'monitoring' },
        { id: '3', state: 'idle' },
        { id: '4', state: 'error' },
      ],
      logs: [],
      events: [],
    },
  })
  assert.equal(summary.recordingCount, 1)
  assert.equal(summary.monitoringCount, 1)
  assert.equal(summary.pausedCount, 1)
  assert.equal(summary.errorCount, 1)
  assert.equal(summary.postProcessCount, 1)
  assert.equal(summary.diskLow, false)
  assert.equal(summary.freeLabel, '剩余 10.0 GB')
})

test('useRecorderStore rejects stale polls started before a mutation', async () => {
  const pollDeferred = deferred()
  const { useRecorderStore } = loadRecorderStore(async channel => {
    if (channel === 'recorderStatus') return pollDeferred.promise
    return { ok: true, assets: [], mediaBaseUrl: 'http://127.0.0.1:5000/' }
  })

  const store = useRecorderStore.getState()
  const stalePoll = store.pollOnce()
  const epoch = store.beginMutation()
  const newerStatus = {
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      monitor_running: true,
      active_recordings: 1,
      active_post_processes: 0,
      asset_count: 0,
      tasks: [],
      logs: [],
      events: [],
      shared_cookies: {},
      settings: {},
      disk: {
        save_dir: '',
        free_bytes: 1000,
        total_bytes: 2000,
        threshold_bytes: 100,
        disk_low: false,
      },
      service_id: 'oba-video-recorder',
      protocol_version: 1,
    },
  }
  assert.equal(store.commitMutation(epoch, newerStatus), true)
  store.endMutation()

  pollDeferred.resolve({
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      monitor_running: false,
      active_recordings: 0,
      active_post_processes: 0,
      asset_count: 0,
      tasks: [],
      logs: [],
      events: [],
      shared_cookies: {},
      settings: {},
      disk: {
        save_dir: '',
        free_bytes: 1000,
        total_bytes: 2000,
        threshold_bytes: 100,
        disk_low: false,
      },
      service_id: 'oba-video-recorder',
      protocol_version: 1,
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  await stalePoll

  assert.equal(useRecorderStore.getState().status.data.monitor_running, true)
})

test('asset breadcrumbs, folder picker nodes, scan toast, and store directory facets work cleanly', async () => {
  const dirs = [
    {
      id: 'default',
      name: '默认录制目录',
      path: 'D:\\recordings',
      is_default: true,
      accessible: true,
      asset_count: 3,
      direct_count: 1,
      missing_count: 0,
      total_bytes: 1024,
      created_at: 0,
      last_scanned_at: 100,
      subfolders: [
        {
          name: '抖音直播',
          path: 'D:\\recordings\\抖音直播',
          relative_path: '抖音直播',
          depth: 1,
          asset_count: 2,
          direct_count: 1,
          total_bytes: 512,
        },
        {
          name: '主播甲',
          path: 'D:\\recordings\\抖音直播\\主播甲',
          relative_path: '抖音直播/主播甲',
          depth: 2,
          asset_count: 1,
          direct_count: 1,
          total_bytes: 256,
        },
      ],
    },
    {
      id: 'ext1',
      name: '离线移动盘',
      path: 'E:\\archive',
      is_default: false,
      accessible: false,
      asset_count: 1,
      direct_count: 1,
      missing_count: 0,
      total_bytes: 2048,
      created_at: 1,
      last_scanned_at: 90,
      subfolders: [],
    },
  ]

  const crumbs = buildAssetBreadcrumbs(dirs, 'default', 'D:\\recordings\\抖音直播\\主播甲')
  assert.deepEqual(
    crumbs.map(c => c.label),
    ['全部素材', '默认录制目录', '抖音直播', '主播甲'],
  )
  assert.equal(crumbs[2].folderPath, 'D:\\recordings\\抖音直播')

  const nodes = buildFolderPickerNodes(dirs)
  assert.equal(nodes.length, 3)
  assert.equal(nodes[2].depth, 2)
  assert.equal(nodes[0].isRecordingRoot, true)
  assert.equal(canRemoveLibraryDirectory(dirs[0]), false)
  assert.equal(canRemoveLibraryDirectory(dirs[1]), true)
  assert.equal(formatDirectoryFreeSpace({ accessible: false, disk_state: 'unavailable' }), '离线')
  assert.equal(
    formatDirectoryFreeSpace({
      accessible: true,
      disk_free_bytes: 120 * 1024 ** 3,
      disk_state: 'ok',
    }),
    '剩余 120 GB',
  )
  assert.equal(directoryDiskTone('critical'), 'critical')
  assert.equal(
    shouldShowUnmanagedAssetsBanner({ count: 3, suggested_paths: ['D:\\\\old'] }, null),
    true,
  )
  assert.equal(
    shouldShowUnmanagedAssetsBanner(
      { count: 3, suggested_paths: ['D:\\\\old'] },
      unmanagedAssetsBannerKey({ count: 3, suggested_paths: ['D:\\\\old'] }),
    ),
    false,
  )
  assert.equal(
    formatRecordingDirectorySwitchToast('E:\\\\recordings', {
      id: 'abc',
      name: 'recordings (D:)',
      path: 'D:\\\\recordings',
    }),
    '已将录制目录切换为 E:\\\\recordings，原路径「recordings (D:)」已保留在素材库中',
  )

  assert.equal(
    formatScanSummaryToast({
      added: 2,
      updated: 1,
      removed: 0,
      unchanged: 5,
      corrupted: 0,
      offline_directories: 1,
      scanned_directories: 1,
    }),
    '刷新完成：新增 2，更新 1，1 个目录离线已跳过',
  )

  const summary = summarizeAssets([
    { size_bytes: 1000, duration_sec: 12, file_exists: true },
    { size_bytes: 500, duration_sec: 8, file_exists: false },
  ])
  assert.deepEqual(summary, { count: 2, totalBytes: 1500, totalDurationSec: 20, missingCount: 1 })

  const { useRecorderStore } = loadRecorderStore(async channel => {
    if (channel === 'recorderListDirectories') return { ok: true, directories: dirs }
    if (channel === 'recorderListAssets') {
      return {
        ok: true,
        assets: [],
        all_tags: ['高光'],
        all_platforms: ['抖音直播'],
        total_bytes: 3072,
        total_duration_sec: 45,
        mediaBaseUrl: 'http://127.0.0.1:5000/',
      }
    }
    if (channel === 'recorderScanDirectories') {
      return {
        ok: true,
        scan: {
          added: 1,
          updated: 0,
          removed: 0,
          unchanged: 2,
          corrupted: 0,
          offline_directories: 0,
          scanned_directories: 1,
        },
        directories: dirs,
      }
    }
    return { ok: false }
  })

  const scan = await useRecorderStore.getState().scanDirectories()
  assert.equal(scan?.added, 1)
  assert.equal(useRecorderStore.getState().directories.length, 2)
  assert.deepEqual(useRecorderStore.getState().assetFacets.tags, ['高光'])
})

test('recorder UI selections persist cleanly across store reloads and self-heal stale paths', async () => {
  const storageMap = new Map()
  const refreshedFilters = []
  const invoke = async (channel, arg) => {
    if (channel === 'recorderListAssets') {
      refreshedFilters.push(arg)
      return {
        ok: true,
        assets: [],
        all_tags: [],
        all_platforms: [],
        total_bytes: 0,
        total_duration_sec: 0,
      }
    }
    return { ok: true }
  }

  const { useRecorderStore: firstStore } = loadRecorderStore(invoke, storageMap)
  const s1 = firstStore.getState()
  s1.setActiveTab('assets')
  s1.setMonitorFilterTab('monitoring')
  s1.setMonitorSearchQuery('temp-search')
  s1.setAddRoomQuality('BD')
  s1.setAssetViewMode('table')
  s1.setAssetGridSize(999)
  assert.equal(firstStore.getState().assetGridSize, 200)
  s1.setAssetGridSize(10)
  assert.equal(firstStore.getState().assetGridSize, 88)
  s1.setAssetGridSize(136)
  s1.toggleDirectoryCollapsed('default')
  s1.setPlaybackRate(1.5)
  s1.setLogExpanded(true)
  s1.setLogOnlyErrors(true)
  s1.setLogCategoryFilter('notify')
  s1.setSettingsTab('notify')
  s1.setSelectedCookiePlatform('B站直播')
  s1.setAssetFilter({
    directory_id: 'missing-dir',
    folder_path: 'D:\\gone\\sub',
    starred: true,
    sort: 'size_desc',
    q: 'transient-query',
    missing: true,
  })

  // Reload store from persisted storage to simulate app restart
  const { useRecorderStore: reloadedStore } = loadRecorderStore(invoke, storageMap)
  const s2 = reloadedStore.getState()
  assert.equal(s2.activeTab, 'assets')
  assert.equal(s2.monitorFilterTab, 'monitoring')
  assert.equal(s2.monitorSearchQuery, '')
  assert.equal(s2.addRoomQuality, 'BD')
  assert.equal(s2.assetViewMode, 'table')
  assert.equal(s2.assetGridSize, 136)
  assert.equal(s2.collapsedDirs.default, true)
  assert.equal(s2.playbackRate, 1.5)
  assert.equal(s2.logExpanded, false)
  assert.equal(s2.logOnlyErrors, true)
  assert.equal(s2.logCategoryFilter, 'notify')
  assert.equal(s2.settingsTab, 'notify')
  assert.equal(s2.selectedCookiePlatform, 'B站直播')
  assert.equal(s2.assetFilter.directory_id, 'missing-dir')
  assert.equal(s2.assetFilter.starred, true)
  assert.equal(s2.assetFilter.sort, 'size_desc')
  assert.equal(s2.assetFilter.q, undefined)
  assert.equal(s2.assetFilter.missing, undefined)

  // Stale directory_id + folder_path self-heal when real directories load
  s2.setDirectories([
    {
      id: 'default',
      name: '默认录制目录',
      path: 'D:\\recordings',
      is_default: true,
      accessible: true,
      asset_count: 1,
      direct_count: 1,
      missing_count: 0,
      total_bytes: 100,
      created_at: 0,
      last_scanned_at: 0,
      subfolders: [],
    },
  ])
  const healed = reloadedStore.getState().assetFilter
  assert.equal(healed.directory_id, undefined)
  assert.equal(healed.folder_path, undefined)
  assert.equal(healed.starred, true)
  assert.equal(refreshedFilters.at(-1)?.directory_id, undefined)
  assert.equal(refreshedFilters.at(-1)?.starred, true)
})

test('deriveRoomMode and roomModeToFlags round-trip all 4 room modes', () => {
  const cases = [
    ['record', { monitor_enabled: true, notify_enabled: false }],
    ['record_notify', { monitor_enabled: true, notify_enabled: true }],
    ['notify', { monitor_enabled: false, notify_enabled: true }],
    ['paused', { monitor_enabled: false, notify_enabled: false }],
  ]
  for (const [mode, flags] of cases) {
    assert.deepEqual(JSON.parse(JSON.stringify(roomModeToFlags(mode))), flags)
    assert.equal(deriveRoomMode(flags), mode)
  }
})

test('range selection follows the visible order in both directions and preserves manual selection order', () => {
  const assets = ['a', 'b', 'c', 'd'].map(id => ({ id }))
  assert.deepEqual(updateAssetSelection(assets, ['c'], 'a', true, 'c'), ['a', 'b', 'c'])
  assert.deepEqual(updateAssetSelection(assets, ['a'], 'c', true, 'a'), ['a', 'b', 'c'])
  assert.deepEqual(updateAssetSelection(assets, ['d', 'c', 'b', 'a'], 'a', false, 'c'), ['d'])
  assert.deepEqual(updateAssetSelection(assets, ['d'], 'b', true), ['d', 'b'])
  assert.deepEqual(updateAssetSelection(assets, [], 'a', true, 'c'), ['a'])
  assert.deepEqual(updateAssetSelection(assets, ['b'], 'a', true, 'gone'), ['b', 'a'])
})

test('changing the save directory refreshes the library when the number of files is unchanged', async () => {
  let saveDir = 'D:/old'
  const { useRecorderStore } = loadRecorderStore(async channel => {
    if (channel === 'recorderStatus') {
      return { serviceRunning: true, data: { asset_count: 1, settings: { save_dir: saveDir } } }
    }
    if (channel === 'recorderListDirectories') {
      return {
        ok: true,
        directories: [{ id: 'default', path: saveDir, asset_count: saveDir === 'D:/old' ? 1 : 0 }],
      }
    }
    if (channel === 'recorderListAssets') {
      return {
        ok: true,
        assets: [{ id: 'old-file', directory_id: saveDir === 'D:/old' ? 'default' : 'external' }],
      }
    }
    throw new Error(channel)
  })
  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(useRecorderStore.getState().directories[0].path, saveDir)
  saveDir = 'D:/new'
  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  const { status, assets, directories } = useRecorderStore.getState()
  assert.equal(directories[0].path, saveDir)
  assert.equal(assets[0].directory_id, 'external')
  assert.equal(status.data.asset_count, 1)
})

test('assets_revision changes refresh the library so writing covers appear', async () => {
  let revision = 0
  let listCalls = 0
  const { useRecorderStore } = loadRecorderStore(async channel => {
    if (channel === 'recorderStatus') {
      return {
        serviceRunning: true,
        data: {
          asset_count: 1,
          active_post_processes: 0,
          active_recordings: 1,
          assets_revision: revision,
        },
      }
    }
    if (channel === 'recorderListDirectories') {
      return { ok: true, directories: [{ id: 'default', path: 'D:/rec', asset_count: 1 }] }
    }
    if (channel === 'recorderListAssets') {
      listCalls += 1
      return {
        ok: true,
        assets: [
          {
            id: 'writing-1',
            status: 'writing',
            has_thumb: revision > 0,
            thumb_url: revision > 0 ? `/api/recorder/thumb/writing-1?v=${revision}` : '',
          },
        ],
      }
    }
    throw new Error(channel)
  })

  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listCalls, 1)
  assert.equal(useRecorderStore.getState().assets[0].has_thumb, false)

  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listCalls, 1, 'unchanged assets_revision must not refetch assets')

  revision = 1
  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listCalls, 2)
  assert.equal(useRecorderStore.getState().assets[0].has_thumb, true)
  assert.match(useRecorderStore.getState().assets[0].thumb_url, /\?v=1$/)
})

test('refreshAssets discards stale out-of-order search responses', async () => {
  const firstSearch = deferred()
  const secondSearch = deferred()
  let call = 0
  const { useRecorderStore } = loadRecorderStore(async channel => {
    if (channel === 'recorderListAssets') {
      call += 1
      return call === 1 ? firstSearch.promise : secondSearch.promise
    }
    return { ok: true }
  })

  const store = useRecorderStore.getState()
  const p1 = store.refreshAssets({ q: 'old-slow' })
  const p2 = store.refreshAssets({ q: 'new-fast' })

  secondSearch.resolve({
    ok: true,
    assets: [{ id: 'new-asset', title: 'new', size_bytes: 100 }],
    all_tags: [],
    all_platforms: [],
    total_bytes: 100,
    total_duration_sec: 10,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
  })
  await p2
  assert.deepEqual(
    useRecorderStore.getState().assets.map(a => a.id),
    ['new-asset'],
  )

  firstSearch.resolve({
    ok: true,
    assets: [{ id: 'stale-asset', title: 'stale', size_bytes: 50 }],
    all_tags: [],
    all_platforms: [],
    total_bytes: 50,
    total_duration_sec: 5,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
  })
  await p1
  assert.deepEqual(
    useRecorderStore.getState().assets.map(a => a.id),
    ['new-asset'],
  )
})

test('isHevcCodec, roomWriteHealthLabel, and unavailable disk summary behave as designed', () => {
  assert.equal(isHevcCodec('h265'), true)
  assert.equal(isHevcCodec('hevc'), true)
  assert.equal(isHevcCodec('HEVC'), true)
  assert.equal(isHevcCodec('hev1'), true)
  assert.equal(isHevcCodec('hvc1'), true)
  assert.equal(isHevcCodec('h264'), false)

  assert.equal(roomWriteHealthLabel({ state: 'recording', write_health: 'connecting' }), '正在连接')
  assert.equal(roomWriteHealthLabel({ state: 'recording', write_health: 'writing' }), '录制中')
  assert.equal(roomWriteHealthLabel({ state: 'recording', write_health: 'stalled' }), '写入停滞')

  const unavailableSummary = deriveRecorderSummary({
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      service_id: 'oba-video-recorder',
      protocol_version: 1,
      monitor_running: false,
      active_recordings: 0,
      active_post_processes: 0,
      asset_count: 0,
      disk: {
        save_dir: 'Z:\\gone',
        free_bytes: 0,
        total_bytes: 0,
        threshold_bytes: 2 * 1024 ** 3,
        disk_low: true,
        disk_state: 'unavailable',
        disk_error: 'Drive Z not mounted',
      },
      settings: {},
      shared_cookies: {},
      tasks: [],
      logs: [],
      events: [],
    },
  })
  assert.equal(unavailableSummary.diskUnavailable, true)
  assert.equal(unavailableSummary.freeLabel, '磁盘不可用')
})

test('deriveMonitorHealth differentiates starting, delayed, error, stopped, and healthy states', () => {
  const base = {
    service_id: 'oba-video-recorder',
    protocol_version: 1,
    monitor_running: true,
    monitor_heartbeat_at: 1000,
    monitor_error: '',
    active_recordings: 0,
    active_post_processes: 0,
    asset_count: 0,
    disk: { save_dir: '', free_bytes: 10, total_bytes: 20, threshold_bytes: 1, disk_low: false },
    settings: { poll_interval_sec: 30 },
    shared_cookies: {},
    tasks: [{ id: 'r1', monitor_enabled: true, notify_enabled: false, last_checked_at: 990 }],
    logs: [],
    events: [],
  }
  assert.equal(deriveMonitorHealth(base, 1005).status, 'healthy')
  assert.equal(
    deriveMonitorHealth({ ...base, tasks: [{ ...base.tasks[0], last_checked_at: null }] }, 1005)
      .status,
    'starting',
  )
  assert.equal(
    deriveMonitorHealth(
      {
        ...base,
        tasks: [{ ...base.tasks[0], last_checked_at: 990, last_check_completed_at: null }],
      },
      1005,
    ).status,
    'starting',
  )
  assert.equal(
    deriveMonitorHealth(
      {
        ...base,
        tasks: [{ ...base.tasks[0], last_checked_at: 990, last_check_completed_at: 995 }],
      },
      1005,
    ).status,
    'healthy',
  )
  assert.equal(deriveMonitorHealth(base, 1200).status, 'delayed')
  assert.equal(deriveMonitorHealth({ ...base, monitor_error: 'boom' }, 1005).status, 'error')
  assert.equal(deriveMonitorHealth({ ...base, monitor_running: false }, 1005).status, 'stopped')
})

test('UI components include retry state, per-room lock, defaultFormat fallback, awaited copy, and uc-profile link', () => {
  const notifySrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/NotifySettingsTab.tsx'),
    'utf8',
  )
  const monitorSrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/MonitorPanel.tsx'),
    'utf8',
  )
  const assetLibSrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/AssetLibrary.tsx'),
    'utf8',
  )
  const inspectorSrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/AssetInspectorSheet.tsx'),
    'utf8',
  )
  const roomSheetSrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/RoomInspectorSheet.tsx'),
    'utf8',
  )
  const relaySrc = fs.readFileSync(path.join(repoRoot, 'src/pages/Relay/index.tsx'), 'utf8')

  assert.ok(notifySrc.includes('https://www.pushplus.plus/uc-profile.html'))
  assert.ok(notifySrc.includes('notify-config-retry-btn'))
  assert.ok(notifySrc.includes('pushplus-clear-webhook-btn'))
  assert.ok(notifySrc.includes('channel_options_configured'))
  assert.ok(monitorSrc.includes('busyRoomIds'))
  assert.ok(monitorSrc.includes('stop-all-and-pause-btn'))
  assert.ok(monitorSrc.includes('stop-current-only-btn'))
  assert.ok(
    monitorSrc.includes("defaultFormat = 'ts'") &&
      monitorSrc.includes('task.format || defaultFormat'),
  )
  assert.ok(assetLibSrc.includes('await navigator.clipboard.writeText'))
  assert.ok(assetLibSrc.includes('companion_count'))
  assert.ok(assetLibSrc.includes('retry-delete-commit-btn'))
  assert.ok(assetLibSrc.includes('commitPending'))
  assert.ok(inspectorSrc.includes('await navigator.clipboard.writeText'))
  assert.ok(inspectorSrc.includes('retry-delete-commit-btn'))
  assert.ok(inspectorSrc.includes('commitPending'))
  assert.ok(inspectorSrc.includes('inspector-writing-preview'))
  assert.ok(inspectorSrc.includes('inspector-preview-video'))
  assert.ok(inspectorSrc.includes('边录边看') || inspectorSrc.includes('writingPreviewStatusLabel'))
  assert.equal(inspectorSrc.includes('正在录制写入中，停播或停止后可预览播放'), false)
  assert.ok(inspectorSrc.includes('onRefreshRef.current'))
  assert.equal(inspectorSrc.includes('onChangedRef.current(current)'), false)
  assert.ok(inspectorSrc.includes('refreshWritingPreviewStatus'))
  assert.ok(inspectorSrc.includes('jumpWritingPreviewToLatest'))
  assert.ok(roomSheetSrc.includes('savingDisabled'))
  assert.ok(relaySrc.includes('monitor-restore-banner'))
})

test('formatAssetSubtitle deduplicates redundant platform prefix on direct stream cards', () => {
  assert.equal(
    formatAssetSubtitle({
      platform: '自定义直播源',
      anchor_name: '自定义直播源_71f0ebc9',
      source: 'recorded',
    }),
    '自定义直播源_71f0ebc9',
  )
  assert.equal(
    formatAssetSubtitle({
      platform: '抖音直播',
      anchor_name: '一号主播',
      source: 'recorded',
    }),
    '抖音直播 · 一号主播',
  )
  assert.equal(
    formatAssetSubtitle({
      platform: '',
      anchor_name: '',
      source: 'imported',
    }),
    '本地导入',
  )
})

test('asset grid posters fill with portrait frames and show other ratios whole', () => {
  assert.equal(assetPosterFit(720, 1280), 'cover')
  assert.equal(assetPosterFit(1080, 1920), 'cover')
  assert.equal(assetPosterFit(720, 1560), 'cover')
  assert.equal(assetPosterFit(480, 720), 'cover')
  assert.equal(assetPosterFit(720, 960), 'contain')
  assert.equal(assetPosterFit(720, 720), 'contain')
  assert.equal(assetPosterFit(1280, 720), 'contain')
  assert.equal(assetPosterFit(720, 2560), 'contain')
  assert.equal(assetPosterFit(0, 0), 'cover')
  assert.equal(assetPosterFit(Number.NaN, 1280), 'cover')

  const assetLibSrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/AssetLibrary.tsx'),
    'utf8',
  )
  const posterSrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/AssetPoster.tsx'),
    'utf8',
  )
  assert.ok(assetLibSrc.includes('<AssetPoster'))
  assert.ok(assetLibSrc.includes('aspect-[9/16]'))
  assert.equal(assetLibSrc.includes('aspect-video'), false)
  assert.ok(assetLibSrc.includes('data-testid="asset-grid"'))
  assert.ok(assetLibSrc.includes('[@media(hover:none)]:opacity-100'))
  assert.ok(posterSrc.includes('assetPosterFit('))
  assert.ok(posterSrc.includes('object-contain') && posterSrc.includes('object-cover'))
  assert.ok(posterSrc.includes('loading="lazy"'))
})

test('formatAssetSubtitleShort keeps narrow grid captions to one word without repeating the title', () => {
  assert.equal(
    formatAssetSubtitleShort({
      platform: '抖音直播',
      anchor_name: '一号主播',
      source: 'recorded',
      title: '一号主播_2026-12-01_20-00-00',
    }),
    '一号主播',
  )
  assert.equal(
    formatAssetSubtitleShort({
      platform: '',
      anchor_name: '口红试色高光 01',
      source: 'imported',
      title: '口红试色高光 01',
    }),
    '本地导入',
  )
  assert.equal(
    formatAssetSubtitleShort({ platform: '', anchor_name: '', source: 'recorded', title: '' }),
    '直播',
  )
})

test('persisted 16:9 card widths migrate to the equivalent 9:16 poster width', () => {
  const invoke = async () => ({ ok: true })
  const load = (state, version) => {
    const storageMap = new Map([['recorder-ui-storage', JSON.stringify({ state, version })]])
    return loadRecorderStore(invoke, storageMap).useRecorderStore.getState()
  }

  const migrated = load({ assetGridSize: 230, assetViewMode: 'table', playbackRate: 1.5 }, 1)
  assert.equal(migrated.assetGridSize, ASSET_GRID_SIZE_DEFAULT)
  assert.equal(migrated.assetViewMode, 'table')
  assert.equal(migrated.playbackRate, 1.5)
  assert.equal(load({ assetGridSize: 160 }, 1).assetGridSize, ASSET_GRID_SIZE_MIN)
  assert.equal(load({ assetGridSize: 400 }, 1).assetGridSize, 181)
  assert.equal(load({ assetViewMode: 'table' }, 1).assetGridSize, ASSET_GRID_SIZE_DEFAULT)
  assert.equal(load({ assetGridSize: 136 }, 2).assetGridSize, 136)

  const unknown = load({ assetGridSize: 230, assetViewMode: 'table' }, 0)
  assert.equal(unknown.assetGridSize, ASSET_GRID_SIZE_DEFAULT)
  assert.equal(unknown.assetViewMode, 'grid')
})

test('Recorder UI polish enforces 12px typography floor, compact bottom-left toast, sticky notify footer, 24h quiet hours, and contrast guards', () => {
  const recorderDir = path.join(repoRoot, 'src/pages/Recorder')
  const tsxFiles = fs.readdirSync(recorderDir).filter(name => name.endsWith('.tsx'))
  for (const name of tsxFiles) {
    const src = fs.readFileSync(path.join(recorderDir, name), 'utf8')
    assert.equal(
      /text-\[1[01]px\]/.test(src),
      false,
      `${name} should not contain sub-12px text-[10px]/text-[11px] utility classes`,
    )
  }

  const toastSrc = fs.readFileSync(path.join(repoRoot, 'src/components/ui/toast.tsx'), 'utf8')
  assert.ok(toastSrc.includes('bottom-12 left-4'))
  assert.ok(toastSrc.includes('w-auto max-w-[300px]'))
  assert.equal(toastSrc.includes('fixed top-0'), false)

  const notifySrc = fs.readFileSync(path.join(recorderDir, 'NotifySettingsTab.tsx'), 'utf8')
  assert.equal(notifySrc.includes('type="time"'), false)
  assert.equal(notifySrc.includes('测试推送已发送至 PushPlus'), false)
  assert.ok(notifySrc.includes('pushplus-quiet-start-select'))
  assert.ok(notifySrc.includes('pushplus-sticky-footer'))

  const settingsSrc = fs.readFileSync(path.join(recorderDir, 'SettingsSheet.tsx'), 'utf8')
  assert.ok(settingsSrc.includes('同步生成北京时间轴标记（.srt）'))
  assert.ok(settingsSrc.includes("settingsTab === 'cookies'"))
  assert.ok(settingsSrc.includes('素材库路径与录制目录'))
  assert.ok(settingsSrc.includes('添加并设为录制目录'))
  assert.ok(settingsSrc.includes('仅添加到素材库'))
  assert.ok(settingsSrc.includes('切换录制目录后，原路径会自动保留在素材库中'))
  assert.ok(settingsSrc.includes('applyRecordingSwitchByPath'))
  assert.ok(settingsSrc.includes('save_dir: saveDir'))
  assert.ok(settingsSrc.includes('addDirectory'))
  assert.ok(settingsSrc.includes('仅添加到素材库'))

  const inspectorSrc = fs.readFileSync(path.join(recorderDir, 'AssetInspectorSheet.tsx'), 'utf8')
  assert.ok(inspectorSrc.includes('bg-white font-medium text-zinc-950'))
  assert.ok(inspectorSrc.includes('border border-white/15 bg-white/10 px-2.5 text-xs text-white'))
  assert.ok(inspectorSrc.includes('预计截取时长'))
  assert.ok(inspectorSrc.includes('formatAssetDateFull'))
  assert.ok(inspectorSrc.includes('inspector-jump-latest'))
  assert.ok(inspectorSrc.includes('inspector-preview-seek'))
  assert.ok(inspectorSrc.includes('正在缓冲录制画面'))

  const assetLibSrc = fs.readFileSync(path.join(recorderDir, 'AssetLibrary.tsx'), 'utf8')
  assert.ok(assetLibSrc.includes('focus-visible:opacity-100'))
  assert.ok(assetLibSrc.includes('asset-filter-popover-btn'))
  assert.ok(assetLibSrc.includes('loading="lazy"'))
  assert.ok(assetLibSrc.includes('<fieldset') && assetLibSrc.includes('切换素材视图'))
  assert.ok(assetLibSrc.includes('<kbd') && assetLibSrc.includes('/'))
  assert.ok(assetLibSrc.includes('aria-label={`选择 '))
  assert.ok(assetLibSrc.includes('unmanaged-assets-banner'))
  assert.ok(assetLibSrc.includes('加入素材库'))
  assert.ok(assetLibSrc.includes('setRecordingDirectory'))

  const railSrc = fs.readFileSync(path.join(recorderDir, 'DirectoryRail.tsx'), 'utf8')
  assert.ok(railSrc.includes('TooltipProvider'))
  assert.ok(railSrc.includes('prune_missing: true'))
  assert.ok(railSrc.includes('data-testid="asset-directory-scroll"'))
  assert.ok(railSrc.includes('录制目录'))
  assert.ok(railSrc.includes('设为录制目录'))
  assert.ok(railSrc.includes('添加素材库路径'))
  assert.ok(railSrc.includes('formatDirectoryFreeSpace'))
  assert.ok(railSrc.includes('录制目录不可移出'))
  assert.ok(railSrc.includes('overflow-y-auto'))
  assert.ok(railSrc.includes('overscroll-contain'))
  assert.ok(assetLibSrc.includes('data-testid="asset-results-pane"'))
  assert.ok(assetLibSrc.includes('overscroll-contain'))
  assert.ok(assetLibSrc.includes('data-testid="asset-table"'))
  assert.ok(assetLibSrc.includes('@container shrink-0 overflow-hidden'))

  const cssSrc = fs.readFileSync(path.join(repoRoot, 'src/index.css'), 'utf8')
  assert.ok(cssSrc.includes('--card: 222.2 47% 7.2%;'))

  const indexSrc = fs.readFileSync(path.join(recorderDir, 'index.tsx'), 'utf8')
  assert.ok(indexSrc.includes('totalAssetCount'))
  assert.equal(indexSrc.includes('max-w-6xl'), false)
  assert.ok(indexSrc.includes('inspectedAssetId={inspectedAssetId}'))
  assert.ok(indexSrc.includes('onRefresh={async () => {'))

  assert.ok(assetLibSrc.includes('asset-grid-size-slider'))
  assert.ok(assetLibSrc.includes('asset-date-range-select'))
  assert.ok(assetLibSrc.includes('asset-sort-col-') && assetLibSrc.includes("col: 'created'"))
  assert.ok(assetLibSrc.includes("label: '创建时间'"))
  assert.equal(assetLibSrc.includes('录制/创建时间'), false)
  assert.ok(railSrc.includes('onDropAssets'))
})

test('Recorder chrome stays flat and fixed: toolbar and selection dock outside the scroll pane, shared sheet anatomy, red destructive confirms', () => {
  const recorderDir = path.join(repoRoot, 'src/pages/Recorder')
  const read = name => fs.readFileSync(path.join(recorderDir, name), 'utf8')
  for (const name of fs.readdirSync(recorderDir).filter(file => file.endsWith('.tsx'))) {
    const src = read(name)
    assert.equal(
      /\bborder-[lr]-[248]\b/.test(src),
      false,
      `${name} must not use side-stripe borders`,
    )
    assert.equal(src.includes('backdrop-blur'), false, `${name} must not use glass surfaces`)
  }

  const uiSrc = read('recorderUi.tsx')
  assert.ok(uiSrc.includes("panelClass = 'rounded-xl border bg-card text-card-foreground'"))
  assert.ok(uiSrc.includes("buttonVariants({ variant: 'destructive' })"))

  const assetLibSrc = read('AssetLibrary.tsx')
  const toolbarAt = assetLibSrc.indexOf('data-testid="asset-search-input"')
  const dockAt = assetLibSrc.indexOf('data-testid="asset-selection-bar"')
  const paneAt = assetLibSrc.indexOf('data-testid="asset-results-pane"')
  assert.ok(
    toolbarAt > 0 && toolbarAt < paneAt,
    'the toolbar must sit above the scroll pane, not inside it',
  )
  assert.ok(
    dockAt > 0 && dockAt < paneAt,
    'the selection dock must float over the scroll pane, not scroll with it',
  )
  assert.ok(assetLibSrc.includes('role="toolbar"'))
  assert.ok(assetLibSrc.includes('data-testid="asset-result-summary"'))
  assert.ok(assetLibSrc.includes('data-testid="asset-empty-state"'))
  assert.ok(assetLibSrc.includes('data-testid="asset-results-panel"'))
  assert.ok(assetLibSrc.includes('panelClass'))
  assert.ok(assetLibSrc.includes('ring-offset-card'))
  assert.ok(assetLibSrc.split('destructiveActionClass').length - 1 >= 4)

  for (const name of [
    'AssetInspectorSheet.tsx',
    'RoomInspectorSheet.tsx',
    'RoomNoteSheet.tsx',
    'SettingsSheet.tsx',
  ]) {
    const src = read(name)
    assert.ok(src.includes('sheetContentClass'), `${name} should use the shared sheet frame`)
    assert.ok(src.includes('sheetFooterClass'), `${name} should keep its actions in a fixed footer`)
    assert.equal(
      src.includes('ScrollArea'),
      false,
      `${name} should scroll natively inside the frame`,
    )
  }

  const monitorSrc = read('MonitorPanel.tsx')
  assert.ok(monitorSrc.includes('describeRoomStatus'))
  assert.ok(monitorSrc.includes('<StatusDot tone={status.tone} pulse={status.pulse} />'))
  assert.ok(monitorSrc.includes('data-testid="monitor-empty-state"'))
  assert.ok(monitorSrc.includes('destructiveActionClass'))

  const cssSrc = fs.readFileSync(path.join(repoRoot, 'src/index.css'), 'utf8')
  assert.ok(cssSrc.includes('@utility scrollbar-quiet'))
})

test('Eagle-inspired asset library date formatting, resolution labels, grid sizing, and column sort helpers behave cleanly', () => {
  const sameYearNow = new Date(2026, 11, 20, 12, 0, 0)
  const sameYearTs = new Date(2026, 4, 8, 9, 5, 12).getTime() / 1000
  const prevYearTs = new Date(2025, 10, 3, 21, 30, 45).getTime() / 1000

  assert.equal(
    formatAssetDate({ created_at: sameYearTs, file_mtime_ns: 0 }, sameYearNow),
    '05-08 09:05',
  )
  assert.equal(
    formatAssetDate({ created_at: prevYearTs, file_mtime_ns: 0 }, sameYearNow),
    '2025-11-03 21:30',
  )
  assert.equal(
    formatAssetDate({ created_at: 0, file_mtime_ns: sameYearTs * 1e9 }, sameYearNow),
    '05-08 09:05',
  )
  assert.equal(formatAssetDate({ created_at: 0, file_mtime_ns: 0 }, sameYearNow), '--')
  assert.match(
    formatAssetDateFull({ created_at: sameYearTs, file_mtime_ns: 0, source: 'recorded' }),
    /^录制于 2026-05-08 09:05:12$/,
  )
  assert.match(
    formatAssetDateFull({ created_at: sameYearTs, file_mtime_ns: 0, source: 'clip' }),
    /^剪辑于 2026-05-08 09:05:12$/,
  )
  assert.match(
    formatAssetDateFull({ created_at: sameYearTs, file_mtime_ns: 0, source: 'merged' }),
    /^合并于 2026-05-08 09:05:12$/,
  )
  assert.match(
    formatAssetDateFull({ created_at: sameYearTs, file_mtime_ns: 0, source: 'imported' }),
    /^创建于 2026-05-08 09:05:12$/,
  )

  assert.equal(formatResolutionLabel(3840, 2160), '4K')
  assert.equal(formatResolutionLabel(1920, 1080), '1080P')
  assert.equal(formatResolutionLabel(720, 1280), '720P')
  assert.equal(formatResolutionLabel(320, 180), '320×180')
  assert.equal(formatResolutionLabel(0, 0), '')

  assert.equal(clampAssetGridSize(50), ASSET_GRID_SIZE_MIN)
  assert.equal(clampAssetGridSize(600), ASSET_GRID_SIZE_MAX)
  assert.equal(clampAssetGridSize(Number.NaN), ASSET_GRID_SIZE_DEFAULT)
  assert.equal(clampAssetGridSize(131.6), 132)
  assert.equal(assetGridTier(88), 'compact')
  assert.equal(assetGridTier(ASSET_GRID_SIZE_DEFAULT), 'normal')
  assert.equal(assetGridTier(184), 'large')
  assert.deepEqual([88, 96, ASSET_GRID_SIZE_DEFAULT, 152, 168, 200].map(formatAssetGridSizeLabel), [
    '极简',
    '小',
    '标准',
    '标准',
    '大',
    '大',
  ])

  assert.equal(toggleAssetColumnSort('created_desc', 'created'), 'created_asc')
  assert.equal(toggleAssetColumnSort('created_asc', 'created'), 'created_desc')
  assert.equal(toggleAssetColumnSort('created_desc', 'duration'), 'duration_desc')
  assert.equal(toggleAssetColumnSort('duration_desc', 'duration'), 'duration_asc')
  assert.equal(toggleAssetColumnSort('created_desc', 'title'), 'title_asc')
  assert.equal(toggleAssetColumnSort('title_asc', 'title'), 'title_desc')
  assert.equal(toggleAssetColumnSort('created_desc', 'container'), 'container_asc')
  assert.equal(toggleAssetColumnSort('container_asc', 'container'), 'container_desc')
})

test('writing preview helpers build cache-busted stream URLs and status labels', () => {
  assert.equal(
    buildWritingPreviewSrc('http://127.0.0.1:5000/', '/api/recorder/preview/abc', 0, 2),
    'http://127.0.0.1:5000/api/recorder/preview/abc?r=2',
  )
  assert.equal(
    buildWritingPreviewSrc('http://127.0.0.1:5000/', '/api/recorder/preview/abc', 12.5, 3),
    'http://127.0.0.1:5000/api/recorder/preview/abc?t=12.50&r=3',
  )
  assert.equal(
    writingPreviewStatusLabel({
      status: 'writing',
      preview_segment_count: 1,
      preview_segment_index: 0,
    }),
    '录制中 · 边录边看',
  )
  assert.equal(
    writingPreviewStatusLabel({
      status: 'writing',
      preview_segment_count: 3,
      preview_segment_index: 1,
    }),
    '录制中 · 分段 2/3',
  )
  assert.equal(
    buildWritingPreviewStatusUrl('http://127.0.0.1:5000/', 'abc'),
    'http://127.0.0.1:5000/api/recorder/preview/abc/status',
  )
  assert.equal(writingPreviewLatestOffset(12.4), 10.9)
  assert.equal(writingPreviewLatestOffset(0.8), 0)
  assert.equal(writingPreviewDisplayDuration(18.2, 4.1, 0), 18.2)
  assert.equal(writingPreviewDisplayDuration(0, 4.1, 0), 4.1)
})

test('writing preview seek resumes playback after remount and commits the slider on release', () => {
  assert.equal(shouldResumeWritingPreviewAfterRestart(true, 'seek'), true)
  assert.equal(shouldResumeWritingPreviewAfterRestart(false, 'seek'), false)
  assert.equal(shouldResumeWritingPreviewAfterRestart(true, 'refresh'), true)
  assert.equal(shouldResumeWritingPreviewAfterRestart(false, 'refresh'), false)
  assert.equal(shouldResumeWritingPreviewAfterRestart(false, 'jump'), true)
  assert.equal(shouldResumeWritingPreviewAfterRestart(true, 'retry'), true)
  assert.equal(shouldResumeWritingPreviewAfterRestart(false, 'initial'), false)

  assert.equal(writingPreviewSeekDisplayTime(5, 1.2, null), 6.2)
  assert.equal(writingPreviewSeekDisplayTime(5, 1.2, 8.5), 8.5)

  assert.equal(shouldCommitWritingPreviewSeek(5, null, 0, 10), true)
  assert.equal(shouldCommitWritingPreviewSeek(5.02, 5, 1000, 1100), false)
  assert.equal(shouldCommitWritingPreviewSeek(5.02, 5, 1000, 1500), true)
  assert.equal(shouldCommitWritingPreviewSeek(8, 5, 1000, 1100), true)
  assert.equal(shouldCommitWritingPreviewSeek(Number.NaN, null, 0, 10), false)

  assert.equal(isWritingPreviewSeekKey('ArrowLeft'), true)
  assert.equal(isWritingPreviewSeekKey('ArrowRight'), true)
  assert.equal(isWritingPreviewSeekKey('Home'), true)
  assert.equal(isWritingPreviewSeekKey('End'), true)
  assert.equal(isWritingPreviewSeekKey('PageUp'), true)
  assert.equal(isWritingPreviewSeekKey('Tab'), false)
  assert.equal(isWritingPreviewSeekKey('Shift'), false)
  assert.equal(isWritingPreviewSeekKey(' '), false)

  const inspectorSrc = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Recorder/AssetInspectorSheet.tsx'),
    'utf8',
  )
  assert.ok(inspectorSrc.includes('resumeAfterRestartRef'))
  assert.ok(inspectorSrc.includes('void el.play().catch('))
  assert.ok(inspectorSrc.includes('onLoadedData={() => applyPreviewMediaReady(videoRef.current)}'))
  assert.ok(inspectorSrc.includes('onCanPlay={() => applyPreviewMediaReady(videoRef.current)}'))
  assert.ok(inspectorSrc.includes('onPointerDown={() => {'))
  assert.ok(inspectorSrc.includes('seekDraggingRef.current = true'))
  assert.ok(inspectorSrc.includes('setSeekDragSec(next)'))
  assert.ok(inspectorSrc.includes('commitWritingPreviewSeek(next)'))
  assert.ok(inspectorSrc.includes('onPointerUp={e => {'))
  assert.ok(inspectorSrc.includes('onPointerCancel={e => {'))
  assert.ok(inspectorSrc.includes('onKeyUp={e => {'))
  assert.ok(inspectorSrc.includes('isWritingPreviewSeekKey(e.key)'))
  assert.ok(inspectorSrc.includes('pendingKeyboardSeekRef.current'))
  assert.ok(inspectorSrc.includes('if (seekDragSec === null) return'))
  assert.equal(
    inspectorSrc.includes('onChange={e => handleSeek(Number.parseFloat(e.target.value))}'),
    false,
  )
  assert.ok(inspectorSrc.includes("restartWritingPreview(previewStartSec, 'refresh')"))
  assert.ok(
    inspectorSrc.includes("restartWritingPreview(writingPreviewLatestOffset(duration), 'jump')"),
  )
  assert.ok(inspectorSrc.includes('mediaPrefsRef'))
  assert.ok(inspectorSrc.includes('appliedPrefsNonceRef'))
  assert.ok(inspectorSrc.includes('appliedPrefsNonceRef.current !== nonce'))
  assert.ok(inspectorSrc.includes('onVolumeChange={() => syncPreviewMediaPrefs(videoRef.current)}'))
  assert.ok(inspectorSrc.includes('onRateChange={() => syncPreviewMediaPrefs(videoRef.current)}'))
  assert.ok(inspectorSrc.includes('onVolumeChange={() => syncPreviewMediaPrefs(audioRef.current)}'))
  assert.ok(inspectorSrc.includes('onRateChange={() => syncPreviewMediaPrefs(audioRef.current)}'))
  assert.ok(inspectorSrc.includes('inspector-preview-seek-time'))
})

test('LAN library posters stay quiet: no persistent copy/send buttons, dock and hover actions remain accessible', () => {
  const recorderDir = path.join(repoRoot, 'src/pages/Recorder')
  const remoteSrc = fs.readFileSync(path.join(recorderDir, 'RemoteAssetLibrary.tsx'), 'utf8')
  const assetLibSrc = fs.readFileSync(path.join(recorderDir, 'AssetLibrary.tsx'), 'utf8')
  const queueSrc = fs.readFileSync(path.join(recorderDir, 'LanTransferQueue.tsx'), 'utf8')

  assert.equal(remoteSrc.includes('复制所选到本机'), false)
  assert.equal(remoteSrc.includes('可管理（已授权编辑/删除）'), false)
  assert.ok(remoteSrc.includes('data-testid="lan-remote-selection-bar"'))
  assert.ok(remoteSrc.includes('role="toolbar"'))
  assert.ok(remoteSrc.includes('aria-label="复制到本机"'))
  assert.ok(remoteSrc.includes('更多操作'))
  assert.ok(remoteSrc.includes('[@media(hover:none)]:opacity-100'))
  assert.ok(remoteSrc.includes('StatusDot'))
  assert.ok(remoteSrc.includes('min-w-0 flex-1'))
  assert.ok(remoteSrc.includes('shrink-0'))
  assert.ok(remoteSrc.includes('ring-primary'))
  assert.ok(remoteSrc.includes('ContextMenu'))

  assert.equal(assetLibSrc.includes('mr-1 h-3 w-3'), false)
  assert.ok(assetLibSrc.includes('aria-label="发送到局域网设备"'))
  assert.ok(assetLibSrc.includes("label: '发送到局域网设备'"))

  assert.ok(queueSrc.includes('font-mono'))
  assert.ok(queueSrc.includes('tabular-nums'))
  assert.ok(queueSrc.includes('StatusDot'))
})

test('remux eligibility, leftover TS selection, banner key, and queue toast helpers behave accurately', () => {
  assert.deepEqual(Array.from(REMUXABLE_VIDEO_CONTAINERS).sort(), ['flv', 'mkv', 'mov', 'ts'])
  assert.deepEqual(Array.from(AUDIO_ONLY_CONTAINERS).sort(), ['m4a', 'mp3'])

  const makeAsset = (id, container, overrides = {}) => ({
    id,
    container,
    status: 'ready',
    file_exists: true,
    size_bytes: 1024,
    ...overrides,
  })

  for (const ext of ['ts', 'TS', 'flv', 'mkv', 'mov']) {
    assert.equal(canRemuxAssetToMp4(makeAsset(ext, ext), false), true)
    assert.equal(canRemuxAssetToMp4(makeAsset(ext, ext), true), true)
  }
  for (const ext of ['mp4', 'webm']) {
    assert.equal(canRemuxAssetToMp4(makeAsset(ext, ext), false), false)
    assert.equal(canRemuxAssetToMp4(makeAsset(ext, ext), true), true)
  }
  for (const ext of ['mp3', 'm4a', 'MP3', '']) {
    assert.equal(canRemuxAssetToMp4(makeAsset(ext, ext), false), false)
    assert.equal(canRemuxAssetToMp4(makeAsset(ext, ext), true), false)
  }

  assert.equal(canRemuxAssetToMp4(makeAsset('writing', 'ts', { status: 'writing' }), true), false)
  assert.equal(
    canRemuxAssetToMp4(makeAsset('processing', 'ts', { status: 'processing' }), true),
    false,
  )
  assert.equal(canRemuxAssetToMp4(makeAsset('missing', 'ts', { file_exists: false }), true), false)
  assert.equal(
    canRemuxAssetToMp4(makeAsset('corrupted', 'ts', { status: 'corrupted' }), false),
    true,
  )

  const mixed = [
    makeAsset('ts-b', 'ts'),
    makeAsset('ts-a', 'TS'),
    makeAsset('flv-1', 'flv'),
    makeAsset('mp4-1', 'mp4'),
    makeAsset('webm-1', 'webm'),
    makeAsset('mp3-1', 'mp3'),
    makeAsset('ts-writing', 'ts', { status: 'writing' }),
    makeAsset('ts-proc', 'ts', { status: 'processing' }),
    makeAsset('ts-missing', 'ts', { file_exists: false }),
  ]

  assert.deepEqual(
    selectConvertibleAssets(mixed, false).map(a => a.id),
    ['ts-b', 'ts-a', 'flv-1'],
  )
  assert.deepEqual(
    selectConvertibleAssets(mixed, true).map(a => a.id),
    ['ts-b', 'ts-a', 'flv-1', 'mp4-1', 'webm-1'],
  )

  const queuedSet = new Set(['ts-b'])
  assert.equal(canRemuxAssetToMp4(mixed[0], false, true), false)
  assert.equal(canRemuxAssetToMp4(mixed[0], true, true), false)
  assert.deepEqual(
    selectConvertibleAssets(mixed, false, queuedSet).map(a => a.id),
    ['ts-a', 'flv-1'],
  )
  assert.deepEqual(
    selectLeftoverTsAssets(mixed, queuedSet).map(a => a.id),
    ['ts-a'],
  )

  const leftoverTs = selectLeftoverTsAssets(mixed)
  assert.deepEqual(
    leftoverTs.map(a => a.id),
    ['ts-b', 'ts-a'],
  )
  assert.equal(leftoverTsBannerKey(leftoverTs), 'ts-a|ts-b')
  assert.deepEqual(
    leftoverTs.map(a => a.id),
    ['ts-b', 'ts-a'],
    'leftoverTsBannerKey must not mutate the input array',
  )

  assert.deepEqual(
    formatRemuxQueueToast({
      ok: false,
      queuedIds: [],
      alreadyQueuedIds: [],
      skipped: [],
      error: '队列已关闭',
    }),
    { tone: 'error', message: '队列已关闭' },
  )
  const queuedToast = formatRemuxQueueToast({
    ok: true,
    queuedIds: ['1', '2', '3'],
    alreadyQueuedIds: [],
    skipped: [],
  })
  assert.equal(queuedToast.tone, 'success')
  assert.match(queuedToast.message, /3 项/)
  assert.match(queuedToast.message, /后台转换中/)

  const mixedQueuedToast = formatRemuxQueueToast({
    ok: true,
    queuedIds: ['1'],
    alreadyQueuedIds: ['2'],
    skipped: [{ id: '3', reason: 'already_mp4' }],
  })
  assert.equal(mixedQueuedToast.tone, 'success')
  assert.match(mixedQueuedToast.message, /1 项/)
  assert.match(mixedQueuedToast.message, /已在队列/)
  assert.match(mixedQueuedToast.message, /跳过 1 项/)

  const alreadyToast = formatRemuxQueueToast({
    ok: true,
    queuedIds: [],
    alreadyQueuedIds: ['1', '2'],
    skipped: [{ id: '3', reason: 'busy' }],
  })
  assert.equal(alreadyToast.tone, 'info')
  assert.match(alreadyToast.message, /2 项/)
  assert.match(alreadyToast.message, /跳过/)

  const skippedOnlyToast = formatRemuxQueueToast({
    ok: true,
    queuedIds: [],
    alreadyQueuedIds: [],
    skipped: [{ id: '1', reason: 'already_mp4' }],
  })
  assert.equal(skippedOnlyToast.tone, 'info')
  assert.match(skippedOnlyToast.message, /跳过 1 项/)
})

test('useRecorderStore.pollOnce refreshes assets live while active_post_processes > 0 without refetching directories', async () => {
  let activePostProcesses = 1
  let progress = 20
  let listAssetsCalls = 0
  let listDirsCalls = 0

  const { useRecorderStore } = loadRecorderStore(async channel => {
    if (channel === 'recorderStatus') {
      return {
        serviceRunning: true,
        data: {
          asset_count: 1,
          active_post_processes: activePostProcesses,
          active_recordings: 0,
          assets_revision: 3,
          directory_count: 1,
          missing_asset_count: 0,
          settings: { save_dir: 'D:/rec' },
        },
      }
    }
    if (channel === 'recorderListDirectories') {
      listDirsCalls += 1
      return { ok: true, directories: [{ id: 'default', path: 'D:/rec', asset_count: 1 }] }
    }
    if (channel === 'recorderListAssets') {
      listAssetsCalls += 1
      return {
        ok: true,
        assets: [
          {
            id: 'ts-1',
            status: activePostProcesses > 0 ? 'processing' : 'ready',
            container: activePostProcesses > 0 ? 'ts' : 'mp4',
            post_progress: progress,
          },
        ],
      }
    }
    throw new Error(channel)
  })

  // First poll: fingerprint changes -> refreshes both assets and directories
  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listAssetsCalls, 1)
  assert.equal(listDirsCalls, 1)
  assert.equal(useRecorderStore.getState().assets[0].post_progress, 20)

  // Second poll: same fingerprint while active_post_processes > 0 -> refreshes assets only
  progress = 72
  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listAssetsCalls, 2)
  assert.equal(listDirsCalls, 1)
  assert.equal(useRecorderStore.getState().assets[0].post_progress, 72)

  // Third poll: active_post_processes drops to 0 -> fingerprint changes -> refreshes both
  activePostProcesses = 0
  progress = 100
  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listAssetsCalls, 3)
  assert.equal(listDirsCalls, 2)
  assert.equal(useRecorderStore.getState().assets[0].container, 'mp4')

  // Fourth poll: idle unchanged fingerprint -> refreshes neither
  await useRecorderStore.getState().pollOnce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listAssetsCalls, 3)
  assert.equal(listDirsCalls, 2)
})

test('MP4 conversion UX surfaces stay wired across dialog, library, inspector, and page', () => {
  const recorderDir = path.join(repoRoot, 'src/pages/Recorder')
  const dialogsSrc = fs.readFileSync(path.join(recorderDir, 'AssetDialogs.tsx'), 'utf8')
  const assetLibSrc = fs.readFileSync(path.join(recorderDir, 'AssetLibrary.tsx'), 'utf8')
  const inspectorSrc = fs.readFileSync(path.join(recorderDir, 'AssetInspectorSheet.tsx'), 'utf8')
  const indexSrc = fs.readFileSync(path.join(recorderDir, 'index.tsx'), 'utf8')

  assert.ok(dialogsSrc.includes('data-testid="remux-options-popover"'))
  assert.ok(dialogsSrc.includes('id="remux-delete-raw-switch"'))
  assert.ok(dialogsSrc.includes('id="remux-reencode-h264-switch"'))
  assert.ok(dialogsSrc.includes('data-testid="remux-popover-confirm"'))
  assert.ok(dialogsSrc.includes('开始转换'))

  assert.ok(assetLibSrc.includes('data-testid="leftover-ts-banner"'))
  assert.ok(assetLibSrc.includes('data-testid="leftover-ts-remux-btn"'))
  assert.ok(assetLibSrc.includes('data-testid="leftover-ts-options-btn"'))
  assert.ok(assetLibSrc.includes('data-testid="remux-activity-strip"'))
  assert.ok(assetLibSrc.includes('data-testid="asset-batch-remux-btn"'))
  assert.ok(assetLibSrc.includes("key: 'remux'"))
  assert.ok(assetLibSrc.includes('asset-row-processing-'))
  assert.ok(assetLibSrc.includes('asset-row-queued-'))
  assert.ok(assetLibSrc.includes('asset-row-writing-'))
  assert.ok(assetLibSrc.includes('asset-card-queued-'))
  assert.match(
    assetLibSrc,
    /<td className="hidden pr-2 pl-1 @lg:table-cell">[\s\S]*?asset-row-processing-\$\{asset\.id\}[\s\S]*?asset\.post_progress/,
  )
  assert.ok(assetLibSrc.includes('IPC_CHANNELS.tasks.recorder.remuxAssets'))

  assert.ok(inspectorSrc.includes('RemuxOptionsPopover'))
  assert.ok(inspectorSrc.includes('IPC_CHANNELS.tasks.recorder.remuxAssets'))
  assert.ok(inspectorSrc.includes('canRemuxAssetToMp4(asset, false, isQueuedRemux)'))
  assert.ok(inspectorSrc.includes('inspector-post-error-banner'))
  assert.ok(inspectorSrc.includes('inspector-remux-queued-banner'))
  assert.ok(inspectorSrc.includes('inspector-remux-processing-banner'))
  assert.equal(inspectorSrc.includes('IPC_CHANNELS.tasks.recorder.remuxAsset,'), false)

  assert.ok(indexSrc.includes('defaultDeleteRawAfterRemux'))
  assert.ok(indexSrc.includes('defaultRemuxReencodeH264'))
  assert.ok(indexSrc.includes('queuedRemuxIds'))
})
