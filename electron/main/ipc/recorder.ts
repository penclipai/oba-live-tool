import { IPC_CHANNELS } from 'shared/ipcChannels'
import { videoRecorderService } from '#/services/VideoRecorderService'
import { typedIpcMainHandle } from '#/utils'

export function setupRecorderIpcHandlers() {
  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.status, (_, autoStart = false) => {
    return videoRecorderService.status(autoStart)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.setMonitor, (_, running) => {
    return videoRecorderService.setMonitor(running)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.stopAll, (_, options) => {
    return videoRecorderService.stopAll(options)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.addTasks, (_, items) => {
    return videoRecorderService.addTasks(items)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.updateTask, (_, id, patch) => {
    return videoRecorderService.updateTask(id, patch)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.deleteTask, (_, id) => {
    return videoRecorderService.deleteTask(id)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.controlTask, (_, id, action) => {
    return videoRecorderService.controlTask(id, action)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.updateSettings, (_, patch) => {
    return videoRecorderService.updateSettings(patch)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.selectSaveDir, () => {
    return videoRecorderService.selectSaveDir()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.openSaveDir, () => {
    return videoRecorderService.openSaveDir()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.updateCookies, (_, payload) => {
    return videoRecorderService.updateCookies(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.listAssets, (_, filter) => {
    return videoRecorderService.listAssets(filter)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.updateAsset, (_, id, patch) => {
    return videoRecorderService.updateAsset(id, patch)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.batchUpdateAssets, (_, ids, patch) => {
    return videoRecorderService.batchUpdateAssets(ids, patch)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.trimAsset, (_, payload) => {
    return videoRecorderService.trimAsset(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.concatAssets, (_, payload) => {
    return videoRecorderService.concatAssets(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.remuxAsset, (_, payload) => {
    return videoRecorderService.remuxAsset(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.remuxAssets, (_, payload) => {
    return videoRecorderService.remuxAssets(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.deleteAsset, (_, id, trashFile, permanent) => {
    return videoRecorderService.deleteAsset(id, trashFile, permanent)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.retryDeleteCommit, (_, payload) => {
    return videoRecorderService.retryDeleteCommit(payload)
  })

  typedIpcMainHandle(
    IPC_CHANNELS.tasks.recorder.batchDeleteAssets,
    (_, ids, trashFile, permanent) => {
      return videoRecorderService.batchDeleteAssets(ids, trashFile, permanent)
    },
  )

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.renameAsset, (_, payload) => {
    return videoRecorderService.renameAsset(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.moveAssets, (_, payload) => {
    return videoRecorderService.moveAssets(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.selectImportFiles, () => {
    return videoRecorderService.selectImportFiles()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.importAssets, (_, payload) => {
    return videoRecorderService.importAssets(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.regenerateThumbnail, (_, payload) => {
    return videoRecorderService.regenerateThumbnail(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.reprobeAsset, (_, id) => {
    return videoRecorderService.reprobeAsset(id)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.pruneMissingAssets, (_, directoryId) => {
    return videoRecorderService.pruneMissingAssets(directoryId)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.listDirectories, () => {
    return videoRecorderService.listDirectories()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.addDirectory, (_, payload) => {
    return videoRecorderService.addDirectory(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.updateDirectory, (_, id, name) => {
    return videoRecorderService.updateDirectory(id, name)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.removeDirectory, (_, id) => {
    return videoRecorderService.removeDirectory(id)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.scanDirectories, (_, payload) => {
    return videoRecorderService.scanDirectories(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.setRecordingDirectory, (_, directoryId) => {
    return videoRecorderService.setRecordingDirectory(directoryId)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.selectDirectory, () => {
    return videoRecorderService.selectDirectory()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.openDirectory, (_, dirPath) => {
    return videoRecorderService.openDirectory(dirPath)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.createSubfolder, (_, payload) => {
    return videoRecorderService.createSubfolder(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.renameSubfolder, (_, payload) => {
    return videoRecorderService.renameSubfolder(payload)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.deleteSubfolder, (_, folderPath, permanent) => {
    return videoRecorderService.deleteSubfolder(folderPath, permanent)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.getSubtitles, (_, id) => {
    return videoRecorderService.getSubtitles(id)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.revealAsset, (_, id) => {
    return videoRecorderService.revealAsset(id)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.openAsset, (_, id) => {
    return videoRecorderService.openAsset(id)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.getNotifyConfig, () => {
    return videoRecorderService.getNotifyConfig()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.updateNotifyConfig, (_, patch) => {
    return videoRecorderService.updateNotifyConfig(patch)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.testNotify, (_, override) => {
    return videoRecorderService.testNotify(override)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.getNotifyHistory, () => {
    return videoRecorderService.getNotifyHistory()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.retryNotify, (_, id) => {
    return videoRecorderService.retryNotify(id)
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.clearNotifyHistory, () => {
    return videoRecorderService.clearNotifyHistory()
  })

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.resetNotifyCircuit, () => {
    return videoRecorderService.resetNotifyCircuit()
  })
}
