import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import windowManager from '../windowManager'
import { LanLibraryService } from './LanLibraryService'
import { videoRecorderService } from './VideoRecorderService'
import { videoRelayService } from './VideoRelayService'

export const lanLibraryService = new LanLibraryService({
  storePath: path.join(app.getPath('userData'), 'lan-peers.json'),
  clientName: os.hostname() || 'OBA 客户端',
  getLocalBaseUrl: () => {
    try {
      return videoRelayService.panelUrl
    } catch {
      return null
    }
  },
  listLocalDirectories: async () => {
    const listed = await videoRecorderService.listDirectories()
    return (listed.directories ?? []).map(item => ({ id: item.id, path: item.path }))
  },
  registerPulled: async payload => {
    try {
      await videoRelayService.requestSidecarJson('api/recorder/assets/register-pulled', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 30000,
      })
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '登记拉取素材失败。',
      }
    }
  },
  emitPeers: peers => {
    windowManager.send(IPC_CHANNELS.tasks.lanLibrary.peersUpdated, peers)
  },
  emitTransfer: job => {
    windowManager.send(IPC_CHANNELS.tasks.lanLibrary.transferProgress, job)
  },
})
