import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { resolveNextHistoryLabel } from '@/utils/relayHistoryLabel'
import { STORAGE_KEYS } from '@/utils/storage'

export interface RelayHistoryItem {
  url: string
  label?: string
  alias?: string
  platform?: string
  pinned?: boolean
  lastUsedAt: number
}

interface RelayHistoryStore {
  urls: RelayHistoryItem[]
  addUrl: (url: string, label?: string, platform?: string) => void
  removeUrl: (url: string) => void
  togglePin: (url: string) => void
  setAlias: (url: string, alias: string) => void
}

const MAX_RELAY_HISTORY = 20

function sortHistory(items: RelayHistoryItem[]) {
  return [...items].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    if (pinDiff !== 0) return pinDiff
    return b.lastUsedAt - a.lastUsedAt
  })
}

export const useRelayHistory = create<RelayHistoryStore>()(
  persist(
    set => ({
      urls: [],
      addUrl: (url, label, platform) => {
        const trimmedUrl = url.trim()
        if (!trimmedUrl) return

        set(state => {
          const existing = state.urls.find(item => item.url === trimmedUrl)
          const nextPlatform = platform?.trim() || existing?.platform
          const nextItem: RelayHistoryItem = {
            url: trimmedUrl,
            label: resolveNextHistoryLabel(label, existing?.label, nextPlatform, trimmedUrl),
            alias: existing?.alias,
            platform: nextPlatform,
            pinned: existing?.pinned,
            lastUsedAt: Date.now(),
          }
          const rest = state.urls.filter(item => item.url !== trimmedUrl)
          return {
            urls: sortHistory([nextItem, ...rest]).slice(0, MAX_RELAY_HISTORY),
          }
        })
      },
      removeUrl: url => {
        const trimmedUrl = url.trim()
        if (!trimmedUrl) return
        set(state => ({
          urls: state.urls.filter(item => item.url !== trimmedUrl),
        }))
      },
      togglePin: url => {
        const trimmedUrl = url.trim()
        if (!trimmedUrl) return
        set(state => ({
          urls: sortHistory(
            state.urls.map(item =>
              item.url === trimmedUrl ? { ...item, pinned: !item.pinned } : item,
            ),
          ),
        }))
      },
      setAlias: (url, alias) => {
        const trimmedUrl = url.trim()
        if (!trimmedUrl) return
        const trimmedAlias = alias.trim()
        set(state => ({
          urls: state.urls.map(item =>
            item.url === trimmedUrl ? { ...item, alias: trimmedAlias || undefined } : item,
          ),
        }))
      },
    }),
    {
      name: STORAGE_KEYS.RELAY_HISTORY,
      version: 1,
    },
  ),
)
