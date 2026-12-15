import fs from 'node:fs'
import { dialog, Notification, shell } from 'electron'
import type {
  MediaAsset,
  RecorderAddTaskInput,
  RecorderAssetFilter,
  RecorderEventEntry,
  RecorderMutationResult,
  RecorderServiceStatus,
  RecorderSettings,
  RecorderSnapshot,
  RecorderUpdateTaskInput,
  SubtitleCue,
} from 'shared/electron-api'
import { videoRelayService } from './VideoRelayService'

const LONG_POST_PROCESS_TIMEOUT_MS = 180000

export class VideoRecorderService {
  private lastNotifiedEventSeq = 0
  private lastData: RecorderSnapshot | null = null

  private notifyEvents(snapshot: RecorderSnapshot) {
    if (!snapshot.settings.desktop_notifications) {
      const latestSeq = snapshot.events.at(-1)?.seq
      if (latestSeq && latestSeq > this.lastNotifiedEventSeq) {
        this.lastNotifiedEventSeq = latestSeq
      }
      return
    }
    const fresh: RecorderEventEntry[] = []
    for (const ev of snapshot.events) {
      if (ev.seq > this.lastNotifiedEventSeq) {
        fresh.push(ev)
        this.lastNotifiedEventSeq = ev.seq
      }
    }
    if (fresh.length === 0 || !Notification.isSupported()) return
    for (const ev of fresh.slice(-2)) {
      if (
        ev.kind === 'recording_started' ||
        ev.kind === 'recording_finished' ||
        ev.kind === 'disk_low' ||
        ev.kind === 'recording_error'
      ) {
        try {
          new Notification({ title: ev.title, body: ev.message }).show()
        } catch {}
      }
    }
  }

  private wrapStatus(
    relayState: Awaited<ReturnType<typeof videoRelayService.status>>,
    data?: RecorderSnapshot,
    error?: string,
  ): RecorderServiceStatus {
    if (data) {
      this.lastData = data
      this.notifyEvents(data)
    }
    return {
      supported: relayState.supported,
      serviceRunning: relayState.serviceRunning,
      resourceReady: relayState.resourceReady,
      mediaBaseUrl: relayState.panelUrl,
      state: relayState.state,
      ...(error ? { error } : relayState.error ? { error: relayState.error } : {}),
      ...(relayState.errorCode ? { errorCode: relayState.errorCode } : {}),
      ...(data
        ? { data }
        : this.lastData && relayState.serviceRunning
          ? { data: this.lastData }
          : {}),
    }
  }

  private async ensureRunning(): Promise<Awaited<
    ReturnType<typeof videoRelayService.start>
  > | null> {
    const running = await videoRelayService.start()
    if (!running.supported || !running.serviceRunning || running.state !== 'running') {
      return running
    }
    return null
  }

  async status(autoStart = false): Promise<RecorderServiceStatus> {
    const relayState = autoStart
      ? await videoRelayService.start()
      : await videoRelayService.status(false)
    if (!relayState.supported || !relayState.serviceRunning || relayState.state !== 'running') {
      return this.wrapStatus(relayState)
    }
    try {
      const snapshot = await videoRelayService.requestSidecarJson<RecorderSnapshot>(
        'api/recorder/status',
        { timeoutMs: 2500 },
      )
      return this.wrapStatus(relayState, snapshot)
    } catch (error) {
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '无法获取录制状态。',
      )
    }
  }

  async setMonitor(running: boolean): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure)
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        snapshot: RecorderSnapshot
      }>('api/recorder/monitor', {
        method: 'POST',
        body: JSON.stringify({ running }),
        timeoutMs: 10000,
      })
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(relayState, res.snapshot)
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '切换监控状态失败。',
      )
    }
  }

  async stopAll(): Promise<RecorderServiceStatus> {
    const relayState = await videoRelayService.status(false)
    if (!relayState.serviceRunning || relayState.state !== 'running') {
      return this.wrapStatus(relayState)
    }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        snapshot: RecorderSnapshot
      }>('api/recorder/stop-all', {
        method: 'POST',
        body: JSON.stringify({ shutdown: false }),
        timeoutMs: 10000,
      })
      return this.wrapStatus(relayState, res.snapshot)
    } catch (error) {
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '停止全部录制失败。',
      )
    }
  }

  async addTasks(
    items: RecorderAddTaskInput[],
  ): Promise<RecorderMutationResult<{ added: number; skipped: number }>> {
    const failure = await this.ensureRunning()
    if (failure) {
      return { ...this.wrapStatus(failure), added: 0, skipped: items.length }
    }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        added: number
        skipped: number
        snapshot: RecorderSnapshot
      }>('api/recorder/tasks/add', {
        method: 'POST',
        body: JSON.stringify({ items }),
        timeoutMs: 10000,
      })
      const relayState = await videoRelayService.status(false)
      return {
        ...this.wrapStatus(relayState, res.snapshot),
        added: res.added,
        skipped: res.skipped,
      }
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return {
        ...this.wrapStatus(
          relayState,
          undefined,
          error instanceof Error ? error.message : '添加录制房间失败。',
        ),
        added: 0,
        skipped: items.length,
      }
    }
  }

  async updateTask(id: string, patch: RecorderUpdateTaskInput): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure)
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        snapshot: RecorderSnapshot
      }>('api/recorder/tasks/update', {
        method: 'POST',
        body: JSON.stringify({ ...patch, id }),
        timeoutMs: 10000,
      })
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(relayState, res.snapshot)
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '更新房间设置失败。',
      )
    }
  }

  async deleteTask(id: string): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure)
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        snapshot: RecorderSnapshot
      }>('api/recorder/tasks/delete', {
        method: 'POST',
        body: JSON.stringify({ id }),
        timeoutMs: 10000,
      })
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(relayState, res.snapshot)
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '删除房间失败。',
      )
    }
  }

  async controlTask(id: string, action: 'start' | 'stop'): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure)
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        snapshot: RecorderSnapshot
      }>('api/recorder/tasks/control', {
        method: 'POST',
        body: JSON.stringify({ id, action }),
        timeoutMs: action === 'start' ? 45000 : 12000,
      })
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(relayState, res.snapshot)
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '控制录制任务失败。',
      )
    }
  }

  async updateSettings(patch: Partial<RecorderSettings>): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure)
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        snapshot: RecorderSnapshot
      }>('api/recorder/settings', {
        method: 'POST',
        body: JSON.stringify(patch),
        timeoutMs: 10000,
      })
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(relayState, res.snapshot)
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '保存录制设置失败。',
      )
    }
  }

  async selectSaveDir() {
    try {
      const result = await dialog.showOpenDialog({
        title: '选择录制保存目录',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: true, canceled: true }
      }
      return { ok: true, canceled: false, path: result.filePaths[0] }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '无法打开目录选择器。',
      }
    }
  }

  async openSaveDir() {
    const current = await this.status()
    const targetDir = current.data?.disk?.save_dir || current.data?.settings?.save_dir
    if (!targetDir) {
      return { ok: false, error: '录制保存目录尚未就绪，请先启动服务。' }
    }
    try {
      fs.mkdirSync(targetDir, { recursive: true })
      const err = await shell.openPath(targetDir)
      return err ? { ok: false, error: err } : { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '无法打开录制目录。',
      }
    }
  }

  async updateCookies(payload: { updates?: Record<string, string>; clear?: string[] }) {
    const failure = await this.ensureRunning()
    if (failure) {
      return { ok: false, error: failure.error ?? '录制服务未运行。' }
    }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        configured_platforms: string[]
        shared_cookies: Record<string, boolean>
      }>('api/recorder/cookies', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 10000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '更新平台 Cookie 失败。',
      }
    }
  }

  async listAssets(filter: RecorderAssetFilter = {}) {
    const relayState = await videoRelayService.status(false)
    if (!relayState.supported || !relayState.serviceRunning || relayState.state !== 'running') {
      return {
        ok: false,
        assets: [] as MediaAsset[],
        mediaBaseUrl: relayState.panelUrl,
        error: relayState.error,
      }
    }
    const params = new URLSearchParams()
    if (filter.room_id) params.set('room_id', filter.room_id)
    if (filter.platform) params.set('platform', filter.platform)
    if (filter.container) params.set('container', filter.container)
    if (typeof filter.starred === 'boolean') params.set('starred', String(filter.starred))
    if (filter.tag) params.set('tag', filter.tag)
    if (filter.q) params.set('q', filter.q)
    const query = params.toString()
    try {
      const res = await videoRelayService.requestSidecarJson<{ ok: boolean; assets: MediaAsset[] }>(
        `api/recorder/assets${query ? `?${query}` : ''}`,
        { timeoutMs: 5000 },
      )
      return { ok: true, assets: res.assets, mediaBaseUrl: relayState.panelUrl }
    } catch (error) {
      return {
        ok: false,
        assets: [] as MediaAsset[],
        mediaBaseUrl: relayState.panelUrl,
        error: error instanceof Error ? error.message : '读取素材列表失败。',
      }
    }
  }

  async updateAsset(
    id: string,
    patch: { title?: string; starred?: boolean; tags?: string[]; note?: string },
  ) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; asset: MediaAsset }>(
        'api/recorder/assets/update',
        {
          method: 'POST',
          body: JSON.stringify({ ...patch, id }),
          timeoutMs: 8000,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '更新素材信息失败。',
      }
    }
  }

  async batchUpdateAssets(ids: string[], patch: { starred?: boolean; add_tags?: string[] }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; assets: MediaAsset[] }>(
        'api/recorder/assets/batch-update',
        {
          method: 'POST',
          body: JSON.stringify({ ...patch, ids }),
          timeoutMs: 8000,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '批量更新素材失败。',
      }
    }
  }

  async trimAsset(payload: {
    id: string
    start_sec: number
    end_sec: number
    title?: string
    tags?: string[]
  }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; asset: MediaAsset }>(
        'api/recorder/assets/trim',
        {
          method: 'POST',
          body: JSON.stringify(payload),
          timeoutMs: LONG_POST_PROCESS_TIMEOUT_MS,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '无损截取片段失败。',
      }
    }
  }

  async concatAssets(payload: { ids: string[]; title?: string }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; asset: MediaAsset }>(
        'api/recorder/assets/concat',
        {
          method: 'POST',
          body: JSON.stringify(payload),
          timeoutMs: LONG_POST_PROCESS_TIMEOUT_MS,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '合并分段素材失败。',
      }
    }
  }

  async remuxAsset(payload: { id: string; reencode_h264?: boolean; delete_raw?: boolean }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; asset: MediaAsset }>(
        'api/recorder/assets/remux',
        {
          method: 'POST',
          body: JSON.stringify(payload),
          timeoutMs: LONG_POST_PROCESS_TIMEOUT_MS,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '转封装 MP4 失败。',
      }
    }
  }

  async deleteAsset(id: string, trashFile = true) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      const deleted = await videoRelayService.requestSidecarJson<{
        ok: boolean
        id: string
        file_paths?: string[]
      }>('api/recorder/assets/delete', {
        method: 'POST',
        body: JSON.stringify({ id, mode: 'record_only' }),
        timeoutMs: 10000,
      })
      if (trashFile && deleted.file_paths?.length) {
        for (const targetPath of deleted.file_paths) {
          if (fs.existsSync(targetPath)) {
            await shell.trashItem(targetPath)
          }
        }
      }
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '删除素材失败。',
      }
    }
  }

  async getSubtitles(id: string) {
    const relayState = await videoRelayService.status(false)
    if (!relayState.serviceRunning || relayState.state !== 'running') {
      return { ok: false, cues: [] as SubtitleCue[], error: relayState.error }
    }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; cues: SubtitleCue[] }>(
        `api/recorder/assets/${encodeURIComponent(id)}/subtitles`,
        { timeoutMs: 5000 },
      )
    } catch (error) {
      return {
        ok: false,
        cues: [] as SubtitleCue[],
        error: error instanceof Error ? error.message : '读取时间轴字幕失败。',
      }
    }
  }

  private async lookupRegisteredFilePath(id: string): Promise<string | null> {
    const listed = await this.listAssets()
    const match = listed.assets.find(item => item.id === id)
    if (!match || !match.file_path || !fs.existsSync(match.file_path)) {
      return null
    }
    return match.file_path
  }

  async revealAsset(id: string) {
    const filePath = await this.lookupRegisteredFilePath(id)
    if (!filePath) {
      return { ok: false, error: '找不到已登记的素材文件。' }
    }
    shell.showItemInFolder(filePath)
    return { ok: true }
  }

  async openAsset(id: string) {
    const filePath = await this.lookupRegisteredFilePath(id)
    if (!filePath) {
      return { ok: false, error: '找不到已登记的素材文件。' }
    }
    const err = await shell.openPath(filePath)
    return err ? { ok: false, error: err } : { ok: true }
  }
}

export const videoRecorderService = new VideoRecorderService()
