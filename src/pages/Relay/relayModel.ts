import type { RelayServiceStatus } from 'shared/electron-api'

export type RelayPhase =
  | 'unsupported'
  | 'idle'
  | 'starting'
  | 'resolving'
  | 'awaiting_obs'
  | 'streaming'
  | 'paused'
  | 'error'

export type RelayFailureKind =
  | 'port_conflict'
  | 'offline'
  | 'auth_required'
  | 'proxy_required'
  | 'unsupported_url'
  | 'transcode_failed'
  | 'service_timeout'
  | 'unknown'

export type RelayRecoveryAction =
  | 'open_cookie'
  | 'open_proxy'
  | 'switch_transcode'
  | 'change_port'
  | 'retry'

export interface RelayTelemetry {
  bytesPerSec: number
  streamUptimeSec: number
  activeClients: number
  effectiveMode: 'flv' | 'hls' | 'transcode' | null
  codec: string
  hevc: boolean
}

export interface RelayFailure {
  kind: RelayFailureKind
  summary: string
  detail: string
  recovery: RelayRecoveryAction
}

export interface RelayViewModel {
  phase: RelayPhase
  dirty: boolean
  busyLabel: string | null
  failure: RelayFailure | null
  telemetry: RelayTelemetry
  primaryAction: {
    kind: 'start' | 'apply_switch' | 'resume' | 'resolve'
    label: string
  }
}

const OUTPUT_MODE_LABELS: Record<string, string> = {
  auto: '自动',
  flv: 'FLV 直通',
  hls: 'HLS 代理',
  transcode: 'H.264 转码',
}

export function formatOutputModeLabel(mode: string | undefined): string {
  if (!mode) return '-'
  return OUTPUT_MODE_LABELS[mode] ?? mode
}

export function formatThroughput(bytesPerSec: number | undefined): string {
  const value = bytesPerSec ?? 0
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB/s`
  if (value >= 1024) return `${Math.round(value / 1024)} KB/s`
  if (value > 0) return `${value} B/s`
  return '0 KB/s'
}

export function formatDuration(seconds: number | undefined): string {
  const total = Math.max(0, Math.floor(seconds ?? 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`
}

export function phaseBadgeLabel(phase: RelayPhase): string {
  switch (phase) {
    case 'unsupported':
      return '暂不支持'
    case 'idle':
      return '未启动'
    case 'starting':
      return '启动中'
    case 'resolving':
      return '解析中'
    case 'awaiting_obs':
      return '等待 OBS'
    case 'streaming':
      return '转播中'
    case 'paused':
      return '已暂停'
    case 'error':
      return '需处理'
  }
}

export function recoveryActionLabel(action: RelayRecoveryAction): string {
  switch (action) {
    case 'open_cookie':
      return '去填写 Cookie'
    case 'open_proxy':
      return '去配置上游代理'
    case 'switch_transcode':
      return '切换为 H.264 转码'
    case 'change_port':
      return '更换端口'
    case 'retry':
      return '重试'
  }
}

function normalizeEffectiveMode(value: string | undefined): RelayTelemetry['effectiveMode'] {
  if (value === 'flv' || value === 'hls' || value === 'transcode') return value
  return null
}

function buildFailure(status: RelayServiceStatus | null, phase: RelayPhase): RelayFailure | null {
  if (phase === 'unsupported') return null
  const result = status?.data?.result
  if (status?.errorCode === 'invalid-service' || status?.errorCode === 'startup') {
    const port = status.port ?? 5000
    return {
      kind: 'port_conflict',
      summary: `端口 ${port} 已被其他程序占用，无法启动或连接转播服务。`,
      detail: status.error || '',
      recovery: 'change_port',
    }
  }
  if (status?.errorCode === 'resource-missing') {
    return {
      kind: 'unknown',
      summary: status.error || '缺少转播运行文件，请检查安装包完整性。',
      detail: status.error || '',
      recovery: 'retry',
    }
  }
  if (status?.errorCode === 'timeout') {
    return {
      kind: 'service_timeout',
      summary: '等待转播服务响应超时，可能正在拉取或解析上游流。',
      detail: status.error || '',
      recovery: 'retry',
    }
  }
  if (status?.error && status.state === 'unknown') {
    return {
      kind: 'unknown',
      summary: status.error,
      detail: status.error,
      recovery: 'retry',
    }
  }
  if (
    status?.serviceRunning &&
    status.data?.stream_enabled &&
    result &&
    (!result.ok || !result.is_live)
  ) {
    const detail = result.error || ''
    if (
      result.error_code === 'offline' ||
      (result.ok === false && result.is_live === false && !result.error_code)
    ) {
      return {
        kind: 'offline',
        summary: '当前直播间未开播或尚未输出流，可开播后点击重试。',
        detail,
        recovery: 'retry',
      }
    }
    if (result.error_code === 'auth_required') {
      return {
        kind: 'auth_required',
        summary: '平台需要登录态或触发风控，请补充 Cookie 后重试。',
        detail,
        recovery: 'open_cookie',
      }
    }
    if (result.error_code === 'proxy_required') {
      return {
        kind: 'proxy_required',
        summary: '上游连接失败或超时，若为海外平台请检查上游代理设置。',
        detail,
        recovery: 'open_proxy',
      }
    }
    if (result.error_code === 'unsupported_url') {
      return {
        kind: 'unsupported_url',
        summary: '暂未识别该链接格式，请核对直播间地址或直接填写 .flv/.m3u8。',
        detail,
        recovery: 'retry',
      }
    }
    if (result.error_code === 'transcode_failed') {
      return {
        kind: 'transcode_failed',
        summary: '转码输出异常，可尝试切换模式或重试。',
        detail,
        recovery: 'switch_transcode',
      }
    }
    return {
      kind: 'unknown',
      summary: detail || '直播源解析失败，请检查地址、开播状态或网络。',
      detail,
      recovery: 'retry',
    }
  }
  if (status?.error && status.errorCode !== 'refused') {
    return {
      kind: 'unknown',
      summary: status.error,
      detail: status.error,
      recovery: 'retry',
    }
  }
  return null
}

function resolvePhase(status: RelayServiceStatus | null, loadingAction: string | null): RelayPhase {
  if (status?.supported === false) return 'unsupported'
  if (loadingAction === 'save-start') {
    return status?.serviceRunning ? 'resolving' : 'starting'
  }
  if (loadingAction === 'resolve') return 'resolving'
  if (status?.state === 'starting') return 'starting'
  if (
    status?.state === 'unknown' ||
    status?.errorCode === 'invalid-service' ||
    status?.errorCode === 'startup' ||
    status?.errorCode === 'resource-missing'
  ) {
    return 'error'
  }
  if (!status?.serviceRunning || !status.data) return 'idle'
  if (!status.data.stream_enabled) return 'paused'
  const result = status.data.result
  if (result && !result.ok) return 'error'
  if (result?.ok && !result.is_live) return 'error'
  if (result?.ok && result.is_live) {
    return status.data.active_clients > 0 ? 'streaming' : 'awaiting_obs'
  }
  return 'awaiting_obs'
}

export function deriveRelayViewModel(
  status: RelayServiceStatus | null,
  options: { loadingAction: string | null; formDirty: boolean },
  nowMs = Date.now(),
): RelayViewModel {
  const { loadingAction, formDirty } = options
  const phase = resolvePhase(status, loadingAction)
  const data = status?.data
  const result = data?.result

  const streamStartedAt = data?.stream_started_at
  const streamUptimeSec =
    data?.stream_enabled && typeof streamStartedAt === 'number'
      ? Math.max(0, Math.floor(nowMs / 1000 - streamStartedAt))
      : 0

  const telemetry: RelayTelemetry = {
    bytesPerSec: data?.bytes_per_sec ?? 0,
    streamUptimeSec,
    activeClients: data?.active_clients ?? 0,
    effectiveMode: normalizeEffectiveMode(result?.selected_type),
    codec: result?.codec ?? '',
    hevc: Boolean(result?.hevc),
  }

  let primaryAction: RelayViewModel['primaryAction']
  if (phase === 'awaiting_obs' || phase === 'streaming') {
    primaryAction = formDirty
      ? { kind: 'apply_switch', label: '应用并切换' }
      : { kind: 'resolve', label: '重新解析' }
  } else if (phase === 'paused') {
    primaryAction = formDirty
      ? { kind: 'apply_switch', label: '应用并开始转播' }
      : { kind: 'resume', label: '恢复输出' }
  } else {
    primaryAction = { kind: 'start', label: '开始转播' }
  }

  let busyLabel: string | null = null
  if (loadingAction === 'save-start') {
    busyLabel = status?.serviceRunning ? '正在解析直播间...' : '正在启动服务...'
  } else if (loadingAction === 'resolve') {
    busyLabel = '正在重新解析...'
  } else if (loadingAction === 'resume') {
    busyLabel = '正在恢复输出...'
  } else if (loadingAction === 'stop') {
    busyLabel = '正在停止输出...'
  } else if (loadingAction === 'shutdown') {
    busyLabel = '正在关闭服务...'
  } else if (loadingAction === 'set-port') {
    busyLabel = '正在切换端口...'
  } else if (loadingAction === 'clear-cookie') {
    busyLabel = '正在清除 Cookie...'
  }

  return {
    phase,
    dirty: formDirty,
    busyLabel,
    failure: buildFailure(status, phase),
    telemetry,
    primaryAction,
  }
}
