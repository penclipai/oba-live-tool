import { useCallback, useEffect, useState } from 'react'
import type {
  LanPeerPublic,
  LanRemoteAsset,
  LanRemoteDirectory,
  LanSharingConfigPublic,
  LanTransferJob,
} from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'

export function useLanLibrary(active: boolean) {
  const [peers, setPeers] = useState<LanPeerPublic[]>([])
  const [jobs, setJobs] = useState<LanTransferJob[]>([])
  const [config, setConfig] = useState<LanSharingConfigPublic | null>(null)

  const refreshPeers = useCallback(async () => {
    const listed = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.refreshPeers)
    setPeers(listed)
    return listed
  }, [])

  const refreshJobs = useCallback(async () => {
    const listed = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.listTransfers)
    setJobs(listed)
    return listed
  }, [])

  const refreshConfig = useCallback(async () => {
    const result = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.getSharingConfig)
    if (result.ok && result.config) setConfig(result.config)
    return result
  }, [])

  useEffect(() => {
    if (!active) return
    void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.listPeers).then(setPeers)
    void refreshJobs()
    void refreshConfig()
    const offPeers = window.ipcRenderer.on(IPC_CHANNELS.tasks.lanLibrary.peersUpdated, next => {
      setPeers(next)
    })
    const offJobs = window.ipcRenderer.on(IPC_CHANNELS.tasks.lanLibrary.transferProgress, job => {
      setJobs(current => {
        const index = current.findIndex(item => item.jobId === job.jobId)
        if (index < 0) return [...current, job]
        const next = current.slice()
        next[index] = job
        return next
      })
    })
    return () => {
      offPeers()
      offJobs()
    }
  }, [active, refreshConfig, refreshJobs])

  const loadPeerAssets = useCallback(async (peerId: string) => {
    return window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.getPeerAssets, peerId)
  }, [])

  return {
    peers,
    jobs,
    config,
    setJobs,
    refreshPeers,
    refreshJobs,
    refreshConfig,
    loadPeerAssets,
  }
}

export type LanPeerAssetsResult = {
  ok: boolean
  assets: LanRemoteAsset[]
  directories: LanRemoteDirectory[]
  can_manage?: boolean
  error?: string
}
