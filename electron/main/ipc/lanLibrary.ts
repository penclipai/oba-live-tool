import { IPC_CHANNELS } from 'shared/ipcChannels'
import { lanLibraryService } from '#/services/lanLibraryRuntime'
import { typedIpcMainHandle } from '#/utils'

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback
}

export function setupLanLibraryIpcHandlers() {
  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.listPeers, async () => {
    return lanLibraryService.listPeers()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.refreshPeers, () => {
    return lanLibraryService.refreshPeers()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.addManualPeer, async (_, host, port) => {
    try {
      const peer = await lanLibraryService.addManualPeer(host, port)
      return { ok: true, peer }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '添加局域网设备失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.pairPeer, async (_, peerId, pairingCode) => {
    try {
      const peer = await lanLibraryService.pairPeer(peerId, pairingCode)
      return { ok: true, peer }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '配对失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.unpairPeer, async (_, peerId) => {
    return lanLibraryService.unpairPeer(peerId)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.removePeer, async (_, peerId) => {
    return lanLibraryService.removePeer(peerId)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.getPeerAssets, async (_, peerId) => {
    try {
      const listed = await lanLibraryService.getPeerAssets(peerId)
      return { ok: true, ...listed }
    } catch (error) {
      return {
        ok: false,
        assets: [],
        directories: [],
        can_manage: false,
        error: errorMessage(error, '读取远程素材库失败。'),
      }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.pullAssets, async (_, payload) => {
    try {
      const jobs = await lanLibraryService.pullAssets(payload)
      return { ok: true, jobs }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '创建复制任务失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.pushAssets, async (_, payload) => {
    try {
      const jobs = await lanLibraryService.pushAssets(payload)
      return { ok: true, jobs }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '创建推送任务失败。') }
    }
  })

  typedIpcMainHandle(
    IPC_CHANNELS.tasks.lanLibrary.updatePeerAssetMetadata,
    async (_, peerId, assetId, patch) => {
      try {
        const asset = await lanLibraryService.updatePeerAssetMetadata(peerId, assetId, patch)
        return { ok: true, asset }
      } catch (error) {
        return { ok: false, error: errorMessage(error, '更新远程素材失败。') }
      }
    },
  )

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.deletePeerAsset, async (_, peerId, assetId) => {
    try {
      const result = await lanLibraryService.deletePeerAsset(peerId, assetId)
      return { ok: true, id: result.id }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '删除远程素材失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.listTransfers, async () => {
    return lanLibraryService.listTransfers()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.cancelTransfer, async (_, jobId) => {
    return lanLibraryService.cancelTransfer(jobId)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.retryTransfer, async (_, jobId) => {
    return lanLibraryService.retryTransfer(jobId)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.clearFinishedTransfers, async () => {
    return lanLibraryService.clearFinishedTransfers()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.getSharingConfig, async () => {
    try {
      const config = await lanLibraryService.getLocalSharingConfig()
      return { ok: true, config }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '读取局域网共享配置失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.updateSharingConfig, async (_, patch) => {
    try {
      const config = await lanLibraryService.updateLocalSharingConfig(patch)
      return { ok: true, config }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '保存局域网共享配置失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.rotatePairingCode, async () => {
    try {
      const config = await lanLibraryService.rotateLocalPairingCode()
      return { ok: true, config }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '刷新配对码失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.revokeClients, async (_, payload) => {
    try {
      const config = await lanLibraryService.revokeLocalClients(payload)
      return { ok: true, config }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '移除信任设备失败。') }
    }
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.lanLibrary.setClientPermission, async (_, payload) => {
    try {
      const config = await lanLibraryService.setLocalClientPermission(payload)
      return { ok: true, config }
    } catch (error) {
      return { ok: false, error: errorMessage(error, '更新设备权限失败。') }
    }
  })
}
