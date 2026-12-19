import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { app, shell } from 'electron'
import type {
  RelayPreviewResult,
  RelayServiceStatus,
  RelayStatusPayload,
} from 'shared/electron-api'

const DEFAULT_RELAY_PORT = 5000
const MIN_RELAY_PORT = 1024
const MAX_RELAY_PORT = 65535
const STATUS_TIMEOUT_MS = 1500
const STARTUP_STATUS_TIMEOUT_MS = 800
const SETTINGS_TIMEOUT_MS = 45000
const CONTROL_TIMEOUT_MS = 15000
const SHUTDOWN_TIMEOUT_MS = 5000
const PREVIEW_TIMEOUT_MS = 8000
const RELAY_SUPPORTED_PLATFORMS = new Set(['win32', 'darwin', 'linux'])

type RelayErrorCode = NonNullable<RelayServiceStatus['errorCode']>

export function isRelayPlatformSupported(platform: NodeJS.Platform = process.platform) {
  return RELAY_SUPPORTED_PLATFORMS.has(platform)
}

export function sidecarExecutableName(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? 'video-box.exe' : 'video-box'
}

class RelayRequestError extends Error {
  constructor(
    readonly code: RelayErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export class VideoRelayService {
  private child: ChildProcess | null = null
  private startPromise: Promise<RelayServiceStatus> | null = null
  private stopPromise: Promise<{ ok: boolean; message?: string; error?: string }> | null = null
  private lastGood: RelayServiceStatus | null = null
  private startCancelled = false
  private port: number | null = null

  get supported() {
    return isRelayPlatformSupported()
  }
  get panelUrl() {
    return `http://127.0.0.1:${this.getPort()}/`
  }
  private get statusUrl() {
    return `${this.panelUrl}api/status`
  }
  private get settingsUrl() {
    return `${this.panelUrl}api/settings`
  }
  private get controlUrl() {
    return `${this.panelUrl}api/control`
  }
  private get shutdownUrl() {
    return `${this.panelUrl}api/shutdown`
  }
  private get previewUrl() {
    return `${this.panelUrl}api/preview`
  }

  getDataDir() {
    return path.join(app.getPath('userData'), 'video-relay')
  }

  hasConfiguredRecorderWatchers(): boolean {
    const tasksPath = path.join(this.getDataDir(), 'recorder', 'tasks.json')
    if (!fs.existsSync(tasksPath)) return false
    try {
      const raw = JSON.parse(fs.readFileSync(tasksPath, 'utf8'))
      if (!Array.isArray(raw)) return false
      return raw.some(
        item =>
          Boolean(item) &&
          typeof item === 'object' &&
          (Boolean(item.monitor_enabled) || Boolean(item.notify_enabled)),
      )
    } catch {
      return false
    }
  }

  private getConfigFilePath() {
    return path.join(this.getDataDir(), 'config', 'local_proxy.ini')
  }

  private getPort(): number {
    if (this.port !== null) return this.port
    let resolved = DEFAULT_RELAY_PORT
    try {
      const content = fs.readFileSync(this.getConfigFilePath(), 'utf8')
      const sectionMatch = /\[local_proxy\]([\s\S]*?)(?:\r?\n\[|$)/.exec(content)
      if (sectionMatch) {
        const portMatch = /^\s*port\s*=\s*(\d+)\s*$/m.exec(sectionMatch[1])
        if (portMatch) {
          const parsed = Number.parseInt(portMatch[1], 10)
          if (parsed >= MIN_RELAY_PORT && parsed <= MAX_RELAY_PORT) {
            resolved = parsed
          }
        }
      }
    } catch {
      resolved = DEFAULT_RELAY_PORT
    }
    this.port = resolved
    return resolved
  }

  private persistPort(nextPort: number) {
    const configPath = this.getConfigFilePath()
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    let content = ''
    try {
      content = fs.readFileSync(configPath, 'utf8')
    } catch {
      content = ''
    }
    const clean = content.replace(/^\uFEFF/, '')
    let updated: string
    if (/\[local_proxy\]/.test(clean)) {
      if (/^\s*port\s*=.*$/m.test(clean)) {
        updated = clean.replace(/^\s*port\s*=.*$/m, `port = ${nextPort}`)
      } else {
        updated = clean.replace(/\[local_proxy\]\s*\r?\n?/, `[local_proxy]\nport = ${nextPort}\n`)
      }
    } else {
      updated = `${clean ? `${clean.trimEnd()}\n\n` : ''}[local_proxy]\nport = ${nextPort}\n`
    }
    fs.writeFileSync(configPath, `\uFEFF${updated}`, 'utf8')
  }

  async start(): Promise<RelayServiceStatus> {
    if (!this.supported) return this.unsupportedStatus()
    if (this.startPromise) return this.startPromise
    this.startCancelled = false
    const stopping = this.stopPromise
    this.startPromise = (async () => {
      if (stopping) await stopping
      return this.startInternal()
    })().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async startInternal(): Promise<RelayServiceStatus> {
    const existing = await this.status()
    if (this.startCancelled) return this.withError(undefined, 'refused', 'stopped')
    if (
      (existing.serviceRunning && existing.state === 'running') ||
      existing.errorCode === 'invalid-service'
    )
      return existing
    if (this.child) {
      if (this.hasExited(this.child)) this.clearChild(this.child, true)
      else
        return this.withError(
          '正在等待已启动的转播服务确认状态。',
          existing.errorCode ?? 'operation',
          'unknown',
          true,
        )
    }
    const executable = this.getExecutablePath()
    if (!executable)
      return this.withError(
        '找不到转播服务运行文件，请确认 video-box 已随应用打包。',
        'resource-missing',
      )

    const port = this.getPort()
    const dataDir = this.getDataDir()
    fs.mkdirSync(dataDir, { recursive: true })
    const child = spawn(
      executable,
      ['--no-browser', '--data-dir', dataDir, '--host', '0.0.0.0', '--port', String(port)],
      {
        cwd: dataDir,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: 'ignore',
        env: { ...process.env, VIDEO_BOX_DATA_DIR: dataDir },
      },
    )
    this.child = child
    child.once('exit', () => this.clearChild(child, true))
    child.once('error', () => this.clearChild(child))

    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      await this.sleep(350)
      if (this.startCancelled) {
        await this.stopOwnedChild(child)
        return this.withError(undefined, 'refused', 'stopped')
      }
      const running = await this.status(false, STARTUP_STATUS_TIMEOUT_MS)
      if (running.serviceRunning && running.state === 'running') return running
      if (running.errorCode === 'invalid-service') {
        await this.stopOwnedChild(child)
        return running
      }
    }
    await this.stopOwnedChild(child)
    return this.withError(`转播服务启动超时，请检查端口 ${port} 是否被占用。`, 'startup', 'unknown')
  }

  async status(
    resolve = false,
    timeoutMs = resolve ? SETTINGS_TIMEOUT_MS : STATUS_TIMEOUT_MS,
  ): Promise<RelayServiceStatus> {
    if (!this.supported) return this.unsupportedStatus()
    try {
      const data = await this.requestJson<RelayStatusPayload>(
        resolve ? this.controlUrl : this.statusUrl,
        resolve
          ? { method: 'POST', body: JSON.stringify({ action: 'resolve' }), timeoutMs }
          : { timeoutMs },
      )
      this.validatePayload(data)
      return this.withData(data)
    } catch (error) {
      return this.statusError(error)
    }
  }

  async updateSettings(
    settings: Record<string, unknown> & { resolve?: boolean; enable_stream?: boolean },
  ): Promise<RelayServiceStatus> {
    const running = await this.start()
    if (!running.serviceRunning || running.state !== 'running') return running
    try {
      const data = await this.requestJson<RelayStatusPayload>(this.settingsUrl, {
        method: 'POST',
        body: JSON.stringify(settings),
        timeoutMs: settings.resolve ? SETTINGS_TIMEOUT_MS : CONTROL_TIMEOUT_MS,
      })
      this.validatePayload(data)
      return this.withData(data)
    } catch (error) {
      return this.operationError(error)
    }
  }

  async control(action: 'start' | 'stop'): Promise<RelayServiceStatus> {
    const running = action === 'start' ? await this.start() : await this.status()
    if (!running.serviceRunning || running.state !== 'running') return running
    try {
      await this.requestJson<RelayStatusPayload>(this.controlUrl, {
        method: 'POST',
        body: JSON.stringify({ action }),
        timeoutMs: action === 'start' ? SETTINGS_TIMEOUT_MS : CONTROL_TIMEOUT_MS,
      })
      return this.status()
    } catch (error) {
      return this.operationError(error)
    }
  }

  async setPort(nextPort: number): Promise<RelayServiceStatus> {
    if (!this.supported) return this.unsupportedStatus()
    if (!Number.isInteger(nextPort) || nextPort < MIN_RELAY_PORT || nextPort > MAX_RELAY_PORT) {
      return this.withError(
        `端口必须为 ${MIN_RELAY_PORT} 到 ${MAX_RELAY_PORT} 之间的整数。`,
        'operation',
        'stopped',
      )
    }
    if (this.startPromise) await this.startPromise
    if (this.stopPromise) await this.stopPromise
    if (nextPort === this.getPort()) return this.status()
    const current = await this.status(false, 1500)
    const ownedAlive = Boolean(this.child && !this.hasExited(this.child))
    if (
      current.state === 'unknown' ||
      current.errorCode === 'timeout' ||
      current.errorCode === 'invalid-service' ||
      (ownedAlive && current.state !== 'running' && current.state !== 'stopped')
    ) {
      return {
        ...current,
        errorCode: current.errorCode ?? 'operation',
        error: '无法确认后台服务当前状态，为避免中断正在进行的录制或转码，已暂停切换端口。',
      }
    }
    if (
      current.serviceRunning &&
      current.data &&
      ((current.data.active_recordings ?? 0) > 0 || (current.data.active_post_processes ?? 0) > 0)
    ) {
      return {
        ...current,
        errorCode: 'operation',
        error: '当前有录制或转码任务正在进行，请先停止录制并等待后处理完成后再修改端口。',
      }
    }
    const shouldRestoreMonitor = Boolean(
      current.serviceRunning &&
        (current.data?.monitor_running ||
          (current.data?.watched_rooms ?? 0) > 0 ||
          this.hasConfiguredRecorderWatchers()),
    )
    if (this.child) {
      if (current.state === 'running' && ownedAlive) {
        if (current.data?.pid && this.child.pid && current.data.pid !== this.child.pid) {
          return {
            ...current,
            errorCode: 'operation',
            error: '当前端口上的后台服务不属于本应用实例，请先手动停止后再修改端口。',
          }
        }
        try {
          await this.requestJson<{ ok: boolean; error?: string }>(this.shutdownUrl, {
            method: 'POST',
            body: JSON.stringify({ require_idle: true }),
            timeoutMs: SHUTDOWN_TIMEOUT_MS,
          })
        } catch (error) {
          return {
            ...current,
            errorCode: this.errorCode(error) ?? 'operation',
            error: error instanceof Error ? error.message : '后台忙碌或关闭超时，已取消切换端口。',
          }
        }
        if (!(await this.waitForExit(this.child, SHUTDOWN_TIMEOUT_MS))) {
          return {
            ...current,
            errorCode: 'operation',
            error: '后台服务未能在预期时间内退出，已取消切换端口。',
          }
        }
        this.clearChild(this.child, true)
      } else {
        await this.stopOwnedChild(this.child)
      }
    }
    this.persistPort(nextPort)
    this.port = nextPort
    this.lastGood = null
    if (!shouldRestoreMonitor) {
      return this.status()
    }
    const started = await this.start()
    if (!started.serviceRunning || started.state !== 'running') {
      const restoreErr = started.error ?? '新端口启动失败，后台自动巡检尚未恢复。'
      return {
        ...started,
        port: nextPort,
        monitorRestored: false,
        monitorRestorePending: true,
        monitorRestoreError: restoreErr,
        errorCode: started.errorCode ?? 'startup',
        error: restoreErr,
      }
    }
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      try {
        const recSnap = await this.requestSidecarJson<{
          monitor_running?: boolean
          monitor_heartbeat_at?: number
        }>('api/recorder/status', { timeoutMs: 1200 })
        if (recSnap.monitor_running && (recSnap.monitor_heartbeat_at ?? 0) > 0) {
          return {
            ...started,
            port: nextPort,
            monitorRestored: true,
            monitorRestorePending: false,
          }
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    const hbErr = '端口已切换，但后台自动巡检心跳尚未就绪，请点击恢复自动巡检。'
    return {
      ...started,
      port: nextPort,
      monitorRestored: false,
      monitorRestorePending: true,
      monitorRestoreError: hbErr,
      errorCode: 'operation',
      error: hbErr,
    }
  }

  async preview(): Promise<RelayPreviewResult> {
    if (!this.supported) return { ok: false, error: '当前平台暂不支持转播服务。' }
    const current = await this.status()
    if (!current.serviceRunning || current.state !== 'running') {
      return { ok: false, error: current.error ?? '转播服务未运行。' }
    }
    try {
      const data = await this.requestJson<{
        ok: boolean
        image_data_url?: string
        width?: number
        height?: number
        has_audio?: boolean
        error?: string
      }>(this.previewUrl, { timeoutMs: PREVIEW_TIMEOUT_MS })
      return {
        ok: Boolean(data.ok),
        imageDataUrl: data.image_data_url,
        width: data.width,
        height: data.height,
        hasAudio: data.has_audio,
        error: data.error,
      }
    } catch (error) {
      return { ok: false, error: this.errorMessage(error) }
    }
  }

  async shutdown(): Promise<{ ok: boolean; message?: string; error?: string }> {
    if (!this.supported) return { ok: false, error: '当前平台暂不支持转播服务。' }
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = this.shutdownInternal().finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  private async shutdownInternal(): Promise<{ ok: boolean; message?: string; error?: string }> {
    this.startCancelled = true
    const starting = this.startPromise
    if (starting) await starting
    const status = await this.status()
    if (!status.serviceRunning || status.state !== 'running') {
      if (this.child) {
        const stopped = await this.stopOwnedChild(this.child)
        return stopped
          ? { ok: true, message: '转播服务已关闭。' }
          : { ok: false, error: '转播服务未能确认退出。' }
      }
      return status.errorCode === 'refused' || status.state === 'stopped'
        ? { ok: true, message: '转播服务未运行。' }
        : { ok: false, error: status.error ?? '无法确认转播服务状态。' }
    }
    try {
      const response = await this.requestJson<{ ok: boolean; message?: string }>(this.shutdownUrl, {
        method: 'POST',
        body: '{}',
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      })
      if (this.child && !(await this.waitForExit(this.child, SHUTDOWN_TIMEOUT_MS))) {
        if (!(await this.stopOwnedChild(this.child))) {
          return { ok: false, error: '转播服务未能在关闭请求后退出。' }
        }
      }
      return response
    } catch (error) {
      if (this.child) await this.stopOwnedChild(this.child)
      return { ok: false, error: this.errorMessage(error) }
    }
  }

  async openPanel(): Promise<{ ok: boolean; error?: string }> {
    const status = await this.start()
    if (!status.serviceRunning || status.state !== 'running')
      return { ok: false, error: status.error ?? '转播服务未能启动。' }
    try {
      await shell.openExternal(this.panelUrl)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: this.errorMessage(error) }
    }
  }

  async requestSidecarJson<T>(
    apiPath: string,
    options: RequestInit & { timeoutMs?: number } = {},
  ): Promise<T> {
    const target = `${this.panelUrl}${apiPath.replace(/^\//, '')}`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? CONTROL_TIMEOUT_MS)
    try {
      let response: Response
      try {
        response = await fetch(target, {
          ...options,
          headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
          signal: controller.signal,
        })
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw new RelayRequestError('timeout', '请求超时。')
        }
        if (this.hasErrorCode(error, 'ECONNREFUSED')) {
          throw new RelayRequestError('refused', '无法连接后台服务。')
        }
        throw new RelayRequestError('operation', '无法连接本地录制服务。')
      }
      const text = await response.text()
      let parsed: unknown = null
      if (text) {
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = null
        }
      }
      if (!response.ok) {
        const serverError =
          parsed &&
          typeof parsed === 'object' &&
          'error' in parsed &&
          typeof parsed.error === 'string'
            ? parsed.error
            : `服务返回 HTTP ${response.status}。`
        throw new RelayRequestError('http', serverError)
      }
      if (parsed === null) {
        throw new RelayRequestError(
          'invalid-service',
          `端口 ${this.getPort()} 上的服务返回了无效响应。`,
        )
      }
      return parsed as T
    } finally {
      clearTimeout(timeout)
    }
  }

  /** Stops only the process this application started; a verified adopted service is left alone. */
  async cleanup(): Promise<void> {
    this.startCancelled = true
    const starting = this.startPromise
    if (starting) await starting
    const child = this.child
    if (!child) return
    if (child.pid && !this.hasExited(child)) {
      try {
        const probe = await this.requestJson<RelayStatusPayload>(this.statusUrl, {
          timeoutMs: 400,
        })
        if (
          probe?.service_id === 'oba-video-relay' &&
          probe.pid === child.pid &&
          ((probe.active_recordings ?? 0) > 0 || (probe.active_post_processes ?? 0) > 0)
        ) {
          await this.requestJson(`${this.panelUrl}api/recorder/stop-all`, {
            method: 'POST',
            body: JSON.stringify({ shutdown: true, timeout: 5.5 }),
            timeoutMs: 7000,
          }).catch(() => {})
        }
      } catch {}
    }
    // Automatic app shutdown owns only its child process. A valid service on the same
    // port may belong to another OBA instance, so never send it a shutdown request here.
    await this.stopOwnedChild(child)
  }

  private clearChild(child: ChildProcess, confirmedExited = false) {
    if (this.child === child && (confirmedExited || this.hasExited(child) || !child.pid))
      this.child = null
  }

  private async stopOwnedChild(child: ChildProcess): Promise<boolean> {
    if (this.hasExited(child)) {
      this.clearChild(child, true)
      return true
    }
    if (child.pid) {
      try {
        if (process.platform === 'win32')
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
            windowsHide: true,
            stdio: 'ignore',
          })
        else this.signalOwnedChild(child, 'SIGTERM')
      } catch {
        /* best effort for an owned pid only */
      }
    }
    if (await this.waitForExit(child, 3000)) {
      this.clearChild(child, true)
      return true
    }
    if (process.platform !== 'win32' && child.pid) {
      try {
        this.signalOwnedChild(child, 'SIGKILL')
      } catch {
        /* best effort for an owned pid only */
      }
      if (await this.waitForExit(child, 2000)) {
        this.clearChild(child, true)
        return true
      }
    }
    return false
  }

  private signalOwnedChild(child: ChildProcess, signal: NodeJS.Signals) {
    if (!child.pid) return
    try {
      process.kill(-child.pid, signal)
    } catch {
      child.kill(signal)
    }
  }

  private waitForExit(child: ChildProcess, timeoutMs: number) {
    if (this.hasExited(child)) return Promise.resolve(true)
    return new Promise<boolean>(resolve => {
      let done = false
      const finish = (exited: boolean) => {
        if (done) return
        done = true
        clearTimeout(timeout)
        child.removeListener('exit', onExit)
        child.removeListener('error', onError)
        resolve(exited)
      }
      const onExit = () => finish(true)
      const onError = () => finish(true)
      const timeout = setTimeout(() => finish(false), timeoutMs)
      child.once('exit', onExit)
      child.once('error', onError)
    })
  }

  private getResourceRoot() {
    if (app.isPackaged) return path.join(process.resourcesPath, 'video-box')
    const appRoot = process.env.APP_ROOT ?? path.join(app.getAppPath(), '..')
    return path.join(appRoot, 'build', 'video-box-runtime')
  }

  private getExecutablePath() {
    const executable = path.join(this.getResourceRoot(), sidecarExecutableName())
    return fs.existsSync(executable) ? executable : null
  }

  private async requestJson<T>(
    url: string,
    options: RequestInit & { timeoutMs?: number } = {},
  ): Promise<T> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? STATUS_TIMEOUT_MS)
    try {
      let response: Response
      try {
        response = await fetch(url, {
          ...options,
          headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
          signal: controller.signal,
        })
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError')
          throw new RelayRequestError('timeout', '请求超时。')
        if (this.hasErrorCode(error, 'ECONNREFUSED'))
          throw new RelayRequestError('refused', '无法连接转播服务。')
        throw new RelayRequestError('operation', '无法确认转播服务状态。')
      }
      if (!response.ok)
        throw new RelayRequestError('http', `转播服务返回 HTTP ${response.status}。`)
      try {
        return (await response.json()) as T
      } catch {
        throw new RelayRequestError(
          'invalid-service',
          `端口 ${this.getPort()} 上的服务不是 OBA 转播服务。`,
        )
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  private validatePayload(data: RelayStatusPayload) {
    if (
      data?.service_id !== 'oba-video-relay' ||
      data.protocol_version !== 1 ||
      !this.isSettings(data.settings) ||
      typeof data.active_clients !== 'number' ||
      typeof data.stream_enabled !== 'boolean' ||
      typeof data.stream_generation !== 'number' ||
      typeof data.source_version !== 'number' ||
      typeof data.uptime_seconds !== 'number' ||
      (data.bytes_per_sec !== undefined && typeof data.bytes_per_sec !== 'number') ||
      (data.stream_started_at !== undefined &&
        data.stream_started_at !== null &&
        typeof data.stream_started_at !== 'number') ||
      (data.pid !== undefined && typeof data.pid !== 'number') ||
      (data.active_recordings !== undefined && typeof data.active_recordings !== 'number') ||
      (data.active_post_processes !== undefined &&
        typeof data.active_post_processes !== 'number') ||
      (data.shared_cookie_platforms !== undefined &&
        (!Array.isArray(data.shared_cookie_platforms) ||
          !data.shared_cookie_platforms.every(item => typeof item === 'string'))) ||
      typeof data.obs_url !== 'string' ||
      !Array.isArray(data.lan_urls) ||
      !data.lan_urls.every(url => typeof url === 'string') ||
      !Array.isArray(data.logs) ||
      !data.logs.every(
        log =>
          log &&
          typeof log.time === 'number' &&
          typeof log.level === 'string' &&
          typeof log.message === 'string' &&
          (log.seq === undefined || typeof log.seq === 'number') &&
          (log.category === undefined || log.category === 'event' || log.category === 'http'),
      ) ||
      (data.result !== null && !this.isResult(data.result))
    )
      throw new RelayRequestError(
        'invalid-service',
        `端口 ${this.getPort()} 上的服务不是 OBA 转播服务。`,
      )
  }

  private statusError(error: unknown): RelayServiceStatus {
    const code = this.errorCode(error)
    if (code === 'refused') return this.withError(undefined, code, 'stopped')
    if (this.stopPromise) return this.withError('正在停止转播服务。', code, 'stopping', true)
    if (this.startPromise) return this.withError('正在启动转播服务。', code, 'starting', true)
    if (code === 'timeout')
      return this.withError('正在等待转播服务确认状态。', code, 'unknown', true)
    return this.withError(this.errorMessage(error), code, 'unknown', code !== 'invalid-service')
  }

  private operationError(error: unknown): RelayServiceStatus {
    const code = this.errorCode(error)
    if (code === 'refused') return this.withError(undefined, code, 'stopped')
    if (code === 'invalid-service') return this.withError(this.errorMessage(error), code, 'unknown')
    if (code === 'timeout' || code === 'operation')
      return this.withError(this.errorMessage(error), code, 'unknown', true)
    return this.withError(this.errorMessage(error), code, 'running', true)
  }

  private isSettings(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const settings = value as Record<string, unknown>
    return (
      typeof settings.room_url === 'string' &&
      typeof settings.quality === 'string' &&
      typeof settings.output_mode === 'string' &&
      typeof settings.listen_host === 'string' &&
      typeof settings.port === 'number' &&
      typeof settings.cookie === 'string' &&
      typeof settings.upstream_proxy === 'string' &&
      typeof settings.chunk_size === 'number' &&
      typeof settings.transcode_preset === 'string'
    )
  }

  private isResult(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const result = value as Record<string, unknown>
    return (
      typeof result.ok === 'boolean' &&
      typeof result.is_live === 'boolean' &&
      typeof result.anchor_name === 'string' &&
      typeof result.title === 'string' &&
      typeof result.quality === 'string' &&
      typeof result.flv_url === 'string' &&
      typeof result.m3u8_url === 'string' &&
      typeof result.selected_url === 'string' &&
      typeof result.selected_type === 'string' &&
      typeof result.codec === 'string' &&
      typeof result.hevc === 'boolean' &&
      typeof result.output_mode === 'string' &&
      typeof result.error === 'string' &&
      (result.error_code === undefined || typeof result.error_code === 'string') &&
      typeof result.resolved_at === 'number'
    )
  }

  private unsupportedStatus(): RelayServiceStatus {
    const port = this.getPort()
    return {
      supported: false,
      serviceRunning: false,
      resourceReady: false,
      panelUrl: `http://127.0.0.1:${port}/`,
      port,
      state: 'stopped',
      error: '当前系统暂不支持转播功能。',
      errorCode: 'unsupported',
    }
  }

  private withError(
    error: string | undefined,
    errorCode: RelayErrorCode,
    state: RelayServiceStatus['state'] = 'stopped',
    preserveLastGood = false,
  ): RelayServiceStatus {
    const previous = preserveLastGood ? this.lastGood : null
    const port = this.getPort()
    return {
      supported: this.supported,
      serviceRunning: previous?.serviceRunning ?? false,
      resourceReady: this.getExecutablePath() !== null,
      panelUrl: `http://127.0.0.1:${port}/`,
      port,
      state,
      ...(error ? { error } : {}),
      errorCode,
      ...(previous?.data ? { data: previous.data } : {}),
    }
  }

  private withData(data: RelayStatusPayload): RelayServiceStatus {
    const port = this.getPort()
    const status: RelayServiceStatus = {
      supported: true,
      serviceRunning: true,
      resourceReady: true,
      panelUrl: `http://127.0.0.1:${port}/`,
      port,
      state: 'running',
      data,
    }
    this.lastGood = status
    return status
  }

  private errorCode(error: unknown): RelayErrorCode {
    return error instanceof RelayRequestError ? error.code : 'operation'
  }
  private hasExited(child: ChildProcess) {
    return child.exitCode !== null || child.signalCode !== null
  }
  private hasErrorCode(error: unknown, expected: string) {
    let current = error
    for (let depth = 0; depth < 3; depth++) {
      if (!current || typeof current !== 'object') return false
      if ('code' in current && current.code === expected) return true
      current = 'cause' in current ? current.cause : undefined
    }
    return false
  }
  private errorMessage(error: unknown) {
    if (error instanceof Error) return error.message
    if (
      typeof error === 'object' &&
      error &&
      'message' in error &&
      typeof error.message === 'string'
    )
      return error.message
    return '转播服务操作失败。'
  }
  private sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms))
  }
}

export const videoRelayService = new VideoRelayService()
