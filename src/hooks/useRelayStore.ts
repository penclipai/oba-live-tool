import type { RelayServiceStatus } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { create } from 'zustand'

const RELAY_STATUS_POLL_INTERVAL_MS = 3000

interface RelayStoreState {
  status: RelayServiceStatus | null
  allowFormHydrate: boolean
  logExpanded: boolean
  logOnlyErrors: boolean
  logShowHttp: boolean
  logAutoScroll: boolean
  setStatus: (status: RelayServiceStatus | null, allowFormHydrate?: boolean) => void
  setLogExpanded: (expanded: boolean) => void
  setLogOnlyErrors: (onlyErrors: boolean) => void
  setLogShowHttp: (showHttp: boolean) => void
  setLogAutoScroll: (autoScroll: boolean) => void
  notifyFormEdited: () => void
  beginMutation: () => number
  commitMutation: (epoch: number, status: RelayServiceStatus) => boolean
  endMutation: () => void
  pollOnce: () => Promise<RelayServiceStatus | null>
  acquirePolling: () => void
  releasePolling: () => void
}

let subscribers = 0
let timer: number | null = null
let mutationEpoch = 0
let activeMutations = 0
let editEpoch = 0
let pollSeq = 0

function stopTimer() {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
}

function ensureTimer(getState: () => RelayStoreState) {
  if (timer !== null || subscribers <= 0) return
  if (getState().status?.supported === false) return
  timer = window.setInterval(() => {
    void getState().pollOnce()
  }, RELAY_STATUS_POLL_INTERVAL_MS)
}

export const useRelayStore = create<RelayStoreState>((set, get) => ({
  status: null,
  allowFormHydrate: true,
  logExpanded: false,
  logOnlyErrors: false,
  logShowHttp: false,
  logAutoScroll: true,
  setStatus: (next, allowFormHydrate = false) => {
    set({ status: next, allowFormHydrate })
    if (next?.supported === false) {
      stopTimer()
    }
  },
  setLogExpanded: logExpanded => set({ logExpanded }),
  setLogOnlyErrors: logOnlyErrors => set({ logOnlyErrors }),
  setLogShowHttp: logShowHttp => set({ logShowHttp }),
  setLogAutoScroll: logAutoScroll => set({ logAutoScroll }),
  notifyFormEdited: () => {
    editEpoch += 1
  },
  beginMutation: () => {
    mutationEpoch += 1
    activeMutations += 1
    return mutationEpoch
  },
  commitMutation: (epoch, next) => {
    if (epoch !== mutationEpoch) return false
    get().setStatus(next, false)
    return true
  },
  endMutation: () => {
    activeMutations = Math.max(0, activeMutations - 1)
  },
  pollOnce: async () => {
    if (activeMutations > 0) return null
    const capturedEpoch = mutationEpoch
    const capturedEditEpoch = editEpoch
    const seq = ++pollSeq
    try {
      const next = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.relay.status, false)
      if (activeMutations > 0 || capturedEpoch !== mutationEpoch || seq < pollSeq) {
        return null
      }
      get().setStatus(next, capturedEditEpoch === editEpoch)
      return next
    } catch {
      return null
    }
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
