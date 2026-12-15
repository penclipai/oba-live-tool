import { useEffect } from 'react'
import type { RecorderServiceStatus } from 'shared/electron-api'
import { useRecorderStore } from './useRecorderStore'

export type RecorderIndicatorState = 'idle' | 'monitoring' | 'recording'

function resolveRecorderIndicatorState(
  status: RecorderServiceStatus | null,
): RecorderIndicatorState {
  if (!status || !status.serviceRunning || !status.data) return 'idle'
  if (status.data.active_recordings > 0) return 'recording'
  if (status.data.monitor_running && status.data.tasks.some(t => t.monitor_enabled)) {
    return 'monitoring'
  }
  return 'idle'
}

export function useRecorderStatusIndicator(): RecorderIndicatorState {
  const status = useRecorderStore(state => state.status)
  const acquirePolling = useRecorderStore(state => state.acquirePolling)
  const releasePolling = useRecorderStore(state => state.releasePolling)

  useEffect(() => {
    acquirePolling()
    return () => releasePolling()
  }, [acquirePolling, releasePolling])

  return resolveRecorderIndicatorState(status)
}
