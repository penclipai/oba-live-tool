import type {
  AssetDirectoryInfo,
  AssetScanSummary,
  AssetSortKey,
  MediaAsset,
  RecorderAddTaskInput,
  RecorderRoomState,
  RecorderRoomTask,
  RecorderServiceStatus,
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

export function roomDisplayName(task: RecorderRoomTask): string {
  return task.custom_name || task.anchor_name || task.platform || task.room_url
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

export interface RecorderSummary {
  recordingCount: number
  monitoringCount: number
  pausedCount: number
  errorCount: number
  postProcessCount: number
  diskLow: boolean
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
    } else if (task.state === 'monitoring') {
      monitoringCount += 1
    } else if (task.state === 'error') {
      errorCount += 1
    } else {
      pausedCount += 1
    }
  }
  const disk = status?.data?.disk
  const freeBytes = disk?.free_bytes ?? 0
  return {
    recordingCount,
    monitoringCount,
    pausedCount,
    errorCount,
    postProcessCount: status?.data?.active_post_processes ?? 0,
    diskLow: Boolean(disk?.disk_low),
    freeBytes,
    freeLabel: disk ? `剩余 ${formatBytes(freeBytes)}` : '待检测磁盘',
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
