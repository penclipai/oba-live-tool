import fs from 'node:fs'
import path from 'node:path'

export type CloseWindowBehavior = 'minimize-to-tray' | 'quit'

export interface AppPreferences {
  closeBehavior: CloseWindowBehavior
  trayHintShown: boolean
}

export interface BackgroundActivitySummary {
  activeRecordings: number
  recordingBytesPerSec: number
  activePostProcesses: number
  monitorRunning: boolean
  activeLanTransfers: number
  relayStreaming: boolean
}

export type LifecyclePhase = 'running' | 'confirming-quit' | 'cleaning-up' | 'ready-to-exit'

export type CloseDecision =
  | { action: 'allow-close' }
  | { action: 'ignore' }
  | { action: 'hide-to-tray'; showHint: boolean }
  | { action: 'check-quit' }

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  closeBehavior: 'minimize-to-tray',
  trayHintShown: false,
}

export const EMPTY_BACKGROUND_ACTIVITY: BackgroundActivitySummary = {
  activeRecordings: 0,
  recordingBytesPerSec: 0,
  activePostProcesses: 0,
  monitorRunning: false,
  activeLanTransfers: 0,
  relayStreaming: false,
}

export function formatTransferSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s'
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
}

export function isCloseWindowBehavior(value: unknown): value is CloseWindowBehavior {
  return value === 'minimize-to-tray' || value === 'quit'
}

export function normalizeAppPreferences(raw: unknown): AppPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_APP_PREFERENCES }
  }
  const record = raw as Record<string, unknown>
  return {
    closeBehavior: isCloseWindowBehavior(record.closeBehavior)
      ? record.closeBehavior
      : DEFAULT_APP_PREFERENCES.closeBehavior,
    trayHintShown:
      typeof record.trayHintShown === 'boolean'
        ? record.trayHintShown
        : DEFAULT_APP_PREFERENCES.trayHintShown,
  }
}

export function loadAppPreferences(filePath: string): AppPreferences {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return normalizeAppPreferences(raw)
  } catch {
    return { ...DEFAULT_APP_PREFERENCES }
  }
}

export function saveAppPreferences(filePath: string, prefs: AppPreferences): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const normalized = normalizeAppPreferences(prefs)
  const tmpPath = `${filePath}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  fs.renameSync(tmpPath, filePath)
}

export function hasBlockingBackgroundWork(activity: BackgroundActivitySummary): boolean {
  return (
    activity.activeRecordings > 0 ||
    activity.activePostProcesses > 0 ||
    activity.activeLanTransfers > 0
  )
}

export function decideWindowClose(phase: LifecyclePhase, prefs: AppPreferences): CloseDecision {
  if (phase === 'cleaning-up' || phase === 'ready-to-exit') {
    return { action: 'allow-close' }
  }
  if (phase === 'confirming-quit') {
    return { action: 'ignore' }
  }
  if (prefs.closeBehavior === 'minimize-to-tray') {
    return { action: 'hide-to-tray', showHint: !prefs.trayHintShown }
  }
  return { action: 'check-quit' }
}

export function formatTrayStatusLabel(activity: BackgroundActivitySummary): string {
  const recordingSpeed = formatTransferSpeed(activity.recordingBytesPerSec)
  const activeBlocking: string[] = []
  if (activity.activeRecordings > 0) {
    activeBlocking.push(`录制 ${activity.activeRecordings} 路 (${recordingSpeed})`)
  }
  if (activity.activePostProcesses > 0)
    activeBlocking.push(`转封装 ${activity.activePostProcesses} 个`)
  if (activity.activeLanTransfers > 0) activeBlocking.push(`传输 ${activity.activeLanTransfers} 项`)

  if (activeBlocking.length > 1) {
    return activeBlocking.join(' · ')
  }
  if (activity.activeRecordings > 0) {
    return `录制中 · ${activity.activeRecordings} 路直播 · ${recordingSpeed}`
  }
  if (activity.activePostProcesses > 0) {
    return `转封装中 · ${activity.activePostProcesses} 个素材`
  }
  if (activity.activeLanTransfers > 0) {
    return `局域网传输中 · ${activity.activeLanTransfers} 项`
  }
  if (activity.monitorRunning && activity.relayStreaming) {
    return '后台监控 · 直播转播中'
  }
  if (activity.monitorRunning) {
    return '后台监控开播中'
  }
  if (activity.relayStreaming) {
    return '直播转播中'
  }
  return '后台运行中 · 空闲'
}

export function formatTrayTooltip(activity: BackgroundActivitySummary): string {
  if (activity.activeRecordings > 0) {
    return `OBA 直播工具 · 正在录制 ${activity.activeRecordings} 路直播 · ${formatTransferSpeed(activity.recordingBytesPerSec)}`
  }
  if (activity.activePostProcesses > 0) {
    return `OBA 直播工具 · 正在转封装 ${activity.activePostProcesses} 个素材`
  }
  if (activity.activeLanTransfers > 0) {
    return `OBA 直播工具 · 正在局域网传输 ${activity.activeLanTransfers} 项`
  }
  if (activity.monitorRunning) {
    return 'OBA 直播工具 · 后台监控开播中'
  }
  if (activity.relayStreaming) {
    return 'OBA 直播工具 · 直播转播中'
  }
  return 'OBA 直播工具'
}

export function formatTrayHintNotification(activity: BackgroundActivitySummary): {
  title: string
  body: string
} {
  const runningItems: string[] = []
  if (activity.activeRecordings > 0) {
    runningItems.push(`正在录制 ${activity.activeRecordings} 路直播`)
  }
  if (activity.activePostProcesses > 0) {
    runningItems.push(`正在转封装 ${activity.activePostProcesses} 个素材`)
  }
  if (activity.activeLanTransfers > 0) {
    runningItems.push(`正在局域网传输 ${activity.activeLanTransfers} 项`)
  }
  if (activity.monitorRunning) {
    runningItems.push('后台开播监控')
  }
  if (activity.relayStreaming) {
    runningItems.push('直播转播')
  }

  return {
    title: 'OBA 直播工具已最小化到系统托盘',
    body:
      runningItems.length > 0
        ? `后台将继续运行（${runningItems.join('、')}）。点击托盘图标恢复窗口，右键托盘图标可退出程序。`
        : '程序仍在后台运行。点击托盘图标恢复窗口，右键托盘图标可退出程序。',
  }
}

export function formatBusyQuitDialog(activity: BackgroundActivitySummary): {
  title: string
  message: string
  detail: string
  buttons: [string, string]
  defaultId: number
  cancelId: number
} {
  const items: string[] = []
  if (activity.activeRecordings > 0) {
    items.push(`• 正在录制 ${activity.activeRecordings} 路直播`)
  }
  if (activity.activePostProcesses > 0) {
    items.push(`• 正在转封装 ${activity.activePostProcesses} 个素材`)
  }
  if (activity.activeLanTransfers > 0) {
    items.push(`• 正在进行 ${activity.activeLanTransfers} 项局域网传输`)
  }

  return {
    title: '确认退出 OBA 直播工具',
    message: '当前仍有后台任务正在进行',
    detail: `${items.join('\n')}\n\n建议最小化到系统托盘继续运行；若立即退出，程序会先安全停止当前任务并释放资源。`,
    buttons: ['最小化到托盘', '安全停止并退出'],
    defaultId: 0,
    cancelId: 0,
  }
}

function blendBgraPixel(
  target: Buffer,
  offset: number,
  srcB: number,
  srcG: number,
  srcR: number,
  alpha: number,
): void {
  const clamped = Math.max(0, Math.min(1, alpha))
  if (clamped >= 1) {
    target[offset] = srcB
    target[offset + 1] = srcG
    target[offset + 2] = srcR
    target[offset + 3] = 255
    return
  }
  if (clamped <= 0) return

  const dstB = target[offset]
  const dstG = target[offset + 1]
  const dstR = target[offset + 2]
  const dstA = target[offset + 3] / 255
  const outA = clamped + dstA * (1 - clamped)
  if (outA <= 0) return

  target[offset] = Math.round((srcB * clamped + dstB * dstA * (1 - clamped)) / outA)
  target[offset + 1] = Math.round((srcG * clamped + dstG * dstA * (1 - clamped)) / outA)
  target[offset + 2] = Math.round((srcR * clamped + dstR * dstA * (1 - clamped)) / outA)
  target[offset + 3] = Math.round(outA * 255)
}

export function applyRecordingBadgeToBgra(bitmap: Buffer, width: number, height: number): Buffer {
  const output = Buffer.from(bitmap)
  if (width <= 0 || height <= 0 || output.length < width * height * 4) {
    return output
  }

  const minDim = Math.min(width, height)
  const outerRadius = Math.max(3, Math.round(minDim * 0.22))
  const ringWidth = Math.max(1.2, minDim * 0.06)
  const innerRadius = Math.max(2, outerRadius - ringWidth)
  const cx = width - outerRadius - 1
  const cy = height - outerRadius - 1

  const ringB = 0x2a
  const ringG = 0x17
  const ringR = 0x0f
  const dotB = 0x81
  const dotG = 0xb9
  const dotR = 0x10

  const minX = Math.max(0, Math.floor(cx - outerRadius - 1))
  const maxX = Math.min(width - 1, Math.ceil(cx + outerRadius + 1))
  const minY = Math.max(0, Math.floor(cy - outerRadius - 1))
  const maxY = Math.min(height - 1, Math.ceil(cy + outerRadius + 1))

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const dist = Math.hypot(x - cx, y - cy)
      if (dist > outerRadius + 0.5) continue
      const offset = (y * width + x) * 4

      if (dist <= innerRadius - 0.5) {
        output[offset] = dotB
        output[offset + 1] = dotG
        output[offset + 2] = dotR
        output[offset + 3] = 255
      } else if (dist <= innerRadius + 0.5) {
        const t = innerRadius + 0.5 - dist
        output[offset] = Math.round(dotB * t + ringB * (1 - t))
        output[offset + 1] = Math.round(dotG * t + ringG * (1 - t))
        output[offset + 2] = Math.round(dotR * t + ringR * (1 - t))
        output[offset + 3] = 255
      } else if (dist <= outerRadius - 0.5) {
        output[offset] = ringB
        output[offset + 1] = ringG
        output[offset + 2] = ringR
        output[offset + 3] = 255
      } else {
        blendBgraPixel(output, offset, ringB, ringG, ringR, outerRadius + 0.5 - dist)
      }
    }
  }

  return output
}
