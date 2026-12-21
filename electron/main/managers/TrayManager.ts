import fs from 'node:fs'
import path from 'node:path'
import { app, type BrowserWindow, dialog, Menu, Notification, nativeImage, Tray } from 'electron'
import { createLogger } from '../logger'
import { lanLibraryService } from '../services/lanLibraryRuntime'
import { videoRecorderService } from '../services/VideoRecorderService'
import { videoRelayService } from '../services/VideoRelayService'
import { accountManager } from './AccountManager'
import {
  type AppPreferences,
  applyRecordingBadgeToBgra,
  type BackgroundActivitySummary,
  type CloseWindowBehavior,
  DEFAULT_APP_PREFERENCES,
  decideWindowClose,
  EMPTY_BACKGROUND_ACTIVITY,
  formatBusyQuitDialog,
  formatTrayHintNotification,
  formatTrayStatusLabel,
  formatTrayTooltip,
  hasBlockingBackgroundWork,
  isCloseWindowBehavior,
  type LifecyclePhase,
  loadAppPreferences,
  saveAppPreferences,
} from './closeTrayModel'

const IDLE_REFRESH_INTERVAL_MS = 4000
const ACTIVE_REFRESH_INTERVAL_MS = 2000
const PASSIVE_STATUS_TIMEOUT_MS = 1000
const TRAY_ICON_SIZE = 32

class TrayManager {
  private readonly logger = createLogger('tray')
  private tray: Tray | null = null
  private getMainWindow: () => BrowserWindow | null = () => null
  private ensureMainWindow: (() => Promise<void>) | null = null
  private preferences: AppPreferences = { ...DEFAULT_APP_PREFERENCES }
  private preferencesLoaded = false
  private preferencesPath: string | null = null
  private phase: LifecyclePhase = 'running'
  private lastActivity: BackgroundActivitySummary = { ...EMPTY_BACKGROUND_ACTIVITY }
  private idleIcon: Electron.NativeImage | null = null
  private recordingIcon: Electron.NativeImage | null = null
  private badgeActive = false
  private lastTooltip = ''
  private lastMenuKey = ''
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private refreshInFlight: Promise<void> | null = null
  private quitCheckInFlight = false
  private shutdownPromise: Promise<void> | null = null
  private initialized = false

  private getPreferencesPath(): string {
    this.preferencesPath ??= path.join(app.getPath('userData'), 'app-preferences.json')
    return this.preferencesPath
  }

  private ensurePreferencesLoaded(): void {
    if (this.preferencesLoaded) return
    this.preferences = loadAppPreferences(this.getPreferencesPath())
    this.preferencesLoaded = true
  }

  private loadIcons(): { idle: Electron.NativeImage; recording: Electron.NativeImage } {
    const publicDir = process.env.VITE_PUBLIC
    const candidates = publicDir
      ? [path.join(publicDir, 'favicon.png'), path.join(publicDir, 'favicon.ico')]
      : []

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue
      try {
        const raw = nativeImage.createFromPath(candidate)
        if (raw.isEmpty()) continue
        const idle = raw.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE })
        const { width, height } = idle.getSize()
        const bitmap = idle.toBitmap()
        const badgedBitmap = applyRecordingBadgeToBgra(bitmap, width, height)
        const recording = nativeImage.createFromBitmap(badgedBitmap, { width, height })
        return {
          idle,
          recording: recording.isEmpty() ? idle : recording,
        }
      } catch (error) {
        this.logger.warn(`加载托盘图标失败 (${candidate})`, error)
      }
    }

    const fallback = nativeImage.createEmpty()
    return { idle: fallback, recording: fallback }
  }

  init(getMainWindow: () => BrowserWindow | null, ensureMainWindow?: () => Promise<void>): void {
    this.getMainWindow = getMainWindow
    this.ensureMainWindow = ensureMainWindow ?? null
    this.ensurePreferencesLoaded()
    if (this.initialized) return
    this.initialized = true

    try {
      const icons = this.loadIcons()
      this.idleIcon = icons.idle
      this.recordingIcon = icons.recording
      this.tray = new Tray(this.idleIcon)
      this.tray.on('click', () => this.showMainWindow())
      this.tray.on('double-click', () => this.showMainWindow())
      this.tray.on('right-click', () => {
        this.refreshMenu()
        void this.refreshActivity()
      })
      this.syncTrayVisuals(true)
    } catch (error) {
      this.logger.error('创建系统托盘失败', error)
      this.tray = null
    }

    void this.refreshActivity().finally(() => this.scheduleNextRefresh())
  }

  private scheduleNextRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    if (this.isQuitting() || !this.initialized) return
    const delay =
      this.lastActivity.activeRecordings > 0 || this.lastActivity.activeLanTransfers > 0
        ? ACTIVE_REFRESH_INTERVAL_MS
        : IDLE_REFRESH_INTERVAL_MS
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      void this.refreshActivity().finally(() => this.scheduleNextRefresh())
    }, delay)
    this.refreshTimer.unref?.()
  }

  getPreferences(): AppPreferences {
    this.ensurePreferencesLoaded()
    return { ...this.preferences }
  }

  setCloseBehavior(behavior: CloseWindowBehavior): AppPreferences {
    this.ensurePreferencesLoaded()
    if (!isCloseWindowBehavior(behavior)) {
      throw new Error(`Invalid close behavior: ${String(behavior)}`)
    }
    this.preferences = { ...this.preferences, closeBehavior: behavior }
    saveAppPreferences(this.getPreferencesPath(), this.preferences)
    return { ...this.preferences }
  }

  isQuitting(): boolean {
    return this.phase === 'cleaning-up' || this.phase === 'ready-to-exit'
  }

  hasTray(): boolean {
    return this.tray !== null && !this.tray.isDestroyed()
  }

  showMainWindow(): void {
    const win = this.getMainWindow()
    if (!win || win.isDestroyed()) {
      if (this.ensureMainWindow && !this.isQuitting()) {
        void this.ensureMainWindow().then(() => this.refreshMenu())
      }
      return
    }
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    this.refreshMenu()
  }

  hideToTray(win: BrowserWindow, showHint: boolean): void {
    if (!win.isDestroyed()) {
      win.hide()
    }
    this.refreshMenu()
    const refresh = this.refreshActivity()

    if (!showHint) return
    this.preferences = { ...this.preferences, trayHintShown: true }
    try {
      saveAppPreferences(this.getPreferencesPath(), this.preferences)
    } catch (error) {
      this.logger.warn('保存托盘提示状态失败', error)
    }

    void Promise.race([refresh, new Promise<void>(resolve => setTimeout(resolve, 350))]).finally(
      () => {
        if (this.isQuitting()) return
        const hint = formatTrayHintNotification(this.lastActivity)
        if (Notification.isSupported()) {
          try {
            const notification = new Notification({ title: hint.title, body: hint.body })
            notification.on('click', () => this.showMainWindow())
            notification.show()
            return
          } catch (error) {
            this.logger.warn('发送托盘提示通知失败', error)
          }
        }
        if (process.platform === 'win32' && this.tray && !this.tray.isDestroyed()) {
          try {
            this.tray.displayBalloon({ title: hint.title, content: hint.body })
          } catch (error) {
            this.logger.warn('显示托盘气泡提示失败', error)
          }
        }
      },
    )
  }

  handleWindowClose(win: BrowserWindow, event: Electron.Event): void {
    this.ensurePreferencesLoaded()
    const decision = decideWindowClose(this.phase, this.preferences)
    if (decision.action === 'allow-close') return

    event.preventDefault()
    if (decision.action === 'ignore') return
    if (decision.action === 'hide-to-tray') {
      if (!this.hasTray()) {
        void this.requestQuit({ bypassConfirm: false })
        return
      }
      this.hideToTray(win, decision.showHint)
      return
    }
    void this.requestQuit({ bypassConfirm: false })
  }

  refreshMenu(): void {
    this.syncTrayVisuals(true)
  }

  private syncTrayVisuals(forceMenu = false): void {
    if (!this.tray || this.tray.isDestroyed()) return

    const shouldBadge = this.lastActivity.activeRecordings > 0
    if (shouldBadge !== this.badgeActive && this.idleIcon && this.recordingIcon) {
      try {
        this.tray.setImage(shouldBadge ? this.recordingIcon : this.idleIcon)
        this.badgeActive = shouldBadge
      } catch (error) {
        this.logger.warn('更新托盘图标失败', error)
      }
    }

    const tooltip = formatTrayTooltip(this.lastActivity)
    if (tooltip !== this.lastTooltip) {
      try {
        this.tray.setToolTip(tooltip)
        this.lastTooltip = tooltip
      } catch (error) {
        this.logger.warn('更新托盘提示文本失败', error)
      }
    }

    const win = this.getMainWindow()
    const isVisible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
    const statusLabel = formatTrayStatusLabel(this.lastActivity)
    const menuKey = `${statusLabel}|${isVisible ? 'visible' : 'hidden'}`
    if (!forceMenu && menuKey === this.lastMenuKey) return
    this.lastMenuKey = menuKey

    const menu = Menu.buildFromTemplate([
      { label: statusLabel, enabled: false },
      { type: 'separator' },
      {
        label: isVisible ? '隐藏到托盘' : '显示主窗口',
        click: () => {
          if (isVisible) {
            const current = this.getMainWindow()
            if (current && !current.isDestroyed()) {
              this.hideToTray(current, false)
            }
          } else {
            this.showMainWindow()
          }
        },
      },
      {
        label: '打开录制目录',
        click: () => {
          void videoRecorderService.openSaveDir().catch(error => {
            this.logger.warn('打开录制目录失败', error)
          })
        },
      },
      { type: 'separator' },
      {
        label: '退出程序',
        click: () => {
          void this.requestQuit({ bypassConfirm: false })
        },
      },
    ])

    try {
      this.tray.setContextMenu(menu)
    } catch (error) {
      this.logger.warn('更新托盘菜单失败', error)
    }
  }

  private async collectActivity(): Promise<BackgroundActivitySummary> {
    let activeLanTransfers = 0
    try {
      activeLanTransfers = lanLibraryService
        .listTransfers()
        .filter(job => job.status === 'queued' || job.status === 'running').length
    } catch {
      activeLanTransfers = 0
    }

    let activeRecordings = 0
    let recordingBytesPerSec = 0
    let activePostProcesses = 0
    let monitorRunning = false
    let relayStreaming = false

    try {
      const relayStatus = await videoRelayService.status(false, PASSIVE_STATUS_TIMEOUT_MS)
      const relayData = relayStatus.data
      const isStreaming = Boolean(
        relayData?.stream_enabled &&
          (relayData.active_clients > 0 || (relayData.result?.ok && relayData.result?.is_live)),
      )
      if (relayStatus.serviceRunning && relayStatus.state === 'running') {
        relayStreaming = isStreaming
        const recorderData = await videoRecorderService
          .status(false)
          .then(res => res.data)
          .catch(() => undefined)
        activeRecordings = recorderData?.active_recordings ?? relayData?.active_recordings ?? 0
        recordingBytesPerSec = (recorderData?.tasks ?? []).reduce((sum, task) => {
          if (
            task.state === 'recording' &&
            Number.isFinite(task.bitrate_bps) &&
            task.bitrate_bps > 0
          ) {
            return sum + task.bitrate_bps
          }
          return sum
        }, 0)
        activePostProcesses =
          recorderData?.active_post_processes ?? relayData?.active_post_processes ?? 0
        monitorRunning = recorderData?.monitor_running ?? Boolean(relayData?.monitor_running)
      } else if (relayStatus.serviceRunning && relayData) {
        activeRecordings = relayData.active_recordings ?? 0
        activePostProcesses = relayData.active_post_processes ?? 0
        monitorRunning = Boolean(relayData.monitor_running)
        relayStreaming = isStreaming
      }
    } catch {}

    return {
      activeRecordings,
      recordingBytesPerSec,
      activePostProcesses,
      monitorRunning,
      activeLanTransfers,
      relayStreaming,
    }
  }

  private refreshActivity(): Promise<void> {
    if (this.phase !== 'running' && this.phase !== 'confirming-quit') {
      return Promise.resolve()
    }
    if (this.refreshInFlight) return this.refreshInFlight

    this.refreshInFlight = this.collectActivity()
      .then(activity => {
        if (this.phase === 'cleaning-up' || this.phase === 'ready-to-exit') return
        this.lastActivity = activity
        this.syncTrayVisuals(false)
      })
      .catch(() => {})
      .finally(() => {
        this.refreshInFlight = null
      })

    return this.refreshInFlight
  }

  async requestQuit(options?: { bypassConfirm?: boolean }): Promise<void> {
    if (this.phase !== 'running' || this.quitCheckInFlight) return

    if (!options?.bypassConfirm) {
      this.quitCheckInFlight = true
      let activity: BackgroundActivitySummary
      try {
        activity = await this.collectActivity()
      } finally {
        this.quitCheckInFlight = false
      }
      if (this.phase !== 'running') return
      this.lastActivity = activity
      this.syncTrayVisuals(false)

      if (hasBlockingBackgroundWork(activity)) {
        this.phase = 'confirming-quit'
        const dialogConfig = formatBusyQuitDialog(activity)
        const win = this.getMainWindow()
        const boxOptions: Electron.MessageBoxOptions = {
          type: 'warning',
          title: dialogConfig.title,
          message: dialogConfig.message,
          detail: dialogConfig.detail,
          buttons: [...dialogConfig.buttons],
          defaultId: dialogConfig.defaultId,
          cancelId: dialogConfig.cancelId,
          noLink: true,
        }
        const result =
          win && !win.isDestroyed() && win.isVisible()
            ? await dialog.showMessageBox(win, boxOptions)
            : await dialog.showMessageBox(boxOptions)

        if (this.phase !== 'confirming-quit') return
        if (result.response === 0) {
          this.phase = 'running'
          const current = this.getMainWindow()
          if (this.hasTray() && current && !current.isDestroyed() && current.isVisible()) {
            current.hide()
          }
          this.refreshMenu()
          return
        }
      }
    }

    await this.beginShutdown()
  }

  handleBeforeQuit(event: Electron.Event): void {
    if (this.phase === 'ready-to-exit') return
    event.preventDefault()
    void this.beginShutdown()
  }

  beginShutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise

    this.phase = 'cleaning-up'
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy()
    }
    this.tray = null

    this.shutdownPromise = Promise.all([
      lanLibraryService.stop().catch(error => {
        createLogger('lan').error('局域网素材库发现服务退出清理失败', error)
      }),
      videoRelayService.cleanup().catch(error => {
        createLogger('relay').error('转播服务退出清理失败', error)
      }),
      Promise.resolve().then(() => {
        try {
          accountManager.cleanup()
        } catch (error) {
          this.logger.error('账号会话退出清理失败', error)
        }
      }),
    ])
      .then(() => undefined)
      .finally(() => {
        this.phase = 'ready-to-exit'
        app.quit()
      })

    return this.shutdownPromise
  }
}

export const trayManager = new TrayManager()
