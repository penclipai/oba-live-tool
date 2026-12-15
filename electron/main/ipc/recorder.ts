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

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.stopAll, () => {
    return videoRecorderService.stopAll()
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

  typedIpcMainHandle(IPC_CHANNELS.tasks.recorder.deleteAsset, (_, id, trashFile) => {
    return videoRecorderService.deleteAsset(id, trashFile)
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
}
