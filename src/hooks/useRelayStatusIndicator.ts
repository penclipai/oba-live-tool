import { useEffect } from 'react'
import type { RelayServiceStatus } from 'shared/electron-api'
import { useRelayStore } from './useRelayStore'

export type RelayIndicatorState = 'idle' | 'listening' | 'active'

function resolveRelayIndicatorState(status: RelayServiceStatus | null): RelayIndicatorState {
  if (!status || status.state === 'unknown') return 'idle'
  const result = status.data?.result
  const hasRoomInfo = Boolean(result && (result.anchor_name || result.title || result.platform))
  const isActive = Boolean(
    status.serviceRunning &&
      status.data?.stream_enabled &&
      result?.ok &&
      result.is_live &&
      result.selected_url?.trim(),
  )

  if (isActive) return 'active'
  if (status.serviceRunning && hasRoomInfo) return 'listening'
  return 'idle'
}

export function useRelayStatusIndicator() {
  const status = useRelayStore(state => state.status)
  const acquirePolling = useRelayStore(state => state.acquirePolling)
  const releasePolling = useRelayStore(state => state.releasePolling)

  useEffect(() => {
    acquirePolling()
    return () => releasePolling()
  }, [acquirePolling, releasePolling])

  return resolveRelayIndicatorState(status)
}
