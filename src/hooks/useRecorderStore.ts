import type {
  AssetDirectoryInfo,
  AssetListFacets,
  AssetScanSummary,
  MediaAsset,
  RecorderAssetFilter,
  RecorderServiceStatus,
  UnmanagedAssetsInfo,
} from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { STORAGE_KEYS } from '@/utils/storage'

const RECORDER_POLL_INTERVAL_MS = 2500

// Narrowest 9:16 poster in the asset grid, in px. Matches ASSET_GRID_SIZE_* in recorderModel.
const ASSET_GRID_SIZE_MIN = 88
const ASSET_GRID_SIZE_MAX = 200
const ASSET_GRID_SIZE_DEFAULT = 104
// Until persist version 2 the same setting was the width of a 16:9 card.
const LEGACY_ASSET_GRID_SIZE_DEFAULT = 230

function clampAssetGridSize(size: number): number {
  if (!Number.isFinite(size)) return ASSET_GRID_SIZE_DEFAULT
  return Math.min(ASSET_GRID_SIZE_MAX, Math.max(ASSET_GRID_SIZE_MIN, Math.round(size)))
}

export function migrateRecorderUiState(persisted: unknown, version: number): unknown {
  if (version !== 1 || typeof persisted !== 'object' || persisted === null) return {}
  const state = { ...(persisted as Record<string, unknown>) }
  if (typeof state.assetGridSize === 'number') {
    state.assetGridSize = clampAssetGridSize(
      (state.assetGridSize * ASSET_GRID_SIZE_DEFAULT) / LEGACY_ASSET_GRID_SIZE_DEFAULT,
    )
  }
  return state
}

export type RecorderMainTab = 'monitor' | 'assets'
export type MonitorFilterTab = 'all' | 'recording' | 'monitoring' | 'paused' | 'error'
export type AssetViewMode = 'grid' | 'table'
export type RecorderSettingsTab = 'storage' | 'format' | 'network' | 'lan' | 'cookies' | 'notify'
export type RecorderLogCategoryFilter = 'all' | 'recorder' | 'notify'
export type PlaybackRate = 0.5 | 1 | 1.5 | 2

interface RecorderStoreState {
  status: RecorderServiceStatus | null
  assets: MediaAsset[]
  directories: AssetDirectoryInfo[]
  unmanagedAssets: UnmanagedAssetsInfo
  assetFacets: AssetListFacets
  scanning: boolean
  mediaBaseUrl: string
  assetFilter: RecorderAssetFilter
  activeTab: RecorderMainTab
  monitorFilterTab: MonitorFilterTab
  monitorSearchQuery: string
  addRoomQuality: string | null
  assetViewMode: AssetViewMode
  assetGridSize: number
  collapsedDirs: Record<string, boolean>
  playbackRate: PlaybackRate
  logExpanded: boolean
  logOnlyErrors: boolean
  logCategoryFilter: RecorderLogCategoryFilter
  logClearedSeq: number
  settingsTab: RecorderSettingsTab
  selectedCookiePlatform: string
  setStatus: (status: RecorderServiceStatus | null) => void
  setAssets: (assets: MediaAsset[], mediaBaseUrl?: string, facets?: AssetListFacets) => void
  setDirectories: (directories: AssetDirectoryInfo[], unmanagedAssets?: UnmanagedAssetsInfo) => void
  setAssetFilter: (filter: RecorderAssetFilter) => void
  setActiveTab: (tab: RecorderMainTab) => void
  setMonitorFilterTab: (tab: MonitorFilterTab) => void
  setMonitorSearchQuery: (query: string) => void
  setAddRoomQuality: (quality: string | null) => void
  setAssetViewMode: (mode: AssetViewMode) => void
  setAssetGridSize: (size: number) => void
  toggleDirectoryCollapsed: (dirId: string) => void
  setPlaybackRate: (rate: PlaybackRate) => void
  setLogExpanded: (expanded: boolean) => void
  setLogOnlyErrors: (onlyErrors: boolean) => void
  setLogCategoryFilter: (category: RecorderLogCategoryFilter) => void
  setLogClearedSeq: (seq: number) => void
  setSettingsTab: (tab: RecorderSettingsTab) => void
  setSelectedCookiePlatform: (platform: string) => void
  beginMutation: () => number
  commitMutation: (epoch: number, status: RecorderServiceStatus) => boolean
  endMutation: () => void
  ensureReady: () => Promise<RecorderServiceStatus | null>
  pollOnce: () => Promise<RecorderServiceStatus | null>
  refreshAssets: (overrideFilter?: RecorderAssetFilter) => Promise<MediaAsset[]>
  refreshDirectories: () => Promise<AssetDirectoryInfo[]>
  scanDirectories: (payload?: {
    directory_id?: string
    folder_path?: string
    prune_missing?: boolean
  }) => Promise<AssetScanSummary | null>
  acquirePolling: () => void
  releasePolling: () => void
}

let subscribers = 0
let pollTimer: number | null = null
let pollInFlight = false
let mutationEpoch = 0
let activeMutations = 0
let pollSeq = 0
let assetFetchSeq = 0
let lastAssetFingerprint = ''
let ensurePromise: Promise<RecorderServiceStatus | null> | null = null

const EMPTY_FACETS: AssetListFacets = {
  tags: [],
  platforms: [],
  totalBytes: 0,
  totalDurationSec: 0,
}

function durableAssetFilter(filter: RecorderAssetFilter): RecorderAssetFilter {
  const { q: _q, missing: _missing, room_id: _roomId, ...durable } = filter
  return durable
}

function stopTimer() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer)
    pollTimer = null
  }
}

function scheduleNextPoll(getState: () => RecorderStoreState) {
  stopTimer()
  if (subscribers <= 0) return
  if (getState().status?.supported === false) return
  pollTimer = window.setTimeout(() => {
    pollTimer = null
    void runPollCycle(getState)
  }, RECORDER_POLL_INTERVAL_MS)
}

async function runPollCycle(getState: () => RecorderStoreState) {
  if (subscribers <= 0) return
  try {
    await getState().pollOnce()
  } finally {
    if (subscribers > 0 && getState().status?.supported !== false) {
      scheduleNextPoll(getState)
    }
  }
}

function assetFingerprint(status: RecorderServiceStatus | null): string {
  const data = status?.data
  if (!data) return ''
  return `${data.asset_count}:${data.active_post_processes}:${(data.queued_remux_ids ?? []).join(',')}:${data.active_recordings}:${data.directory_count ?? 0}:${data.missing_asset_count ?? 0}:${data.settings?.save_dir ?? ''}:${data.assets_revision ?? 0}`
}

export const useRecorderStore = create<RecorderStoreState>()(
  persist(
    (set, get) => ({
      status: null,
      assets: [],
      directories: [],
      unmanagedAssets: { count: 0, suggested_paths: [] },
      assetFacets: EMPTY_FACETS,
      scanning: false,
      mediaBaseUrl: 'http://127.0.0.1:5000/',
      assetFilter: {},
      activeTab: 'monitor',
      monitorFilterTab: 'all',
      monitorSearchQuery: '',
      addRoomQuality: null,
      assetViewMode: 'grid',
      assetGridSize: ASSET_GRID_SIZE_DEFAULT,
      collapsedDirs: {},
      playbackRate: 1,
      logExpanded: false,
      logOnlyErrors: false,
      logCategoryFilter: 'all',
      logClearedSeq: 0,
      settingsTab: 'storage',
      selectedCookiePlatform: '抖音直播',
      setStatus: next => {
        set(state => ({
          status: next,
          mediaBaseUrl: next?.mediaBaseUrl || state.mediaBaseUrl,
        }))
        if (next?.supported === false) {
          stopTimer()
        }
      },
      setAssets: (assets, mediaBaseUrl, facets) => {
        set(state => ({
          assets,
          mediaBaseUrl: mediaBaseUrl || state.mediaBaseUrl,
          assetFacets: facets ?? state.assetFacets,
        }))
      },
      setDirectories: (directories, unmanagedAssets) => {
        const currentFilter = get().assetFilter
        let nextFilter: RecorderAssetFilter | null = null
        if (directories.length > 0) {
          if (
            currentFilter.directory_id &&
            !directories.some(d => d.id === currentFilter.directory_id)
          ) {
            nextFilter = {
              ...currentFilter,
              directory_id: undefined,
              folder_path: undefined,
            }
          } else if (currentFilter.folder_path) {
            const folderValid = directories.some(
              d =>
                d.path === currentFilter.folder_path ||
                d.subfolders.some(s => s.path === currentFilter.folder_path),
            )
            if (!folderValid) {
              nextFilter = { ...currentFilter, folder_path: undefined }
            }
          }
        }
        const nextUnmanaged = unmanagedAssets ?? get().unmanagedAssets
        if (nextFilter) {
          set({ directories, unmanagedAssets: nextUnmanaged, assetFilter: nextFilter })
          void get().refreshAssets(nextFilter)
        } else {
          set({ directories, unmanagedAssets: nextUnmanaged })
        }
      },
      setAssetFilter: filter => {
        set({ assetFilter: filter })
        void get().refreshAssets(filter)
      },
      setActiveTab: activeTab => set({ activeTab }),
      setMonitorFilterTab: monitorFilterTab => set({ monitorFilterTab }),
      setMonitorSearchQuery: monitorSearchQuery => set({ monitorSearchQuery }),
      setAddRoomQuality: addRoomQuality => set({ addRoomQuality }),
      setAssetViewMode: assetViewMode => set({ assetViewMode }),
      setAssetGridSize: size => set({ assetGridSize: clampAssetGridSize(size) }),
      toggleDirectoryCollapsed: dirId =>
        set(state => ({
          collapsedDirs: {
            ...state.collapsedDirs,
            [dirId]: !state.collapsedDirs[dirId],
          },
        })),
      setPlaybackRate: playbackRate => set({ playbackRate }),
      setLogExpanded: logExpanded => set({ logExpanded }),
      setLogOnlyErrors: logOnlyErrors => set({ logOnlyErrors }),
      setLogCategoryFilter: logCategoryFilter => set({ logCategoryFilter }),
      setLogClearedSeq: logClearedSeq => set({ logClearedSeq }),
      setSettingsTab: settingsTab => set({ settingsTab }),
      setSelectedCookiePlatform: selectedCookiePlatform => set({ selectedCookiePlatform }),
      beginMutation: () => {
        mutationEpoch += 1
        activeMutations += 1
        return mutationEpoch
      },
      commitMutation: (epoch, next) => {
        if (epoch !== mutationEpoch) return false
        get().setStatus(next)
        return true
      },
      endMutation: () => {
        activeMutations = Math.max(0, activeMutations - 1)
      },
      refreshDirectories: async () => {
        try {
          const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.listDirectories)
          if (res.ok) {
            get().setDirectories(res.directories, res.unmanaged_assets)
            return res.directories
          }
        } catch {}
        return get().directories
      },
      scanDirectories: async payload => {
        set({ scanning: true })
        try {
          const res = await window.ipcRenderer.invoke(
            IPC_CHANNELS.tasks.recorder.scanDirectories,
            payload,
          )
          if (res.ok) {
            if (res.directories) {
              get().setDirectories(res.directories)
            }
            await get().refreshAssets()
            return res.scan ?? null
          }
          return null
        } finally {
          set({ scanning: false })
        }
      },
      refreshAssets: async overrideFilter => {
        const filter = overrideFilter ?? get().assetFilter
        const seq = ++assetFetchSeq
        try {
          const res = await window.ipcRenderer.invoke(
            IPC_CHANNELS.tasks.recorder.listAssets,
            filter,
          )
          if (seq < assetFetchSeq) {
            return get().assets
          }
          if (res.ok) {
            get().setAssets(res.assets, res.mediaBaseUrl, {
              tags: res.all_tags ?? [],
              platforms: res.all_platforms ?? [],
              totalBytes: res.total_bytes ?? 0,
              totalDurationSec: res.total_duration_sec ?? 0,
            })
            return res.assets
          }
        } catch {}
        return get().assets
      },
      pollOnce: async () => {
        if (activeMutations > 0 || pollInFlight) return null
        pollInFlight = true
        const capturedEpoch = mutationEpoch
        const seq = ++pollSeq
        try {
          const next = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.status, false)
          if (activeMutations > 0 || capturedEpoch !== mutationEpoch || seq < pollSeq) {
            return null
          }
          get().setStatus(next)
          const fp = assetFingerprint(next)
          const fingerprintChanged = fp !== lastAssetFingerprint
          const postProcessing = (next.data?.active_post_processes ?? 0) > 0
          if (next.serviceRunning && (fingerprintChanged || postProcessing)) {
            if (fingerprintChanged) {
              lastAssetFingerprint = fp
              void get().refreshDirectories()
            }
            void get().refreshAssets()
          }
          return next
        } catch {
          return null
        } finally {
          pollInFlight = false
        }
      },
      ensureReady: async () => {
        const current = get().status
        if (current?.supported === false) return current
        if (current?.serviceRunning && current.data) return current
        if (ensurePromise) return ensurePromise
        ensurePromise = (async () => {
          const epoch = get().beginMutation()
          try {
            const next = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.status, true)
            if (get().commitMutation(epoch, next) && next.serviceRunning) {
              lastAssetFingerprint = assetFingerprint(next)
              void get().refreshAssets()
              void get().refreshDirectories()
            }
            return next
          } catch {
            return null
          } finally {
            get().endMutation()
            ensurePromise = null
          }
        })()
        return ensurePromise
      },
      acquirePolling: () => {
        subscribers += 1
        if (subscribers === 1) {
          void runPollCycle(get)
        } else if (pollTimer === null && !pollInFlight) {
          scheduleNextPoll(get)
        }
      },
      releasePolling: () => {
        subscribers = Math.max(0, subscribers - 1)
        if (subscribers === 0) {
          stopTimer()
        }
      },
    }),
    {
      name: STORAGE_KEYS.RECORDER_UI,
      version: 2,
      migrate: (persisted, version) =>
        migrateRecorderUiState(persisted, version) as RecorderStoreState,
      partialize: state => ({
        activeTab: state.activeTab,
        monitorFilterTab: state.monitorFilterTab,
        addRoomQuality: state.addRoomQuality,
        assetViewMode: state.assetViewMode,
        assetGridSize: state.assetGridSize,
        collapsedDirs: state.collapsedDirs,
        playbackRate: state.playbackRate,
        logOnlyErrors: state.logOnlyErrors,
        logCategoryFilter: state.logCategoryFilter,
        settingsTab: state.settingsTab,
        selectedCookiePlatform: state.selectedCookiePlatform,
        assetFilter: durableAssetFilter(state.assetFilter),
      }),
    },
  ),
)
