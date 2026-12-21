import fs from 'node:fs'
import path from 'node:path'
import { dialog, Notification, shell } from 'electron'
import type {
  AssetDirectoryInfo,
  AssetScanSummary,
  MediaAsset,
  PreservedDirectoryInfo,
  PushHistoryEntry,
  PushPlusConfig,
  PushPlusSummary,
  PushPlusUpdateConfigInput,
  RecorderAddTaskInput,
  RecorderAssetFilter,
  RecorderEventEntry,
  RecorderMutationResult,
  RecorderServiceStatus,
  RecorderSettings,
  RecorderSnapshot,
  RecorderUpdateTaskInput,
  RemuxBatchResult,
  RemuxSkipReason,
  SubtitleCue,
  UnmanagedAssetsInfo,
} from 'shared/electron-api'
import { videoRelayService } from './VideoRelayService'

const LONG_POST_PROCESS_TIMEOUT_MS = 180000

function trashErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function isWindowsRecycleUnavailable(error: unknown) {
  const message = trashErrorMessage(error)
  return /Failed to perform delete operation|Operation was aborted|Failed to enqueue DeleteItem/i.test(
    message,
  )
}

async function permanentlyRemovePath(targetPath: string) {
  const stats = await fs.promises.lstat(targetPath)
  if (stats.isDirectory()) {
    await fs.promises.rm(targetPath, { recursive: true, force: true })
    return
  }
  await fs.promises.unlink(targetPath)
}

export class VideoRecorderService {
  private lastInstanceId: string | null = null
  private lastNotifiedEventSeq = 0
  private lastData: RecorderSnapshot | null = null
  private lastUpdatedAt = 0
  private deleteRenewIntervalMs = 20000

  private notifyEvents(snapshot: RecorderSnapshot) {
    if (
      snapshot.instance_id &&
      this.lastInstanceId &&
      snapshot.instance_id !== this.lastInstanceId
    ) {
      this.lastNotifiedEventSeq = 0
    }
    if (snapshot.instance_id) {
      this.lastInstanceId = snapshot.instance_id
    }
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
    const critical = fresh.filter(ev => ev.kind === 'disk_low' || ev.kind === 'recording_error')
    const routine = fresh.filter(
      ev => ev.kind === 'recording_started' || ev.kind === 'recording_finished',
    )
    for (const ev of critical) {
      try {
        new Notification({ title: ev.title, body: ev.message }).show()
      } catch {}
    }
    if (routine.length <= 2) {
      for (const ev of routine) {
        try {
          new Notification({ title: ev.title, body: ev.message }).show()
        } catch {}
      }
    } else {
      const startedCount = routine.filter(ev => ev.kind === 'recording_started').length
      const finishedCount = routine.filter(ev => ev.kind === 'recording_finished').length
      const summaryParts: string[] = []
      if (startedCount > 0) summaryParts.push(`${startedCount} 个开始录制`)
      if (finishedCount > 0) summaryParts.push(`${finishedCount} 个录制完成`)
      const latestMsg = routine.at(-1)?.message ?? ''
      try {
        new Notification({
          title: '录制状态更新',
          body: `${summaryParts.join('，')}${latestMsg ? ` · ${latestMsg}` : ''}`,
        }).show()
      } catch {}
    }
  }

  private wrapStatus(
    relayState: Awaited<ReturnType<typeof videoRelayService.status>>,
    data?: RecorderSnapshot,
    error?: string,
    options?: Partial<RecorderServiceStatus>,
  ): RecorderServiceStatus {
    if (data) {
      if (data.instance_id && this.lastInstanceId && data.instance_id !== this.lastInstanceId) {
        this.lastData = null
        this.lastNotifiedEventSeq = 0
      }
      this.lastData = data
      this.lastUpdatedAt = Date.now()
      this.notifyEvents(data)
    }
    const effectiveError = error ?? relayState.error
    const isOk =
      options?.ok ??
      (!effectiveError &&
        relayState.serviceRunning &&
        relayState.state === 'running' &&
        Boolean(data))
    const isStale = options?.stale ?? (!data && Boolean(this.lastData) && relayState.serviceRunning)
    return {
      ok: isOk,
      ...(isStale ? { stale: true } : {}),
      ...(this.lastUpdatedAt ? { lastUpdatedAt: this.lastUpdatedAt } : {}),
      ...(options?.stopped !== undefined ? { stopped: options.stopped } : {}),
      ...(options?.settingsSaved !== undefined ? { settingsSaved: options.settingsSaved } : {}),
      ...(options?.configSaveError ? { configSaveError: options.configSaveError } : {}),
      ...(options?.warning ? { warning: options.warning } : {}),
      ...(options?.actionStatus ? { actionStatus: options.actionStatus } : {}),
      ...(options?.actionMessage ? { actionMessage: options.actionMessage } : {}),
      ...(options?.autoRecordRemaining !== undefined
        ? { autoRecordRemaining: options.autoRecordRemaining }
        : {}),
      supported: relayState.supported,
      serviceRunning: relayState.serviceRunning,
      resourceReady: relayState.resourceReady,
      mediaBaseUrl: relayState.panelUrl,
      state: relayState.state,
      ...(effectiveError ? { error: effectiveError } : {}),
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

  async autoStartIfConfigured(): Promise<boolean> {
    if (!videoRelayService.supported) return false
    if (!videoRelayService.hasConfiguredRecorderWatchers()) return false
    try {
      await videoRelayService.start()
      return true
    } catch {
      return false
    }
  }

  async status(autoStart = false): Promise<RecorderServiceStatus> {
    const relayState = autoStart
      ? await videoRelayService.start()
      : await videoRelayService.status(false)
    if (!relayState.supported || !relayState.serviceRunning || relayState.state !== 'running') {
      return this.wrapStatus(relayState, undefined, relayState.error, { ok: false })
    }
    try {
      const snapshot = await videoRelayService.requestSidecarJson<RecorderSnapshot>(
        'api/recorder/status',
        { timeoutMs: 2500 },
      )
      return this.wrapStatus(relayState, snapshot, undefined, { ok: true, stale: false })
    } catch (error) {
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '无法获取录制状态。',
        { ok: false, stale: Boolean(this.lastData) },
      )
    }
  }

  async setMonitor(running: boolean): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure, undefined, failure.error, { ok: false })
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
      return this.wrapStatus(relayState, res.snapshot, undefined, { ok: true, stale: false })
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '切换监控状态失败。',
        { ok: false },
      )
    }
  }

  async stopAll(options?: { pauseMonitors?: boolean }): Promise<RecorderServiceStatus> {
    const relayState = await videoRelayService.status(false)
    if (!relayState.serviceRunning || relayState.state !== 'running') {
      return this.wrapStatus(relayState, undefined, relayState.error ?? '录制服务未运行。', {
        ok: false,
      })
    }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        stopped?: boolean
        active_recordings?: number
        remaining_task_ids?: string[]
        settings_saved?: boolean
        config_save_error?: string
        warning?: string
        auto_record_remaining?: number
        error?: string
        snapshot: RecorderSnapshot
      }>('api/recorder/stop-all', {
        method: 'POST',
        body: JSON.stringify({
          shutdown: false,
          pause_monitors: Boolean(options?.pauseMonitors),
        }),
        timeoutMs: 10000,
      })
      const remaining = res.active_recordings ?? res.snapshot?.active_recordings ?? 0
      const succeeded = res.ok !== false && remaining === 0
      return this.wrapStatus(
        relayState,
        res.snapshot,
        succeeded ? undefined : (res.error ?? `仍有 ${remaining} 个录制任务未停止。`),
        {
          ok: succeeded,
          stale: false,
          stopped: res.stopped ?? succeeded,
          settingsSaved: res.settings_saved,
          configSaveError: res.config_save_error,
          warning: res.warning,
          autoRecordRemaining: res.auto_record_remaining,
        },
      )
    } catch (error) {
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '停止全部录制失败。',
        { ok: false },
      )
    }
  }

  async addTasks(
    items: RecorderAddTaskInput[],
  ): Promise<RecorderMutationResult<{ added: number; skipped: number }>> {
    const failure = await this.ensureRunning()
    if (failure) {
      return {
        ...this.wrapStatus(failure, undefined, failure.error, { ok: false }),
        added: 0,
        skipped: items.length,
      }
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
        ...this.wrapStatus(relayState, res.snapshot, undefined, { ok: true, stale: false }),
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
          { ok: false },
        ),
        added: 0,
        skipped: items.length,
      }
    }
  }

  async updateTask(id: string, patch: RecorderUpdateTaskInput): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure, undefined, failure.error, { ok: false })
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        stopped?: boolean
        settings_saved?: boolean
        config_save_error?: string
        warning?: string
        error?: string
        snapshot: RecorderSnapshot
      }>('api/recorder/tasks/update', {
        method: 'POST',
        body: JSON.stringify({ ...patch, id }),
        timeoutMs: 10000,
      })
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(relayState, res.snapshot, res.error, {
        ok: res.ok !== false,
        stale: false,
        stopped: res.stopped,
        settingsSaved: res.settings_saved,
        configSaveError: res.config_save_error,
        warning: res.warning,
      })
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '更新房间设置失败。',
        { ok: false },
      )
    }
  }

  async deleteTask(id: string): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure, undefined, failure.error, { ok: false })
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
      return this.wrapStatus(relayState, res.snapshot, undefined, { ok: true, stale: false })
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '删除房间失败。',
        { ok: false },
      )
    }
  }

  async controlTask(id: string, action: 'start' | 'stop'): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure, undefined, failure.error, { ok: false })
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        stopped?: boolean
        settings_saved?: boolean
        config_save_error?: string
        warning?: string
        started?: boolean
        action_status?: string
        action_message?: string
        error?: string
        snapshot: RecorderSnapshot
      }>('api/recorder/tasks/control', {
        method: 'POST',
        body: JSON.stringify({ id, action }),
        timeoutMs: action === 'start' ? 45000 : 12000,
      })
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(relayState, res.snapshot, res.error, {
        ok: res.ok !== false,
        stale: false,
        stopped: res.stopped,
        settingsSaved: res.settings_saved,
        configSaveError: res.config_save_error,
        warning: res.warning,
        actionStatus: res.action_status,
        actionMessage: res.action_message,
      })
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '控制录制任务失败。',
        { ok: false },
      )
    }
  }

  async updateSettings(patch: Partial<RecorderSettings>): Promise<RecorderServiceStatus> {
    const failure = await this.ensureRunning()
    if (failure) return this.wrapStatus(failure, undefined, failure.error, { ok: false })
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
      return this.wrapStatus(relayState, res.snapshot, undefined, { ok: true, stale: false })
    } catch (error) {
      const relayState = await videoRelayService.status(false)
      return this.wrapStatus(
        relayState,
        undefined,
        error instanceof Error ? error.message : '保存录制设置失败。',
        { ok: false },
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
    if (filter.directory_id) params.set('directory_id', filter.directory_id)
    if (filter.folder_path) params.set('folder_path', filter.folder_path)
    if (typeof filter.recursive === 'boolean') params.set('recursive', String(filter.recursive))
    if (filter.platform) params.set('platform', filter.platform)
    if (filter.container) params.set('container', filter.container)
    if (typeof filter.starred === 'boolean') params.set('starred', String(filter.starred))
    if (filter.tag) params.set('tag', filter.tag)
    if (filter.source) params.set('source', filter.source)
    if (typeof filter.missing === 'boolean') params.set('missing', String(filter.missing))
    let createdAfter =
      typeof filter.created_after === 'number' &&
      Number.isFinite(filter.created_after) &&
      filter.created_after > 0
        ? filter.created_after
        : undefined
    if (createdAfter === undefined && filter.date_range) {
      const now = new Date()
      if (filter.date_range === 'today') {
        const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
        createdAfter = startOfDay / 1000
      } else if (filter.date_range === '7d') {
        createdAfter = now.getTime() / 1000 - 7 * 86400
      } else if (filter.date_range === '30d') {
        createdAfter = now.getTime() / 1000 - 30 * 86400
      }
    }
    if (createdAfter !== undefined) params.set('created_after', String(createdAfter))
    if (filter.sort) params.set('sort', filter.sort)
    if (filter.q) params.set('q', filter.q)
    const query = params.toString()
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        assets: MediaAsset[]
        all_tags?: string[]
        all_platforms?: string[]
        total_bytes?: number
        total_duration_sec?: number
      }>(`api/recorder/assets${query ? `?${query}` : ''}`, { timeoutMs: 5000 })
      return {
        ok: true,
        assets: res.assets,
        all_tags: res.all_tags ?? [],
        all_platforms: res.all_platforms ?? [],
        total_bytes: res.total_bytes ?? 0,
        total_duration_sec: res.total_duration_sec ?? 0,
        mediaBaseUrl: relayState.panelUrl,
      }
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

  async batchUpdateAssets(
    ids: string[],
    patch: { starred?: boolean; add_tags?: string[]; remove_tags?: string[] },
  ) {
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

  async remuxAssets(payload: {
    ids: string[]
    reencode_h264?: boolean
    delete_raw?: boolean
  }): Promise<RemuxBatchResult> {
    const failure = await this.ensureRunning()
    if (failure) {
      return {
        ok: false,
        queuedIds: [],
        alreadyQueuedIds: [],
        skipped: [],
        error: failure.error ?? '录制服务未运行。',
      }
    }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok?: boolean
        queued_ids?: string[]
        already_queued_ids?: string[]
        skipped?: Array<{ id: string; reason: RemuxSkipReason }>
        error?: string
      }>('api/recorder/assets/remux-batch', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 15000,
      })
      return {
        ok: res.ok !== false,
        queuedIds: Array.isArray(res.queued_ids) ? res.queued_ids : [],
        alreadyQueuedIds: Array.isArray(res.already_queued_ids) ? res.already_queued_ids : [],
        skipped: Array.isArray(res.skipped) ? res.skipped : [],
        ...(res.error ? { error: res.error } : {}),
      }
    } catch (error) {
      return {
        ok: false,
        queuedIds: [],
        alreadyQueuedIds: [],
        skipped: [],
        error: error instanceof Error ? error.message : '提交 MP4 转换队列失败。',
      }
    }
  }

  async deleteAsset(id: string, trashFile = true, permanent = false) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      if (!trashFile) {
        await videoRelayService.requestSidecarJson<{
          ok: boolean
          id: string
          file_paths?: string[]
        }>('api/recorder/assets/delete', {
          method: 'POST',
          body: JSON.stringify({ id, mode: 'index_only' }),
          timeoutMs: 10000,
        })
        return { ok: true }
      }

      const prepRes = await videoRelayService.requestSidecarJson<{
        ok: boolean
        id: string
        lease_id?: string
        file_paths?: string[]
      }>('api/recorder/assets/delete', {
        method: 'POST',
        body: JSON.stringify({ id, phase: 'prepare' }),
        timeoutMs: 10000,
      })
      const leaseId = prepRes.lease_id ?? ''
      const filesToTrash = (prepRes.file_paths ?? []).filter(targetPath =>
        fs.existsSync(targetPath),
      )
      if (filesToTrash.length > 0 && leaseId) {
        try {
          await videoRelayService.requestSidecarJson('api/recorder/assets/delete', {
            method: 'POST',
            body: JSON.stringify({ id, phase: 'trashing', lease_id: leaseId }),
            timeoutMs: 5000,
          })
        } catch (trashingErr) {
          await videoRelayService
            .requestSidecarJson('api/recorder/assets/delete', {
              method: 'POST',
              body: JSON.stringify({ id, phase: 'abort', lease_id: leaseId }),
              timeoutMs: 5000,
            })
            .catch(() => {})
          return {
            ok: false,
            partial: false,
            error:
              trashingErr instanceof Error
                ? trashingErr.message
                : '无法锁定删除租约，已中止移至回收站。',
          }
        }
      }

      const trashedPaths: string[] = []
      const failedFiles: Array<{ path: string; error: string }> = []
      let leaseLostError = ''
      let stopRenew = false
      const renewTimer =
        leaseId !== '' && filesToTrash.length > 0
          ? setInterval(() => {
              if (stopRenew || leaseLostError) return
              void videoRelayService
                .requestSidecarJson('api/recorder/assets/delete', {
                  method: 'POST',
                  body: JSON.stringify({ id, phase: 'renew', lease_id: leaseId }),
                  timeoutMs: 5000,
                })
                .catch(err => {
                  leaseLostError = err instanceof Error ? err.message : '删除租约续期失败'
                  stopRenew = true
                })
            }, this.deleteRenewIntervalMs)
          : null
      renewTimer?.unref?.()

      try {
        for (let i = 0; i < filesToTrash.length; i += 1) {
          if (leaseLostError) {
            for (const remainingPath of filesToTrash.slice(i)) {
              failedFiles.push({
                path: remainingPath,
                error: `删除租约已失效，已停止后续回收操作：${leaseLostError}`,
              })
            }
            break
          }
          const targetPath = filesToTrash[i]
          try {
            if (permanent) {
              await permanentlyRemovePath(targetPath)
            } else {
              await shell.trashItem(targetPath)
            }
            trashedPaths.push(targetPath)
          } catch (trashErr) {
            failedFiles.push({
              path: targetPath,
              error: trashErrorMessage(trashErr),
            })
          }
        }
      } finally {
        stopRenew = true
        if (renewTimer) clearInterval(renewTimer)
      }

      if (failedFiles.length > 0 && trashedPaths.length === 0) {
        if (leaseId) {
          await videoRelayService
            .requestSidecarJson('api/recorder/assets/delete', {
              method: 'POST',
              body: JSON.stringify({ id, phase: 'abort', lease_id: leaseId }),
              timeoutMs: 5000,
            })
            .catch(() => {})
        }
        const recycleUnavailable =
          !permanent && failedFiles.some(item => isWindowsRecycleUnavailable(item.error))
        return {
          ok: false,
          partial: false,
          recycleUnavailable,
          error: recycleUnavailable
            ? 'Windows 回收站无法接收该文件，常见原因是录像超过回收站容量或该磁盘未启用回收站。文件仍保留在原位置，可改为永久删除。'
            : `移至回收站失败，素材索引已保留：${failedFiles[0].error}`,
        }
      }

      const commitBody = JSON.stringify({
        id,
        phase: 'commit',
        mode: 'record_only',
        lease_id: leaseId,
        trashed_paths: trashedPaths,
        failed_paths: failedFiles.map(item => item.path),
      })
      let commitRes: {
        ok?: boolean
        partial?: boolean
        trashed_paths?: string[]
        failed_paths?: string[]
      } | null = null
      try {
        commitRes = await videoRelayService.requestSidecarJson('api/recorder/assets/delete', {
          method: 'POST',
          body: commitBody,
          timeoutMs: 10000,
        })
      } catch (commitErr) {
        const msg = commitErr instanceof Error ? commitErr.message : String(commitErr)
        if (/超时|timeout|保存素材索引失败|index_save_failed|HTTP 500/i.test(msg)) {
          try {
            commitRes = await videoRelayService.requestSidecarJson('api/recorder/assets/delete', {
              method: 'POST',
              body: commitBody,
              timeoutMs: 10000,
            })
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
            return {
              ok: false,
              commitPending: true,
              leaseId,
              trashedPaths,
              failedFiles,
              error: `文件已移至回收站，但索引提交失败（可重试或重启后自动对账）：${retryMsg}`,
            }
          }
        } else {
          return {
            ok: false,
            commitPending: Boolean(leaseId && trashedPaths.length > 0),
            leaseId: leaseId || undefined,
            trashedPaths,
            failedFiles,
            error: msg,
          }
        }
      }

      if (failedFiles.length > 0 || commitRes?.partial) {
        const recycleUnavailable =
          !permanent && failedFiles.some(item => isWindowsRecycleUnavailable(item.error))
        return {
          ok: false,
          partial: true,
          recycleUnavailable,
          trashedPaths,
          failedFiles,
          error: recycleUnavailable
            ? '部分文件已处理，但仍有文件无法进入 Windows 回收站。可改为永久删除剩余文件。'
            : `部分文件已移至回收站，但仍有文件因占用删除失败（可从回收站还原或解除占用后重试）：${failedFiles[0]?.error ?? ''}`,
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

  async retryDeleteCommit(payload: {
    id: string
    leaseId: string
    trashedPaths: string[]
    failedPaths?: string[]
  }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      const commitRes = await videoRelayService.requestSidecarJson<{
        ok?: boolean
        partial?: boolean
      }>('api/recorder/assets/delete', {
        method: 'POST',
        body: JSON.stringify({
          id: payload.id,
          phase: 'commit',
          mode: 'record_only',
          lease_id: payload.leaseId,
          trashed_paths: payload.trashedPaths,
          failed_paths: payload.failedPaths ?? [],
        }),
        timeoutMs: 10000,
      })
      if (commitRes?.partial) {
        return {
          ok: false,
          partial: true,
          error: '部分文件已移至回收站，但仍有伴随文件因占用未移除。',
        }
      }
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        commitPending: true,
        leaseId: payload.leaseId,
        error: error instanceof Error ? error.message : '重试提交删除索引失败。',
      }
    }
  }

  async batchDeleteAssets(ids: string[], trashFile = true, permanent = false) {
    const failure = await this.ensureRunning()
    if (failure) {
      return {
        ok: false,
        deletedIds: [] as string[],
        failed: [] as Array<{ id: string; error: string }>,
        error: failure.error ?? '录制服务未运行。',
      }
    }
    const deletedIds: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    let recycleUnavailable = false
    for (const id of ids) {
      const res = await this.deleteAsset(id, trashFile, permanent)
      if (res.ok) {
        deletedIds.push(id)
      } else {
        failed.push({ id, error: res.error || '删除失败' })
        if (res.recycleUnavailable) recycleUnavailable = true
      }
    }
    return { ok: true, deletedIds, failed, recycleUnavailable }
  }

  async renameAsset(payload: { id: string; new_name: string; sync_title?: boolean }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; asset: MediaAsset }>(
        'api/recorder/assets/rename',
        {
          method: 'POST',
          body: JSON.stringify(payload),
          timeoutMs: 15000,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '重命名素材失败。',
      }
    }
  }

  async moveAssets(payload: { ids: string[]; target_dir: string }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        moved: MediaAsset[]
        skipped: Array<{ id: string; reason: string }>
        directories: AssetDirectoryInfo[]
      }>('api/recorder/assets/move', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: LONG_POST_PROCESS_TIMEOUT_MS,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '移动素材失败。',
      }
    }
  }

  async selectImportFiles() {
    try {
      const result = await dialog.showOpenDialog({
        title: '选择要导入的本地音视频文件',
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: '音视频素材',
            extensions: ['mp4', 'ts', 'flv', 'mkv', 'mov', 'webm', 'mp3', 'm4a'],
          },
        ],
      })
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: true, canceled: true, paths: [] as string[] }
      }
      return { ok: true, canceled: false, paths: result.filePaths }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '无法打开文件选择器。',
      }
    }
  }

  async importAssets(payload: { files: string[]; target_dir?: string }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        imported: MediaAsset[]
        skipped: number
        directories: AssetDirectoryInfo[]
      }>('api/recorder/assets/import', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: LONG_POST_PROCESS_TIMEOUT_MS,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '导入本地素材失败。',
      }
    }
  }

  async regenerateThumbnail(payload: { id: string; seek_sec?: number }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; asset: MediaAsset }>(
        'api/recorder/assets/thumbnail',
        {
          method: 'POST',
          body: JSON.stringify(payload),
          timeoutMs: 30000,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '生成封面失败。',
      }
    }
  }

  async reprobeAsset(id: string) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{ ok: boolean; asset: MediaAsset }>(
        'api/recorder/assets/reprobe',
        {
          method: 'POST',
          body: JSON.stringify({ id }),
          timeoutMs: 30000,
        },
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '重新检测素材失败。',
      }
    }
  }

  async pruneMissingAssets(directory_id = '') {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        removed: number
        directories: AssetDirectoryInfo[]
      }>('api/recorder/assets/prune-missing', {
        method: 'POST',
        body: JSON.stringify({ directory_id }),
        timeoutMs: 15000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '清理失效记录失败。',
      }
    }
  }

  async listDirectories() {
    const relayState = await videoRelayService.status(false)
    if (!relayState.supported || !relayState.serviceRunning || relayState.state !== 'running') {
      return {
        ok: false,
        directories: [] as AssetDirectoryInfo[],
        error: relayState.error,
      }
    }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        directories: AssetDirectoryInfo[]
        unmanaged_assets?: UnmanagedAssetsInfo
        error?: string
      }>('api/recorder/directories', { timeoutMs: 5000 })
    } catch (error) {
      return {
        ok: false,
        directories: [] as AssetDirectoryInfo[],
        error: error instanceof Error ? error.message : '读取素材目录失败。',
      }
    }
  }

  async selectDirectory() {
    try {
      const result = await dialog.showOpenDialog({
        title: '选择要加入素材库的目录',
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

  async addDirectory(payload: { path: string; name?: string; auto_scan?: boolean }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        directory: AssetDirectoryInfo
        directories: AssetDirectoryInfo[]
        scan: AssetScanSummary | null
      }>('api/recorder/directories/add', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: LONG_POST_PROCESS_TIMEOUT_MS,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '添加素材目录失败。',
      }
    }
  }

  async updateDirectory(id: string, name: string) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        directory: AssetDirectoryInfo
        directories: AssetDirectoryInfo[]
      }>('api/recorder/directories/update', {
        method: 'POST',
        body: JSON.stringify({ id, name }),
        timeoutMs: 10000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '更新目录名称失败。',
      }
    }
  }

  async removeDirectory(id: string) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        id: string
        removed_assets: number
        directories: AssetDirectoryInfo[]
      }>('api/recorder/directories/remove', {
        method: 'POST',
        body: JSON.stringify({ id }),
        timeoutMs: 15000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '移出素材目录失败。',
      }
    }
  }

  async setRecordingDirectory(directoryId: string) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        snapshot: RecorderSnapshot
        directories: AssetDirectoryInfo[]
        preserved_directory?: PreservedDirectoryInfo | null
        unmanaged_assets?: UnmanagedAssetsInfo
      }>('api/recorder/directories/set-recording', {
        method: 'POST',
        body: JSON.stringify({ directory_id: directoryId }),
        timeoutMs: 15000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '切换录制目录失败。',
      }
    }
  }

  async scanDirectories(
    payload: { directory_id?: string; folder_path?: string; prune_missing?: boolean } = {},
  ) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        scan: AssetScanSummary
        directories: AssetDirectoryInfo[]
      }>('api/recorder/directories/scan', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: LONG_POST_PROCESS_TIMEOUT_MS,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '刷新素材目录失败。',
      }
    }
  }

  private static isSameOrChildPath(targetPath: string, rootPath: string): boolean {
    const normTarget = path.resolve(targetPath).toLowerCase()
    const normRoot = path.resolve(rootPath).toLowerCase()
    if (normTarget === normRoot) return true
    const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
    return normTarget.startsWith(prefix)
  }

  async openDirectory(dirPath: string) {
    const listed = await this.listDirectories()
    if (!listed.ok) {
      return { ok: false, error: listed.error ?? '录制服务未运行。' }
    }
    const allowed = listed.directories.some(dir =>
      VideoRecorderService.isSameOrChildPath(dirPath, dir.path),
    )
    if (!allowed) {
      return { ok: false, error: '只能打开已纳入素材库的目录或子文件夹。' }
    }
    if (!fs.existsSync(dirPath)) {
      return { ok: false, error: '目标目录不存在或当前无法访问。' }
    }
    try {
      const err = await shell.openPath(dirPath)
      return err ? { ok: false, error: err } : { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '无法打开目录。',
      }
    }
  }

  async createSubfolder(payload: { parent_path: string; name: string }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        folder_path: string
        directories: AssetDirectoryInfo[]
      }>('api/recorder/folders/create', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 10000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '新建子文件夹失败。',
      }
    }
  }

  async renameSubfolder(payload: { folder_path: string; new_name: string }) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        old_path: string
        new_path: string
        updated_assets: number
        directories: AssetDirectoryInfo[]
      }>('api/recorder/folders/rename', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 30000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '重命名子文件夹失败。',
      }
    }
  }

  async deleteSubfolder(folder_path: string, permanent = false) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      await videoRelayService.requestSidecarJson<{
        ok: boolean
        folder_path: string
        affected_count: number
      }>('api/recorder/folders/delete', {
        method: 'POST',
        body: JSON.stringify({ folder_path, dry_run: true }),
        timeoutMs: 10000,
      })
      if (fs.existsSync(folder_path)) {
        try {
          if (permanent) {
            await permanentlyRemovePath(folder_path)
          } else {
            await shell.trashItem(folder_path)
          }
        } catch (trashErr) {
          const recycleUnavailable = !permanent && isWindowsRecycleUnavailable(trashErr)
          return {
            ok: false,
            recycleUnavailable,
            error: recycleUnavailable
              ? 'Windows 回收站无法接收该文件夹，常见原因是内部录像超过回收站容量。文件夹仍保留在原位置，可改为永久删除。'
              : trashErrorMessage(trashErr),
          }
        }
      }
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        folder_path: string
        removed_assets: number
        directories: AssetDirectoryInfo[]
      }>('api/recorder/folders/delete', {
        method: 'POST',
        body: JSON.stringify({ folder_path, dry_run: false, mode: 'record_only' }),
        timeoutMs: 15000,
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '删除子文件夹失败。',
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

  async getNotifyConfig() {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        config: PushPlusConfig
        summary: PushPlusSummary
      }>('api/recorder/notify/config', { timeoutMs: 5000 })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '读取推送配置失败。',
      }
    }
  }

  async updateNotifyConfig(patch: PushPlusUpdateConfigInput) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        config: PushPlusConfig
        summary: PushPlusSummary
        snapshot?: RecorderSnapshot
      }>('api/recorder/notify/config', {
        method: 'POST',
        body: JSON.stringify(patch ?? {}),
        timeoutMs: 8000,
      })
      if (res.snapshot) {
        this.lastData = res.snapshot
      }
      return res
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '保存推送配置失败。',
      }
    }
  }

  async testNotify(override?: PushPlusUpdateConfigInput) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        entry?: PushHistoryEntry
        history?: PushHistoryEntry[]
        summary?: PushPlusSummary
        snapshot?: RecorderSnapshot
      }>('api/recorder/notify/test', {
        method: 'POST',
        body: JSON.stringify(override ?? {}),
        timeoutMs: 15000,
      })
      if (res.snapshot) {
        this.lastData = res.snapshot
      }
      return res
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '发送测试推送失败。',
      }
    }
  }

  async getNotifyHistory() {
    const failure = await this.ensureRunning()
    if (failure) {
      return {
        ok: false,
        history: [] as PushHistoryEntry[],
        error: failure.error ?? '录制服务未运行。',
      }
    }
    try {
      return await videoRelayService.requestSidecarJson<{
        ok: boolean
        history: PushHistoryEntry[]
        summary: PushPlusSummary
      }>('api/recorder/notify/history', { timeoutMs: 5000 })
    } catch (error) {
      return {
        ok: false,
        history: [] as PushHistoryEntry[],
        error: error instanceof Error ? error.message : '读取推送历史失败。',
      }
    }
  }

  async retryNotify(id: string) {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        entry?: PushHistoryEntry
        history?: PushHistoryEntry[]
        summary?: PushPlusSummary
        snapshot?: RecorderSnapshot
      }>('api/recorder/notify/retry', {
        method: 'POST',
        body: JSON.stringify({ id }),
        timeoutMs: 15000,
      })
      if (res.snapshot) {
        this.lastData = res.snapshot
      }
      return res
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '重试推送失败。',
      }
    }
  }

  async clearNotifyHistory() {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        history: PushHistoryEntry[]
        summary: PushPlusSummary
        snapshot?: RecorderSnapshot
      }>('api/recorder/notify/clear-history', {
        method: 'POST',
        body: '{}',
        timeoutMs: 5000,
      })
      if (res.snapshot) {
        this.lastData = res.snapshot
      }
      return res
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '清空推送历史失败。',
      }
    }
  }

  async resetNotifyCircuit() {
    const failure = await this.ensureRunning()
    if (failure) return { ok: false, error: failure.error ?? '录制服务未运行。' }
    try {
      const res = await videoRelayService.requestSidecarJson<{
        ok: boolean
        summary: PushPlusSummary
        snapshot?: RecorderSnapshot
      }>('api/recorder/notify/reset-circuit', {
        method: 'POST',
        body: '{}',
        timeoutMs: 5000,
      })
      if (res.snapshot) {
        this.lastData = res.snapshot
      }
      return res
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '解除推送熔断失败。',
      }
    }
  }
}

export const videoRecorderService = new VideoRecorderService()
