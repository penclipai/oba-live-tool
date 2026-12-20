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
  getLocalAsset: async assetId => {
    const listed = await videoRecorderService.listAssets()
    const asset = (listed.assets ?? []).find(item => item.id === assetId)
    if (!asset) return null
    return {
      id: asset.id,
      title: asset.title,
      anchor_name: asset.anchor_name,
      platform: asset.platform,
      file_path: asset.file_path,
      file_name: asset.file_name,
      status: asset.status,
      size_bytes: asset.size_bytes,
      starred: asset.starred,
      tags: asset.tags ?? [],
      note: asset.note,
      file_exists: asset.file_exists,
    }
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
