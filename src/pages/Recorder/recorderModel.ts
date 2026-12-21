import type {
  AssetDateRange,
  AssetDirectoryInfo,
  AssetScanSummary,
  AssetSortKey,
  MediaAsset,
  PreservedDirectoryInfo,
  RecorderAddTaskInput,
  RecorderRoomState,
  RecorderRoomTask,
  RecorderServiceStatus,
  RecorderSnapshot,
  RemuxBatchResult,
  UnmanagedAssetsInfo,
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
  { value: 'duration_asc', label: '时长最短' },
  { value: 'title_asc', label: '名称 A-Z' },
  { value: 'title_desc', label: '名称 Z-A' },
  { value: 'container_asc', label: '格式 A-Z' },
  { value: 'container_desc', label: '格式 Z-A' },
]

export const ASSET_DATE_RANGE_OPTIONS: ReadonlyArray<{
  value: AssetDateRange | ''
  label: string
}> = [
  { value: '', label: '全部时间' },
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
]

// Grid tiles are 9:16 posters. The size is the narrowest a poster may get, in px;
// columns then stretch to fill the row. useRecorderStore repeats these bounds.
export const ASSET_GRID_SIZE_MIN = 88
export const ASSET_GRID_SIZE_MAX = 200
export const ASSET_GRID_SIZE_DEFAULT = 104
export const ASSET_GRID_SIZE_STEP = 16
export type AssetGridTier = 'compact' | 'normal' | 'large'

export function clampAssetGridSize(raw: number): number {
  if (!Number.isFinite(raw)) return ASSET_GRID_SIZE_DEFAULT
  return Math.min(ASSET_GRID_SIZE_MAX, Math.max(ASSET_GRID_SIZE_MIN, Math.round(raw)))
}

export function assetGridTier(size: number): AssetGridTier {
  if (size <= 92) return 'compact'
  if (size >= 160) return 'large'
  return 'normal'
}

export function formatAssetGridSizeLabel(size: number): string {
  const tier = assetGridTier(size)
  if (tier === 'compact') return '极简'
  if (size < ASSET_GRID_SIZE_DEFAULT) return '小'
  if (tier === 'large') return '大'
  return '标准'
}

export const ASSET_POSTER_RATIO = 9 / 16
export type AssetPosterFit = 'cover' | 'contain'

/**
 * A poster fills its 9:16 frame while that crops at most about a fifth of the
 * picture (9:16 through 2:3 and tall phone screens). Anything further from
 * 9:16, such as 3:4, square or landscape, is shown whole instead.
 */
export function assetPosterFit(width: number, height: number): AssetPosterFit {
  if (!(width > 0) || !(height > 0)) return 'cover'
  const ratio = width / height
  const visible =
    ratio > ASSET_POSTER_RATIO ? ASSET_POSTER_RATIO / ratio : ratio / ASSET_POSTER_RATIO
  return visible >= 0.78 ? 'cover' : 'contain'
}

export type AssetSortableColumn = 'title' | 'container' | 'duration' | 'size' | 'created'

export function updateAssetSelection(
  assets: readonly Pick<MediaAsset, 'id'>[],
  selectedIds: string[],
  id: string,
  checked: boolean,
  rangeStart?: string | null,
): string[] {
  if (rangeStart && rangeStart !== id && selectedIds.length > 0) {
    const start = assets.findIndex(item => item.id === rangeStart)
    const end = assets.findIndex(item => item.id === id)
    if (start >= 0 && end >= 0) {
      const range = assets.slice(Math.min(start, end), Math.max(start, end) + 1)
      const rangeIds = new Set(range.map(item => item.id))
      // FFmpeg concatenates in selection order. Keep a Shift range contiguous even when selected backwards.
      const rest = selectedIds.filter(item => !rangeIds.has(item))
      return checked ? [...rest, ...rangeIds] : rest
    }
  }
  return checked
    ? Array.from(new Set([...selectedIds, id]))
    : selectedIds.filter(item => item !== id)
}

export function toggleAssetColumnSort(
  currentSort: AssetSortKey | undefined,
  column: AssetSortableColumn,
): AssetSortKey {
  const cur = currentSort || 'created_desc'
  switch (column) {
    case 'created':
      return cur === 'created_desc' ? 'created_asc' : 'created_desc'
    case 'size':
      return cur === 'size_desc' ? 'size_asc' : 'size_desc'
    case 'duration':
      return cur === 'duration_desc' ? 'duration_asc' : 'duration_desc'
    case 'title':
      return cur === 'title_asc' ? 'title_desc' : 'title_asc'
    case 'container':
      return cur === 'container_asc' ? 'container_desc' : 'container_asc'
  }
}

export function resolveAssetTimestampSec(
  asset: Pick<MediaAsset, 'created_at' | 'file_mtime_ns'>,
): number {
  if (Number.isFinite(asset.created_at) && asset.created_at > 0) {
    return asset.created_at
  }
  if (Number.isFinite(asset.file_mtime_ns) && asset.file_mtime_ns > 0) {
    return asset.file_mtime_ns / 1e9
  }
  return 0
}

export function formatAssetDate(
  asset: Pick<MediaAsset, 'created_at' | 'file_mtime_ns'>,
  nowDate = new Date(),
): string {
  const tsSec = resolveAssetTimestampSec(asset)
  if (tsSec <= 0) return '--'
  const d = new Date(tsSec * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const mdHm = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.getFullYear() === nowDate.getFullYear()) {
    return mdHm
  }
  return `${d.getFullYear()}-${mdHm}`
}

export function formatAssetDateFull(
  asset: Pick<MediaAsset, 'created_at' | 'file_mtime_ns' | 'source'>,
): string {
  const tsSec = resolveAssetTimestampSec(asset)
  if (tsSec <= 0) return '时间未知'
  const d = new Date(tsSec * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const verb =
    asset.source === 'clip'
      ? '剪辑于'
      : asset.source === 'merged'
        ? '合并于'
        : asset.source === 'recorded'
          ? '录制于'
          : '创建于'
  return `${verb} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function formatResolutionLabel(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return ''
  }
  const shortSide = Math.min(width, height)
  const longSide = Math.max(width, height)
  if (shortSide >= 2160 || longSide >= 3840) return '4K'
  if (shortSide >= 1440 || longSide >= 2560) return '2K'
  if (shortSide >= 1080) return '1080P'
  if (shortSide >= 720) return '720P'
  return `${width}×${height}`
}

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
  isRecordingRoot?: boolean
  diskFreeBytes?: number | null
  diskTotalBytes?: number | null
  diskState?: AssetDirectoryInfo['disk_state']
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
      isRecordingRoot: dir.is_default,
      diskFreeBytes: dir.disk_free_bytes,
      diskTotalBytes: dir.disk_total_bytes,
      diskState: dir.disk_state,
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

export function formatDirectoryFreeSpace(dir: {
  accessible?: boolean
  disk_free_bytes?: number | null
  disk_state?: AssetDirectoryInfo['disk_state']
}): string {
  if (dir.accessible === false || dir.disk_state === 'unavailable') return '离线'
  if (typeof dir.disk_free_bytes !== 'number' || !Number.isFinite(dir.disk_free_bytes)) {
    return '空间未知'
  }
  return `剩余 ${formatBytes(dir.disk_free_bytes)}`
}

export function directoryDiskTone(
  diskState?: AssetDirectoryInfo['disk_state'],
): 'ok' | 'low' | 'critical' | 'unavailable' {
  if (diskState === 'low' || diskState === 'critical' || diskState === 'unavailable') {
    return diskState
  }
  return 'ok'
}

export function formatDirectoryDiskTooltip(dir: AssetDirectoryInfo): string {
  const free = typeof dir.disk_free_bytes === 'number' ? formatBytes(dir.disk_free_bytes) : '未知'
  const total =
    typeof dir.disk_total_bytes === 'number' ? formatBytes(dir.disk_total_bytes) : '未知'
  const stateLabel =
    dir.accessible === false || dir.disk_state === 'unavailable'
      ? '离线或无法读取磁盘空间'
      : dir.disk_state === 'critical'
        ? '剩余空间严重不足'
        : dir.disk_state === 'low'
          ? '剩余空间偏低'
          : '空间充足'
  return `${dir.path}\n剩余 ${free} / 共 ${total}\n${stateLabel}`
}

export function canRemoveLibraryDirectory(dir: Pick<AssetDirectoryInfo, 'is_default'>): boolean {
  return !dir.is_default
}

export function shouldShowUnmanagedAssetsBanner(
  unmanaged: UnmanagedAssetsInfo | null | undefined,
  dismissedKey: string | null,
): boolean {
  if (!unmanaged || unmanaged.count <= 0 || unmanaged.suggested_paths.length === 0) return false
  const key = `${unmanaged.count}:${unmanaged.suggested_paths.join('|')}`
  return dismissedKey !== key
}

export function unmanagedAssetsBannerKey(
  unmanaged: UnmanagedAssetsInfo | null | undefined,
): string {
  if (!unmanaged) return ''
  return `${unmanaged.count}:${unmanaged.suggested_paths.join('|')}`
}

export function formatRecordingDirectorySwitchToast(
  recordingPath: string,
  preserved?: PreservedDirectoryInfo | null,
): string {
  if (preserved?.path) {
    return `已将录制目录切换为 ${recordingPath}，原路径「${preserved.name || preserved.path}」已保留在素材库中`
  }
  return `已将录制目录切换为 ${recordingPath}`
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

function assetPlatformLabel(asset: Pick<MediaAsset, 'platform' | 'source'>): string {
  return asset.platform || (asset.source === 'imported' ? '本地导入' : '直播')
}

export function formatAssetSubtitle(
  asset: Pick<MediaAsset, 'platform' | 'anchor_name' | 'source'>,
): string {
  const platformLabel = assetPlatformLabel(asset)
  const anchor = asset.anchor_name?.trim()
  if (!anchor) return platformLabel
  if (anchor === platformLabel || anchor.startsWith(platformLabel)) {
    return anchor
  }
  return `${platformLabel} · ${anchor}`
}

/**
 * One-word subtitle for grid tiles too narrow for "platform · anchor": the
 * anchor, or the platform when the anchor would only repeat the title above it.
 */
export function formatAssetSubtitleShort(
  asset: Pick<MediaAsset, 'platform' | 'anchor_name' | 'source' | 'title'>,
): string {
  const anchor = asset.anchor_name?.trim()
  if (!anchor || anchor === asset.title?.trim()) return assetPlatformLabel(asset)
  return anchor
}

export function buildWritingPreviewSrc(
  mediaBaseUrl: string,
  previewUrl: string,
  startSec = 0,
  nonce = 0,
): string {
  if (!previewUrl) return ''
  const base = `${mediaBaseUrl}${previewUrl.replace(/^\//, '')}`
  const params = new URLSearchParams()
  if (startSec > 0.05) params.set('t', startSec.toFixed(2))
  params.set('r', String(nonce))
  return `${base}?${params.toString()}`
}

export function writingPreviewStatusLabel(
  asset: Pick<MediaAsset, 'status' | 'preview_segment_count' | 'preview_segment_index'>,
): string {
  if (asset.status !== 'writing') return ''
  if ((asset.preview_segment_count ?? 0) > 1) {
    return `录制中 · 分段 ${(asset.preview_segment_index ?? 0) + 1}/${asset.preview_segment_count}`
  }
  return '录制中 · 边录边看'
}

export function buildWritingPreviewStatusUrl(mediaBaseUrl: string, assetId: string): string {
  return `${mediaBaseUrl}api/recorder/preview/${assetId}/status`
}

export function writingPreviewLatestOffset(durationSec: number, leadSec = 1.5): number {
  const duration = Number.isFinite(durationSec) ? Math.max(0, durationSec) : 0
  const lead = Number.isFinite(leadSec) ? Math.max(0, leadSec) : 1.5
  return Math.max(0, duration - lead)
}

export function writingPreviewDisplayDuration(
  recordedDurationSec: number,
  playbackDurationSec: number,
  assetDurationSec: number,
): number {
  return Math.max(
    0,
    Number.isFinite(recordedDurationSec) ? recordedDurationSec : 0,
    Number.isFinite(playbackDurationSec) ? playbackDurationSec : 0,
    Number.isFinite(assetDurationSec) ? assetDurationSec : 0,
  )
}

export const WRITING_PREVIEW_SEEK_EPSILON = 0.05
export const WRITING_PREVIEW_SEEK_DEDUP_MS = 400

export function writingPreviewSeekDisplayTime(
  previewStartSec: number,
  previewCurrentTime: number,
  dragSec: number | null,
): number {
  if (dragSec !== null && Number.isFinite(dragSec)) return Math.max(0, dragSec)
  const start = Number.isFinite(previewStartSec) ? previewStartSec : 0
  const current = Number.isFinite(previewCurrentTime) ? previewCurrentTime : 0
  return Math.max(0, start + current)
}

export function shouldCommitWritingPreviewSeek(
  nextSec: number,
  lastCommittedSec: number | null,
  lastCommittedAtMs: number,
  nowMs: number,
  epsilon = WRITING_PREVIEW_SEEK_EPSILON,
  windowMs = WRITING_PREVIEW_SEEK_DEDUP_MS,
): boolean {
  if (!Number.isFinite(nextSec) || nextSec < 0) return false
  if (lastCommittedSec === null || !Number.isFinite(lastCommittedSec)) return true
  if (Math.abs(nextSec - lastCommittedSec) > epsilon) return true
  return nowMs - lastCommittedAtMs > windowMs
}

export type WritingPreviewRestartReason =
  | 'seek'
  | 'refresh'
  | 'jump'
  | 'retry'
  | 'segment'
  | 'initial'

export function shouldResumeWritingPreviewAfterRestart(
  wasPlaying: boolean,
  reason: WritingPreviewRestartReason,
): boolean {
  if (reason === 'initial') return false
  if (reason === 'jump') return true
  return Boolean(wasPlaying)
}

const WRITING_PREVIEW_SEEK_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

export function isWritingPreviewSeekKey(key: string): boolean {
  return WRITING_PREVIEW_SEEK_KEYS.has(key)
}

export const REMUXABLE_VIDEO_CONTAINERS = new Set(['ts', 'flv', 'mkv', 'mov'])
export const AUDIO_ONLY_CONTAINERS = new Set(['mp3', 'm4a'])

export function canRemuxAssetToMp4(
  asset: Pick<MediaAsset, 'container' | 'status' | 'file_exists'>,
  reencodeH264 = false,
  isQueued = false,
): boolean {
  if (
    isQueued ||
    !asset.file_exists ||
    asset.status === 'writing' ||
    asset.status === 'processing'
  ) {
    return false
  }
  const c = (asset.container || '').trim().toLowerCase()
  if (!c || AUDIO_ONLY_CONTAINERS.has(c)) {
    return false
  }
  if (!reencodeH264) {
    return REMUXABLE_VIDEO_CONTAINERS.has(c)
  }
  return true
}

export function selectConvertibleAssets(
  assets: MediaAsset[],
  reencodeH264 = false,
  queuedRemuxIds?: ReadonlySet<string>,
): MediaAsset[] {
  return assets.filter(asset =>
    canRemuxAssetToMp4(asset, reencodeH264, queuedRemuxIds?.has(asset.id) ?? false),
  )
}

export function selectLeftoverTsAssets(
  assets: MediaAsset[],
  queuedRemuxIds?: ReadonlySet<string>,
): MediaAsset[] {
  return assets.filter(
    asset =>
      (asset.container || '').trim().toLowerCase() === 'ts' &&
      canRemuxAssetToMp4(asset, false, queuedRemuxIds?.has(asset.id) ?? false),
  )
}

export function leftoverTsBannerKey(tsAssets: MediaAsset[]): string {
  return tsAssets
    .map(asset => asset.id)
    .sort()
    .join('|')
}

export function formatRemuxQueueToast(res: RemuxBatchResult): {
  tone: 'success' | 'info' | 'error'
  message: string
} {
  if (!res.ok) {
    return {
      tone: 'error',
      message: res.error || '提交 MP4 转换队列失败',
    }
  }
  const queued = res.queuedIds.length
  const already = res.alreadyQueuedIds.length
  const skipped = res.skipped.length

  if (queued > 0) {
    const extras: string[] = []
    if (already > 0) extras.push(`${already} 项已在队列`)
    if (skipped > 0) extras.push(`跳过 ${skipped} 项`)
    const suffix = extras.length > 0 ? `（${extras.join('，')}）` : ''
    return {
      tone: 'success',
      message: `已加入 MP4 转换队列（${queued} 项），后台转换中${suffix}`,
    }
  }

  if (already > 0) {
    const suffix = skipped > 0 ? `，另有 ${skipped} 项不可转换已跳过` : ''
    return {
      tone: 'info',
      message: `${already} 项素材已在 MP4 转换队列中${suffix}`,
    }
  }

  if (skipped > 0) {
    return {
      tone: 'info',
      message: `选中素材暂不可转换为 MP4（已跳过 ${skipped} 项）`,
    }
  }

  return {
    tone: 'info',
    message: '没有需要转换为 MP4 的素材',
  }
}
