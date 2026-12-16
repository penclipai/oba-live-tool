import type {
  AssetDirectoryInfo,
  AssetScanSummary,
  AssetSortKey,
  MediaAsset,
  RecorderAddTaskInput,
  RecorderRoomState,
  RecorderRoomTask,
  RecorderServiceStatus,
  RecorderSnapshot,
} from 'shared/electron-api'
import { detectRelayPlatform } from '../Relay/platformMatcher'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let val = bytes
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

export function formatBitrate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 KB/s'
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
}

export function formatDurationSec(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const h = Math.floor(safe / 3600)
  const m = Math.floor((safe % 3600) / 60)
  const s = safe % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${mm}:${ss}`
  }
  return `${mm}:${ss}`
}

export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const h = Math.floor(safe / 3600)
  const m = Math.floor((safe % 3600) / 60)
  const s = Math.floor(safe % 60)
  const tenths = Math.floor((safe - Math.floor(safe)) * 10)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${tenths}`
}

export function parseTimecode(raw: string): number | null {
  const text = raw.trim()
  if (!text) return null
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const val = Number.parseFloat(text)
    return Number.isFinite(val) && val >= 0 ? val : null
  }
  const parts = text.split(':')
  if (parts.length < 2 || parts.length > 3) return null
  const nums = parts.map(part => Number.parseFloat(part))
  if (nums.some(n => !Number.isFinite(n) || n < 0)) return null
  if (parts.length === 2) {
    return nums[0] * 60 + nums[1]
  }
  return nums[0] * 3600 + nums[1] * 60 + nums[2]
}

export function parseBatchRoomLines(
  rawText: string,
  defaultQuality = 'OD',
): { valid: RecorderAddTaskInput[]; invalid: string[] } {
  const valid: RecorderAddTaskInput[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    let url = line
    let customName = ''
    const match = /^(\S+)\s*[,|]\s*(.+)$/.exec(line)
    if (match) {
      url = match[1].trim()
      customName = match[2].trim()
    }
    if (seen.has(url)) continue
    const detected = detectRelayPlatform(url)
    if (detected.kind === 'empty' || detected.kind === 'unsupported') {
      invalid.push(line)
      continue
    }
    seen.add(url)
    valid.push({
      room_url: url,
      ...(customName ? { custom_name: customName } : {}),
      quality: defaultQuality,
      monitor_enabled: true,
    })
  }
  return { valid, invalid }
}

export interface MonitorHealthInfo {
  status: 'stopped' | 'error' | 'delayed' | 'starting' | 'healthy'
  label: string
  detail: string
}

export function deriveMonitorHealth(
  data: RecorderSnapshot | null,
  nowSec = Date.now() / 1000,
): MonitorHealthInfo {
  if (!data) {
    return { status: 'stopped', label: '巡检未就绪', detail: '后台录制服务尚未返回状态' }
  }
  const watched = data.tasks.filter(t => t.monitor_enabled || t.notify_enabled)
  if (watched.length === 0) {
    return { status: 'stopped', label: '暂无启用巡检', detail: '' }
  }
  if (data.monitor_error) {
    return {
      status: 'error',
      label: `巡检异常 · ${watched.length}`,
      detail: data.monitor_error,
    }
  }
  if (!data.monitor_running) {
    return {
      status: 'stopped',
      label: `巡检未运行 · ${watched.length}`,
      detail: '已启用监控房间但后台巡检未启动',
    }
  }
  const pollInterval = Math.max(10, data.settings?.poll_interval_sec ?? 60)
  const staleThreshold = Math.max(pollInterval * 2 + 15, 45)
  const heartbeat = data.monitor_heartbeat_at ?? 0
  const hasStalledProbe = watched.some(
    t =>
      t.last_checked_at != null &&
      nowSec - t.last_checked_at > staleThreshold &&
      (t.last_check_completed_at == null || t.last_check_completed_at < t.last_checked_at),
  )
  if ((heartbeat > 0 && nowSec - heartbeat > staleThreshold) || hasStalledProbe) {
    const lag =
      heartbeat > 0
        ? Math.round(nowSec - heartbeat)
        : Math.max(
            0,
            Math.round(
              Math.max(
                ...watched.map(t => (t.last_checked_at != null ? nowSec - t.last_checked_at : 0)),
              ),
            ),
          )
    return {
      status: 'delayed',
      label: `巡检延迟 · ${watched.length}`,
      detail: `最近巡检响应距今 ${lag} 秒，超出常规周期`,
    }
  }
  const uncheckedCount = watched.filter(t =>
    t.last_check_completed_at !== undefined
      ? t.last_check_completed_at == null
      : t.last_checked_at == null,
  ).length
  if (uncheckedCount > 0) {
    return {
      status: 'starting',
      label: `自动巡检 · ${watched.length}（${uncheckedCount} 待首检）`,
      detail: `仍有 ${uncheckedCount} 个房间等待首次巡检结果`,
    }
  }
  return {
    status: 'healthy',
    label: `自动巡检 · ${watched.length}`,
    detail: heartbeat > 0 ? `最近心跳：${new Date(heartbeat * 1000).toLocaleTimeString()}` : '',
  }
}

export function roomDisplayName(task: RecorderRoomTask): string {
  return task.custom_name || task.anchor_name || task.platform || task.room_url
}

export type RoomMode = 'record' | 'record_notify' | 'notify' | 'paused'

export const ROOM_MODE_OPTIONS: ReadonlyArray<{
  value: RoomMode
  label: string
  description: string
}> = [
  { value: 'record', label: '自动录制', description: '开播自动录制，不推通知' },
  { value: 'record_notify', label: '录制 + 通知', description: '开播自动录制并推 PushPlus' },
  { value: 'notify', label: '仅通知', description: '只检测开播并推送，不录制' },
  { value: 'paused', label: '已暂停', description: '暂停巡检、录制与通知' },
]

export function deriveRoomMode(
  task: Pick<RecorderRoomTask, 'monitor_enabled' | 'notify_enabled'>,
): RoomMode {
  if (task.monitor_enabled && task.notify_enabled) return 'record_notify'
  if (task.monitor_enabled) return 'record'
  if (task.notify_enabled) return 'notify'
  return 'paused'
}

export function roomModeToFlags(mode: RoomMode): {
  monitor_enabled: boolean
  notify_enabled: boolean
} {
  switch (mode) {
    case 'record':
      return { monitor_enabled: true, notify_enabled: false }
    case 'record_notify':
      return { monitor_enabled: true, notify_enabled: true }
    case 'notify':
      return { monitor_enabled: false, notify_enabled: true }
    default:
      return { monitor_enabled: false, notify_enabled: false }
  }
}

export function roomStateLabel(state: RecorderRoomState): string {
  switch (state) {
    case 'recording':
      return '录制中'
    case 'monitoring':
      return '监听中'
    case 'starting':
      return '准备录制'
    case 'stopping':
      return '正在停止'
    case 'error':
      return '异常'
    default:
      return '已暂停'
  }
}

export function roomWriteHealthLabel(
  task: Pick<RecorderRoomTask, 'state' | 'write_health'>,
): string {
  if (task.state === 'recording') {
    if (task.write_health === 'stalled') return '写入停滞'
    if (task.write_health === 'connecting') return '正在连接'
    return '录制中'
  }
  return roomStateLabel(task.state)
}

export function isHevcCodec(codec?: string | null): boolean {
  const normalized = (codec ?? '').trim().toLowerCase()
  return (
    normalized === 'h265' || normalized === 'hevc' || normalized === 'hev1' || normalized === 'hvc1'
  )
}

export interface RecorderSummary {
  recordingCount: number
  monitoringCount: number
  pausedCount: number
  errorCount: number
  postProcessCount: number
  diskLow: boolean
  diskUnavailable: boolean
  diskError: string
  freeBytes: number
  freeLabel: string
}

export function deriveRecorderSummary(status: RecorderServiceStatus | null): RecorderSummary {
  const tasks = status?.data?.tasks ?? []
  let recordingCount = 0
  let monitoringCount = 0
  let pausedCount = 0
  let errorCount = 0
  for (const task of tasks) {
    if (task.state === 'recording' || task.state === 'starting' || task.state === 'stopping') {
      recordingCount += 1
    } else if (task.state === 'error') {
      errorCount += 1
    } else if (task.state === 'monitoring' || task.monitor_enabled || task.notify_enabled) {
      monitoringCount += 1
    } else {
      pausedCount += 1
    }
  }
  const disk = status?.data?.disk
  const freeBytes = disk?.free_bytes ?? 0
  const diskUnavailable = disk?.disk_state === 'unavailable'
  const diskError = disk?.disk_error ?? ''
  return {
    recordingCount,
    monitoringCount,
    pausedCount,
    errorCount,
    postProcessCount: status?.data?.active_post_processes ?? 0,
    diskLow: Boolean(disk?.disk_low),
    diskUnavailable,
    diskError,
    freeBytes,
    freeLabel: diskUnavailable
      ? '磁盘不可用'
      : disk
        ? `剩余 ${formatBytes(freeBytes)}`
        : '待检测磁盘',
  }
}

export const ASSET_SORT_OPTIONS: ReadonlyArray<{ value: AssetSortKey; label: string }> = [
  { value: 'created_desc', label: '最新创建' },
  { value: 'created_asc', label: '最早创建' },
  { value: 'size_desc', label: '文件最大' },
  { value: 'size_asc', label: '文件最小' },
  { value: 'duration_desc', label: '时长最长' },
  { value: 'title_asc', label: '名称排序' },
]

export interface AssetBreadcrumbItem {
  label: string
  directoryId?: string
  folderPath?: string
}

export function buildAssetBreadcrumbs(
  directories: AssetDirectoryInfo[],
  directoryId?: string,
  folderPath?: string,
): AssetBreadcrumbItem[] {
  const crumbs: AssetBreadcrumbItem[] = [{ label: '全部素材' }]
  if (!directoryId && !folderPath) return crumbs

  const targetDir =
    directories.find(d => d.id === directoryId) ??
    directories.find(d =>
      folderPath ? d.subfolders.some(s => s.path === folderPath) || d.path === folderPath : false,
    )
  if (!targetDir) return crumbs

  crumbs.push({ label: targetDir.name, directoryId: targetDir.id })
  if (!folderPath || folderPath === targetDir.path) return crumbs

  const matchedSub = targetDir.subfolders.find(s => s.path === folderPath)
  if (!matchedSub) return crumbs

  const segments = matchedSub.relative_path.split('/').filter(Boolean)
  let accRel = ''
  for (const seg of segments) {
    accRel = accRel ? `${accRel}/${seg}` : seg
    const node = targetDir.subfolders.find(s => s.relative_path === accRel)
    crumbs.push({
      label: seg,
      directoryId: targetDir.id,
      folderPath: node?.path ?? folderPath,
    })
  }
  return crumbs
}

export interface FolderPickerNode {
  path: string
  label: string
  depth: number
  directoryId: string
  isRoot: boolean
  assetCount: number
}

export function buildFolderPickerNodes(directories: AssetDirectoryInfo[]): FolderPickerNode[] {
  const nodes: FolderPickerNode[] = []
  for (const dir of directories) {
    if (!dir.accessible) continue
    nodes.push({
      path: dir.path,
      label: dir.name,
      depth: 0,
      directoryId: dir.id,
      isRoot: true,
      assetCount: dir.direct_count,
    })
    for (const sub of dir.subfolders) {
      nodes.push({
        path: sub.path,
        label: sub.name,
        depth: sub.depth,
        directoryId: dir.id,
        isRoot: false,
        assetCount: sub.direct_count,
      })
    }
  }
  return nodes
}

export function formatScanSummaryToast(scan: AssetScanSummary): string {
  const parts: string[] = []
  if (scan.added > 0) parts.push(`新增 ${scan.added}`)
  if (scan.updated > 0) parts.push(`更新 ${scan.updated}`)
  if (scan.removed > 0) parts.push(`清理失效 ${scan.removed}`)
  if (scan.corrupted > 0) parts.push(`异常 ${scan.corrupted}`)
  const head =
    parts.length > 0 ? `刷新完成：${parts.join('，')}` : `目录已是最新（${scan.unchanged} 条素材）`
  if (scan.offline_directories > 0) {
    return `${head}，${scan.offline_directories} 个目录离线已跳过`
  }
  return head
}

export function summarizeAssets(assets: MediaAsset[]) {
  let totalBytes = 0
  let totalDurationSec = 0
  let missingCount = 0
  for (const item of assets) {
    totalBytes += item.size_bytes
    totalDurationSec += item.duration_sec
    if (!item.file_exists) missingCount += 1
  }
  return {
    count: assets.length,
    totalBytes,
    totalDurationSec,
    missingCount,
  }
}
