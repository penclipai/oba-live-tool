import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import {
  buildAssetBreadcrumbs,
  buildFolderPickerNodes,
  deriveRecorderSummary,
  formatBitrate,
  formatBytes,
  formatDurationSec,
  formatScanSummaryToast,
  formatTimecode,
  parseBatchRoomLines,
  parseTimecode,
  summarizeAssets,
} from '../src/pages/Recorder/recorderModel.ts'

const repoRoot = path.resolve(import.meta.dirname, '..')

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
      const useStore = selector => (selector ? selector(storeState) : storeState)
      useStore.getState = get
      useStore.subscribe = listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
      return useStore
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
      return { ...baseState, ...(parsed?.state ?? {}) }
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
  s1.toggleDirectoryCollapsed('default')
  s1.setPlaybackRate(1.5)
  s1.setLogExpanded(true)
  s1.setLogOnlyErrors(true)
  s1.setSettingsTab('cookies')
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
  assert.equal(s2.collapsedDirs.default, true)
  assert.equal(s2.playbackRate, 1.5)
  assert.equal(s2.logExpanded, false)
  assert.equal(s2.logOnlyErrors, true)
  assert.equal(s2.settingsTab, 'cookies')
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
