import type { MediaAsset, RecorderAssetFilter, RecorderServiceStatus } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { create } from 'zustand'

const RECORDER_POLL_INTERVAL_MS = 2500

interface RecorderStoreState {
  status: RecorderServiceStatus | null
  assets: MediaAsset[]
  mediaBaseUrl: string
  assetFilter: RecorderAssetFilter
  setStatus: (status: RecorderServiceStatus | null) => void
  setAssets: (assets: MediaAsset[], mediaBaseUrl?: string) => void
  setAssetFilter: (filter: RecorderAssetFilter) => void
  beginMutation: () => number
  commitMutation: (epoch: number, status: RecorderServiceStatus) => boolean
  endMutation: () => void
  ensureReady: () => Promise<RecorderServiceStatus | null>
  pollOnce: () => Promise<RecorderServiceStatus | null>
  refreshAssets: (overrideFilter?: RecorderAssetFilter) => Promise<MediaAsset[]>
  acquirePolling: () => void
  releasePolling: () => void
}

let subscribers = 0
let timer: number | null = null
let mutationEpoch = 0
let activeMutations = 0
let pollSeq = 0
let lastAssetFingerprint = ''
let ensurePromise: Promise<RecorderServiceStatus | null> | null = null

function stopTimer() {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
}

function ensureTimer(getState: () => RecorderStoreState) {
  if (timer !== null || subscribers <= 0) return
  if (getState().status?.supported === false) return
  timer = window.setInterval(() => {
    void getState().pollOnce()
  }, RECORDER_POLL_INTERVAL_MS)
}

function assetFingerprint(status: RecorderServiceStatus | null): string {
  const data = status?.data
  if (!data) return ''
  return `${data.asset_count}:${data.active_post_processes}:${data.active_recordings}`
}

export const useRecorderStore = create<RecorderStoreState>((set, get) => ({
  status: null,
  assets: [],
  mediaBaseUrl: 'http://127.0.0.1:5000/',
  assetFilter: {},
  setStatus: next => {
    set(state => ({
      status: next,
      mediaBaseUrl: next?.mediaBaseUrl || state.mediaBaseUrl,
    }))
    if (next?.supported === false) {
      stopTimer()
    }
  },
  setAssets: (assets, mediaBaseUrl) => {
    set(state => ({
      assets,
      mediaBaseUrl: mediaBaseUrl || state.mediaBaseUrl,
    }))
  },
  setAssetFilter: filter => {
    set({ assetFilter: filter })
    void get().refreshAssets(filter)
  },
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
  refreshAssets: async overrideFilter => {
    const filter = overrideFilter ?? get().assetFilter
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.listAssets, filter)
      if (res.ok) {
        get().setAssets(res.assets, res.mediaBaseUrl)
        return res.assets
      }
    } catch {}
    return get().assets
  },
  pollOnce: async () => {
    if (activeMutations > 0) return null
    const capturedEpoch = mutationEpoch
    const seq = ++pollSeq
    try {
      const next = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.status, false)
      if (activeMutations > 0 || capturedEpoch !== mutationEpoch || seq < pollSeq) {
        return null
      }
      get().setStatus(next)
      const fp = assetFingerprint(next)
      if (next.serviceRunning && fp !== lastAssetFingerprint) {
        lastAssetFingerprint = fp
        void get().refreshAssets()
      }
      return next
    } catch {
      return null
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
      void get().pollOnce()
    }
    ensureTimer(get)
  },
  releasePolling: () => {
    subscribers = Math.max(0, subscribers - 1)
    if (subscribers === 0) {
      stopTimer()
    }
  },
}))
