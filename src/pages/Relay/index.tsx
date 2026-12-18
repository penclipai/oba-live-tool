import {
  Check,
  ChevronDown,
  CircleHelp,
  ClipboardCopy,
  ClipboardPaste,
  ExternalLink,
  Eye,
  History,
  Loader2,
  Pin,
  PinOff,
  Play,
  Power,
  RefreshCw,
  Square,
  Trash2,
  Video,
  X,
} from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import type {
  RelayLogEntry,
  RelayPreviewResult,
  RelayServiceStatus,
  RelaySettings,
  RelayStatusPayload,
} from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useAccounts } from '@/hooks/useAccounts'
import { type RelayHistoryItem, useRelayHistory } from '@/hooks/useRelayHistory'
import { useRelayStore } from '@/hooks/useRelayStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import {
  buildRelayRoomLabel,
  formatRelayHistoryDisplayName,
  isGenericRelayLabel,
} from '@/utils/relayHistoryLabel'
import { detectRelayPlatform, RELAY_PLATFORMS } from './platformMatcher'
import {
  deriveRelayViewModel,
  formatDuration,
  formatOutputModeLabel,
  formatThroughput,
  phaseBadgeLabel,
  type RelayPhase,
  type RelayRecoveryAction,
  type RelayViewModel,
  recoveryActionLabel,
} from './relayModel'
import { panelOpenError, RelayUiState } from './relayUiState'

type RelayForm = Pick<
  RelaySettings,
  'room_url' | 'quality' | 'output_mode' | 'upstream_proxy' | 'transcode_preset'
> & {
  cookie: string
}

const defaultForm: RelayForm = {
  room_url: '',
  quality: 'OD',
  output_mode: 'auto',
  upstream_proxy: '',
  transcode_preset: 'veryfast',
  cookie: '',
}

const qualityOptions = [
  { value: 'OD', label: '原画' },
  { value: 'BD', label: '蓝光' },
  { value: 'UHD', label: '超清' },
  { value: 'HD', label: '高清' },
  { value: 'SD', label: '标清' },
  { value: 'LD', label: '流畅' },
]

const outputModeOptions = [
  { value: 'auto', label: '自动', description: '低延迟优先，H.265 自动切 HLS' },
  { value: 'flv', label: '强制 FLV', description: '直通低延迟，兼容标准 H.264' },
  { value: 'hls', label: 'HLS', description: '分片代理，兼容 H.265 流' },
  { value: 'transcode', label: '转码为 FLV', description: 'OBS 黑屏时使用，消耗 CPU' },
]

const presetOptions = [
  { value: 'ultrafast', label: '极速 (ultrafast)' },
  { value: 'veryfast', label: '平衡 (veryfast)' },
  { value: 'fast', label: '高质 (fast)' },
]

const MAX_RELAY_LOGS = 200
const MAX_QUICK_CHIPS = 5

function relayInvoke<Channel extends Parameters<typeof window.ipcRenderer.invoke>[0]>(
  ...args: Parameters<typeof window.ipcRenderer.invoke<Channel>>
) {
  return window.ipcRenderer.invoke(...args)
}

function formatTime(timestamp: number) {
  return new Date(timestamp * 1000).toLocaleTimeString()
}

function logKey(log: RelayLogEntry) {
  if (typeof log.seq === 'number') return `seq:${log.seq}`
  return `${log.time}:${log.level}:${log.message}`
}

function isHttpLog(log: RelayLogEntry) {
  return log.category === 'http' || log.level.toLowerCase() === 'http'
}

function phaseBadgeVariant(phase: RelayPhase): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (phase === 'streaming') return 'default'
  if (phase === 'error' || phase === 'unsupported') return 'destructive'
  if (phase === 'awaiting_obs') return 'outline'
  return 'secondary'
}

function getLogLevelColor(level: string) {
  switch (level.toLowerCase()) {
    case 'error':
    case 'fatal':
      return 'font-medium text-destructive'
    case 'warn':
    case 'warning':
      return 'font-medium text-warning'
    case 'info':
      return 'text-muted-foreground'
    case 'http':
      return 'text-blue-600 dark:text-blue-400'
    default:
      return 'text-muted-foreground'
  }
}

function RelayLogPanel({ logs }: { logs: RelayLogEntry[] }) {
  const [logMessages, setLogMessages] = useState<RelayLogEntry[]>([])
  const autoScroll = useRelayStore(state => state.logAutoScroll)
  const setAutoScroll = useRelayStore(state => state.setLogAutoScroll)
  const expanded = useRelayStore(state => state.logExpanded)
  const setExpanded = useRelayStore(state => state.setLogExpanded)
  const onlyErrors = useRelayStore(state => state.logOnlyErrors)
  const setOnlyErrors = useRelayStore(state => state.setLogOnlyErrors)
  const showHttp = useRelayStore(state => state.logShowHttp)
  const setShowHttp = useRelayStore(state => state.setLogShowHttp)
  const seenLogKeysRef = useRef(new Set<string>())
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const autoScrollId = useId()
  const onlyErrorsId = useId()
  const showHttpId = useId()

  const businessLogs = useMemo(() => logMessages.filter(log => !isHttpLog(log)), [logMessages])

  const visibleLogs = useMemo(() => {
    return logMessages.filter(log => {
      if (!showHttp && isHttpLog(log)) return false
      if (onlyErrors && !['error', 'fatal', 'warn', 'warning'].includes(log.level.toLowerCase())) {
        return false
      }
      return true
    })
  }, [logMessages, onlyErrors, showHttp])

  const scrollToBottom = useCallback(() => {
    if (!autoScroll || !viewportRef.current) return
    requestAnimationFrame(() => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = viewportRef.current.scrollHeight
      }
    })
  }, [autoScroll])

  useEffect(() => {
    if (!expanded) {
      viewportRef.current = null
      return
    }
    viewportRef.current =
      scrollAreaRef.current?.querySelector<HTMLDivElement>('[data-radix-scroll-area-viewport]') ??
      null
    if (visibleLogs.length > 0) scrollToBottom()
  }, [expanded, visibleLogs, scrollToBottom])

  useEffect(() => {
    const freshLogs = logs.filter(log => !seenLogKeysRef.current.has(logKey(log)))
    if (freshLogs.length === 0) return

    for (const log of freshLogs) {
      seenLogKeysRef.current.add(logKey(log))
    }
    setLogMessages(prev => [...prev, ...freshLogs].slice(-MAX_RELAY_LOGS))
  }, [logs])

  const clearLogs = useCallback(() => {
    seenLogKeysRef.current = new Set(logs.map(logKey))
    setLogMessages([])
  }, [logs])

  const latestBusinessLog = businessLogs.at(-1)
  const errorCount = businessLogs.filter(log =>
    ['error', 'fatal'].includes(log.level.toLowerCase()),
  ).length

  return (
    <Collapsible open={expanded} onOpenChange={setExpanded}>
      <Card data-testid="relay-logs" className="overflow-hidden">
        <div className="flex h-10 min-w-0 items-center gap-2 px-3">
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="group shrink-0 gap-2 px-1"
              data-testid="relay-log-toggle"
            >
              <ChevronDown className="h-4 w-4 transition-transform group-data-[state=open]:rotate-180" />
              转播日志
              <span className="text-xs font-normal text-muted-foreground">
                {businessLogs.length} 条记录
              </span>
            </Button>
          </CollapsibleTrigger>
          {errorCount > 0 && (
            <span className="shrink-0 text-xs font-medium text-destructive">
              {errorCount} 条错误
            </span>
          )}
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-xs',
              latestBusinessLog
                ? getLogLevelColor(latestBusinessLog.level)
                : 'text-muted-foreground',
            )}
            title={latestBusinessLog?.message}
          >
            {latestBusinessLog?.message || '暂无日志，启动转播后会自动刷新。'}
          </span>
        </div>
        <CollapsibleContent>
          <div className="flex flex-wrap items-center justify-end gap-3 border-t px-3 py-1">
            <div className="flex items-center gap-1.5">
              <Switch id={onlyErrorsId} checked={onlyErrors} onCheckedChange={setOnlyErrors} />
              <Label
                htmlFor={onlyErrorsId}
                className="cursor-pointer text-xs text-muted-foreground"
              >
                仅看错误
              </Label>
            </div>
            <div className="flex items-center gap-1.5">
              <Switch id={showHttpId} checked={showHttp} onCheckedChange={setShowHttp} />
              <Label htmlFor={showHttpId} className="cursor-pointer text-xs text-muted-foreground">
                显示 HTTP 请求
              </Label>
            </div>
            <div className="flex items-center gap-1.5">
              <Switch id={autoScrollId} checked={autoScroll} onCheckedChange={setAutoScroll} />
              <Label
                htmlFor={autoScrollId}
                className="cursor-pointer text-xs text-muted-foreground"
              >
                自动滚动
              </Label>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={clearLogs}
              data-testid="relay-log-clear"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
            >
              清空
            </Button>
          </div>
          <ScrollArea ref={scrollAreaRef} className="h-40 border-t" data-testid="relay-log-content">
            <div className="p-3 font-mono text-sm">
              {visibleLogs.length === 0 ? (
                <div className="text-muted-foreground">暂无日志，启动转播后会自动刷新。</div>
              ) : (
                visibleLogs.map((log, index) => (
                  <div
                    key={logKey(log)}
                    className={cn(
                      'flex min-w-0 items-start gap-2 py-1',
                      index % 2 === 0 ? 'bg-muted/40' : 'bg-background',
                    )}
                  >
                    <span className="shrink-0 text-muted-foreground">[{formatTime(log.time)}]</span>
                    <span className={cn('shrink-0 uppercase', getLogLevelColor(log.level))}>
                      {log.level}
                    </span>
                    <span className="min-w-0 break-words text-foreground">{log.message}</span>
                  </div>
                ))
              )}
            </div>
          </ScrollArea>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  )
}

function PlatformSupportPopover() {
  const [query, setQuery] = useState('')
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return RELAY_PLATFORMS
    return RELAY_PLATFORMS.filter(
      item =>
        item.name.toLowerCase().includes(q) ||
        item.patterns.some(pattern => pattern.toLowerCase().includes(q)),
    )
  }, [query])

  const domestic = filtered.filter(item => item.region === 'domestic')
  const overseas = filtered.filter(item => item.region === 'overseas')

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="查看支持平台"
          title="查看支持平台"
        >
          <CircleHelp className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[420px] max-w-[calc(100vw-2rem)] p-3">
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">支持平台 ({RELAY_PLATFORMS.length})</span>
            <span className="text-xs text-muted-foreground">也支持 .flv / .m3u8 直链</span>
          </div>
          <Input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="搜索平台名称或域名，如 抖音 / twitch"
            className="h-8 text-xs"
          />
          <div className="max-h-56 space-y-2 overflow-auto text-xs">
            {domestic.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-muted-foreground">国内站点</div>
                <div className="flex flex-wrap gap-1">
                  {domestic.map(item => (
                    <span
                      key={item.name}
                      className="rounded bg-muted px-1.5 py-0.5 text-foreground"
                      title={item.example || item.patterns.join(', ')}
                    >
                      {item.name}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {overseas.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-muted-foreground">海外站点</div>
                <div className="flex flex-wrap gap-1">
                  {overseas.map(item => (
                    <span
                      key={item.name}
                      className="rounded bg-muted px-1.5 py-0.5 text-foreground"
                      title={item.example || item.patterns.join(', ')}
                    >
                      {item.name}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {filtered.length === 0 && (
              <div className="py-3 text-center text-muted-foreground">没有匹配的平台</div>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function HistoryPopover({
  items,
  onSelect,
  onTogglePin,
  onSetAlias,
  onRemove,
  trigger,
}: {
  items: RelayHistoryItem[]
  onSelect: (url: string) => void
  onTogglePin: (url: string) => void
  onSetAlias: (url: string, alias: string) => void
  onRemove: (url: string) => void
  trigger: React.ReactNode
}) {
  const [editingUrl, setEditingUrl] = useState<string | null>(null)
  const [aliasDraft, setAliasDraft] = useState('')

  return (
    <Popover>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" className="w-[440px] max-w-[calc(100vw-2rem)] p-2">
        <div className="px-2 py-1.5 text-xs text-muted-foreground">
          历史直播间（置顶会优先显示在快捷栏）
        </div>
        <div className="max-h-72 overflow-auto">
          {items.map(item => {
            const displayName = formatRelayHistoryDisplayName(item)
            const editableLabel = !isGenericRelayLabel(item.label, item.platform, item.url)
              ? item.label
              : ''
            const isEditing = editingUrl === item.url
            return (
              <div
                key={item.url}
                className="group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-muted"
              >
                <div className="min-w-0 flex-1">
                  {isEditing ? (
                    <form
                      className="flex items-center gap-1"
                      onSubmit={event => {
                        event.preventDefault()
                        onSetAlias(item.url, aliasDraft)
                        setEditingUrl(null)
                      }}
                    >
                      <Input
                        value={aliasDraft}
                        onChange={event => setAliasDraft(event.target.value)}
                        placeholder="输入备注名"
                        className="h-7 text-xs"
                        autoFocus
                      />
                      <Button
                        type="submit"
                        size="sm"
                        variant="secondary"
                        className="h-7 px-2 text-xs"
                      >
                        确定
                      </Button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="w-full min-w-0 text-left"
                      title={item.url}
                      onClick={() => onSelect(item.url)}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {item.platform && (
                          <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] text-secondary-foreground">
                            {item.platform}
                          </span>
                        )}
                        <span className="truncate text-sm">{displayName}</span>
                      </div>
                      <div className="truncate text-xs text-muted-foreground">{item.url}</div>
                    </button>
                  )}
                </div>
                {!isEditing && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 shrink-0 px-1.5 text-xs text-muted-foreground"
                    onClick={() => {
                      setEditingUrl(item.url)
                      setAliasDraft(item.alias || editableLabel || '')
                    }}
                  >
                    备注
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn(
                    'h-7 w-7 shrink-0',
                    item.pinned ? 'text-primary' : 'text-muted-foreground',
                  )}
                  aria-label={item.pinned ? '取消置顶' : '置顶频道'}
                  title={item.pinned ? '取消置顶' : '置顶频道'}
                  onClick={() => onTogglePin(item.url)}
                >
                  {item.pinned ? (
                    <PinOff className="h-3.5 w-3.5" />
                  ) : (
                    <Pin className="h-3.5 w-3.5" />
                  )}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
                  aria-label="删除这条历史记录"
                  title="删除这条历史记录"
                  onClick={() => onRemove(item.url)}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function RelayPipelineStrip({
  vm,
  status,
  data,
  savedRoomName,
  formOutputMode,
  loadingAction,
  onRefreshResolve,
  onRecovery,
}: {
  vm: RelayViewModel
  status: RelayServiceStatus | null
  data: RelayStatusPayload | undefined
  savedRoomName?: string
  formOutputMode: RelayForm['output_mode']
  loadingAction: string | null
  onRefreshResolve: () => void
  onRecovery: (action: RelayRecoveryAction) => void
}) {
  const [detailOpen, setDetailOpen] = useState(false)
  const result = data?.result
  const roomTitle = buildRelayRoomLabel(
    result?.anchor_name,
    result?.title,
    result?.platform,
    data?.settings.room_url,
  )
  const upstreamHeadline = (() => {
    if (vm.phase === 'idle') return '服务未启动'
    if (vm.phase === 'starting') return '正在启动服务'
    if (vm.phase === 'resolving') return '正在解析地址'
    if (vm.phase === 'paused') return '输出已暂停'
    if (vm.phase === 'unsupported') return '暂不支持'
    if (roomTitle) return roomTitle
    if (savedRoomName && result && !result.is_live) return `${savedRoomName} · 未开播`
    if (savedRoomName) return savedRoomName
    if (result?.ok && result.is_live) return '直播中'
    if (result && !result.is_live) return '未开播'
    return '等待解析'
  })()

  const modeLabel = vm.telemetry.effectiveMode
    ? formatOutputModeLabel(vm.telemetry.effectiveMode)
    : formatOutputModeLabel(formOutputMode)

  const hevcAutoHls = vm.telemetry.hevc && vm.telemetry.effectiveMode === 'hls'

  const obsSegmentLabel = (() => {
    if (vm.phase === 'streaming') return `OBS 已连接 ${vm.telemetry.activeClients} 路`
    if (vm.phase === 'awaiting_obs') return '等待 OBS 拉流'
    if (vm.phase === 'paused') return '输出已暂停'
    return '未连接'
  })()

  return (
    <div className="border-b bg-muted/20 px-4 py-2.5" data-testid="relay-status">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-3 sm:gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>上游直播源</span>
              {result?.platform && (
                <span className="rounded bg-secondary px-1 py-0.5 text-[10px] text-secondary-foreground">
                  {result.platform}
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-sm font-medium" title={upstreamHeadline}>
              {upstreamHeadline}
            </div>
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>本地中转</span>
              {vm.telemetry.codec && (
                <span className="text-[11px] uppercase">{vm.telemetry.codec}</span>
              )}
              {hevcAutoHls && (
                <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                  H.265 已自动切 HLS
                </span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2 truncate text-sm font-medium">
              <span>{modeLabel}</span>
              {vm.phase === 'streaming' && (
                <span className="font-mono text-xs text-muted-foreground">
                  {formatThroughput(vm.telemetry.bytesPerSec)} ·{' '}
                  {formatDuration(vm.telemetry.streamUptimeSec)}
                </span>
              )}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-xs text-muted-foreground">OBS 接收</div>
            <div
              className={cn(
                'mt-0.5 flex items-center gap-1.5 truncate text-sm font-medium',
                vm.phase === 'awaiting_obs' && 'text-amber-700 dark:text-amber-300',
                vm.phase === 'streaming' && 'text-emerald-700 dark:text-emerald-400',
              )}
            >
              {vm.phase === 'streaming' && (
                <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500 animate-pulse" />
              )}
              <span className="truncate">{obsSegmentLabel}</span>
            </div>
          </div>
        </div>

        <Button
          variant="ghost"
          size="sm"
          className="shrink-0"
          onClick={onRefreshResolve}
          disabled={loadingAction !== null || status?.supported === false}
          aria-label="刷新解析"
        >
          <RefreshCw
            className={cn('mr-1.5 h-3.5 w-3.5', loadingAction === 'resolve' && 'animate-spin')}
          />
          刷新解析
        </Button>
      </div>

      {vm.failure && (
        <div className="mt-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1 break-words font-medium text-destructive">
              {vm.failure.summary}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {vm.failure.detail && vm.failure.detail !== vm.failure.summary && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs text-muted-foreground"
                  onClick={() => setDetailOpen(open => !open)}
                >
                  {detailOpen ? '收起详情' : '详情'}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={() => onRecovery(vm.failure?.recovery ?? 'retry')}
              >
                {recoveryActionLabel(vm.failure.recovery)}
              </Button>
            </div>
          </div>
          {detailOpen && vm.failure.detail && (
            <div className="mt-1.5 break-all font-mono text-[11px] text-muted-foreground">
              {vm.failure.detail}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default function Relay() {
  const { toast } = useToast()
  const location = useLocation()
  const incomingRoomUrl =
    location.state && typeof location.state === 'object' && 'roomUrl' in location.state
      ? String((location.state as { roomUrl?: unknown }).roomUrl ?? '').trim()
      : ''
  const accounts = useAccounts(state => state.accounts)
  const storeStatus = useRelayStore(state => state.status)
  const setStoreStatus = useRelayStore(state => state.setStatus)
  const notifyFormEdited = useRelayStore(state => state.notifyFormEdited)
  const beginStoreMutation = useRelayStore(state => state.beginMutation)
  const commitStoreMutation = useRelayStore(state => state.commitMutation)
  const endStoreMutation = useRelayStore(state => state.endMutation)
  const acquirePolling = useRelayStore(state => state.acquirePolling)
  const releasePolling = useRelayStore(state => state.releasePolling)

  const [status, setStatus] = useState<RelayServiceStatus | null>(storeStatus)
  const [form, setForm] = useState<RelayForm>(defaultForm)
  const [cookieTouched, setCookieTouched] = useState(false)
  const [loadingAction, setLoadingAction] = useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [portInput, setPortInput] = useState('5000')
  const [monitorRestoreError, setMonitorRestoreError] = useState<string | null>(null)
  const [restoringMonitor, setRestoringMonitor] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewResult, setPreviewResult] = useState<RelayPreviewResult | null>(null)
  const [shutdownConfirmOpen, setShutdownConfirmOpen] = useState(false)
  const [shutdownClientCount, setShutdownClientCount] = useState(0)
  const [shutdownRecordingCount, setShutdownRecordingCount] = useState(0)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const relayUiStateRef = useRef(new RelayUiState())
  const cookieInputRef = useRef<HTMLTextAreaElement>(null)
  const proxyInputRef = useRef<HTMLInputElement>(null)
  const portInputRef = useRef<HTMLInputElement>(null)
  const copyTimerRef = useRef<number | null>(null)

  const relayHistoryUrls = useRelayHistory(state => state.urls)
  const addRelayHistoryUrl = useRelayHistory(state => state.addUrl)
  const removeRelayHistoryUrl = useRelayHistory(state => state.removeUrl)
  const toggleRelayHistoryPin = useRelayHistory(state => state.togglePin)
  const setRelayHistoryAlias = useRelayHistory(state => state.setAlias)

  const data: RelayStatusPayload | undefined = status?.data
  const serviceReady = Boolean(status?.serviceRunning && data)
  const isUnsupported = status?.supported === false
  const streamEnabled = Boolean(data?.stream_enabled)
  const activePort = status?.port ?? data?.settings.port ?? 5000
  const obsUrl = data?.obs_url || `http://127.0.0.1:${activePort}/live`
  const detectedPlatform = useMemo(() => detectRelayPlatform(form.room_url), [form.room_url])
  const quickChannels = useMemo(
    () => relayHistoryUrls.slice(0, MAX_QUICK_CHIPS),
    [relayHistoryUrls],
  )
  const activeSavedRoomName = useMemo(() => {
    const activeUrl = data?.settings.room_url?.trim()
    if (!activeUrl) return undefined
    const matched = relayHistoryUrls.find(item => item.url === activeUrl)
    if (!matched) return undefined
    const cleanAlias = matched.alias?.trim()
    if (cleanAlias) return cleanAlias
    const cleanLabel = matched.label?.trim()
    if (cleanLabel && !isGenericRelayLabel(cleanLabel, matched.platform, matched.url)) {
      return cleanLabel
    }
    return undefined
  }, [data?.settings.room_url, relayHistoryUrls])

  const formDirty = relayUiStateRef.current.dirty
  const vm = useMemo(
    () => deriveRelayViewModel(status, { loadingAction, formDirty }, nowMs),
    [status, loadingAction, formDirty, nowMs],
  )

  const hydrateForm = useCallback((settings: RelaySettings, capturedRevision: number) => {
    if (!relayUiStateRef.current.canUpdateForm(capturedRevision)) return
    setForm({
      room_url: settings.room_url,
      quality: settings.quality,
      output_mode: settings.output_mode,
      upstream_proxy: settings.upstream_proxy,
      transcode_preset: settings.transcode_preset,
      cookie: '',
    })
    setPortInput(String(settings.port || 5000))
    setCookieTouched(false)
  }, [])

  const applyStatus = useCallback(
    (
      nextStatus: RelayServiceStatus,
      token: ReturnType<RelayUiState['beginRequest']>,
      capturedFormRevision: number,
      allowActiveAction = false,
      mutationEpoch?: number,
    ) => {
      if (!relayUiStateRef.current.canApply(token, allowActiveAction)) return false
      setStatus(nextStatus)
      if (mutationEpoch !== undefined) {
        commitStoreMutation(mutationEpoch, nextStatus)
      } else {
        setStoreStatus(nextStatus)
      }
      if (nextStatus.data?.settings) {
        hydrateForm(nextStatus.data.settings, capturedFormRevision)
      } else if (nextStatus.port) {
        setPortInput(current => (relayUiStateRef.current.dirty ? current : String(nextStatus.port)))
      }
      return true
    },
    [commitStoreMutation, hydrateForm, setStoreStatus],
  )

  const refreshStatus = useCallback(
    async (resolve = false) => {
      const relayUiState = relayUiStateRef.current
      const action = resolve ? 'resolve' : null
      const token = action ? relayUiState.beginAction(action) : relayUiState.beginRequest()
      if (!token) return null
      if (!resolve && relayUiState.action) return null
      const capturedFormRevision = relayUiState.currentFormRevision()
      const mutationEpoch = action ? beginStoreMutation() : undefined
      if (action) setLoadingAction(action)
      try {
        const nextStatus = await relayInvoke(IPC_CHANNELS.tasks.relay.status, resolve)
        applyStatus(nextStatus, token, capturedFormRevision, Boolean(action), mutationEpoch)
        return nextStatus
      } catch (error) {
        if (resolve) {
          toast.error(`刷新解析失败：${error instanceof Error ? error.message : '请稍后重试'}`)
        }
        return null
      } finally {
        if (action) {
          endStoreMutation()
          relayUiState.endAction(action)
          setLoadingAction(current => (current === action ? null : current))
        }
      }
    },
    [applyStatus, beginStoreMutation, endStoreMutation, toast],
  )

  useEffect(() => {
    const existing = useRelayStore.getState().status
    if (existing) {
      const capturedRevision = relayUiStateRef.current.currentFormRevision()
      setStatus(existing)
      if (existing.data?.settings) {
        hydrateForm(existing.data.settings, capturedRevision)
      } else if (existing.port && !relayUiStateRef.current.dirty) {
        setPortInput(String(existing.port))
      }
    }
    const unsubscribe = useRelayStore.subscribe(state => {
      const next = state.status
      if (!next) return
      const relayUiState = relayUiStateRef.current
      if (relayUiState.action) return
      const capturedRevision = relayUiState.currentFormRevision()
      setStatus(next)
      setNowMs(Date.now())
      if (state.allowFormHydrate && next.data?.settings) {
        hydrateForm(next.data.settings, capturedRevision)
      } else if (state.allowFormHydrate && next.port && !relayUiState.dirty) {
        setPortInput(String(next.port))
      }
    })
    acquirePolling()
    return () => {
      unsubscribe()
      releasePolling()
    }
  }, [acquirePolling, hydrateForm, releasePolling])

  useEffect(() => {
    if (!incomingRoomUrl) return
    relayUiStateRef.current.markEdited()
    notifyFormEdited()
    setForm(current => ({ ...current, room_url: incomingRoomUrl }))
  }, [incomingRoomUrl, notifyFormEdited])

  const buildSettingsPayload = useCallback(
    (overrides?: Partial<RelayForm> & { cookie?: string; forceCookie?: boolean }) => {
      const merged = { ...form, ...overrides }
      const payload: Record<string, unknown> = {
        room_url: merged.room_url.trim(),
        quality: merged.quality,
        output_mode: merged.output_mode,
        upstream_proxy: merged.upstream_proxy.trim(),
        transcode_preset: merged.transcode_preset.trim() || 'veryfast',
        enable_stream: true,
        resolve: true,
      }
      if (overrides?.forceCookie || cookieTouched) {
        payload.cookie = overrides?.cookie ?? merged.cookie
      }
      return payload
    },
    [cookieTouched, form],
  )

  const saveAndStart = useCallback(
    async (overrides?: Partial<RelayForm> & { cookie?: string; forceCookie?: boolean }) => {
      const targetUrl = (overrides?.room_url ?? form.room_url).trim()
      if (!targetUrl) {
        toast.error('请先填写直播间地址')
        return
      }

      const action = 'save-start'
      const relayUiState = relayUiStateRef.current
      const token = relayUiState.beginAction(action)
      if (!token) return
      const capturedFormRevision = relayUiState.currentFormRevision()
      const mutationEpoch = beginStoreMutation()
      setLoadingAction(action)
      try {
        const updated = await relayInvoke(
          IPC_CHANNELS.tasks.relay.updateSettings,
          buildSettingsPayload(overrides),
        )
        applyStatus(updated, token, capturedFormRevision, true, mutationEpoch)
        const result = updated.data?.result
        const savedUrl = updated.data?.settings.room_url || targetUrl
        const roomLabel = buildRelayRoomLabel(
          result?.anchor_name,
          result?.title,
          result?.platform,
          savedUrl,
        )
        const roomInfoResolved = Boolean(updated.serviceRunning && result && roomLabel)
        const streamReady = Boolean(
          updated.serviceRunning && result?.ok && result.is_live && result.selected_url?.trim(),
        )

        const saveSucceeded = !updated.error && updated.state === 'running'
        if (saveSucceeded && relayUiState.markSaved(capturedFormRevision)) {
          if (updated.data?.settings) {
            hydrateForm(updated.data.settings, capturedFormRevision)
          }
          setCookieTouched(false)
        }

        const shouldSaveHistory = Boolean(
          saveSucceeded && (streamReady || result?.error_code === 'offline'),
        )
        if (shouldSaveHistory) {
          addRelayHistoryUrl(savedUrl, roomLabel || undefined, result?.platform)
        }

        if (updated.error || updated.state === 'unknown') {
          toast.error(updated.error || '操作状态待确认，请稍后刷新状态')
        } else if (streamReady) {
          toast.success('直播源已解析，OBS 可使用固定地址拉流')
        } else if (roomInfoResolved || result?.error_code === 'offline') {
          toast.error(result?.error || '直播间信息已保存，但当前未开播或暂无可用直播流')
        } else {
          toast.error(
            result?.error || updated.error || '直播源解析失败，请检查直播间地址、开播状态或 Cookie',
          )
        }
      } catch (error) {
        toast.error(`保存转播设置失败：${error instanceof Error ? error.message : '请稍后重试'}`)
      } finally {
        endStoreMutation()
        relayUiState.endAction(action)
        setLoadingAction(current => (current === action ? null : current))
      }
    },
    [
      addRelayHistoryUrl,
      applyStatus,
      beginStoreMutation,
      buildSettingsPayload,
      endStoreMutation,
      form.room_url,
      hydrateForm,
      toast,
    ],
  )

  const resumeOutput = useCallback(async () => {
    const action = 'resume'
    const relayUiState = relayUiStateRef.current
    const token = relayUiState.beginAction(action)
    if (!token) return
    const capturedFormRevision = relayUiState.currentFormRevision()
    const mutationEpoch = beginStoreMutation()
    setLoadingAction(action)
    try {
      const response = await relayInvoke(IPC_CHANNELS.tasks.relay.control, 'start')
      applyStatus(response, token, capturedFormRevision, true, mutationEpoch)
      if (response.error || response.state === 'unknown') {
        toast.error(response.error || '恢复输出失败，请稍后重试')
      } else {
        toast.success('转播输出已恢复')
      }
    } catch (error) {
      toast.error(`恢复输出失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    } finally {
      endStoreMutation()
      relayUiState.endAction(action)
      setLoadingAction(current => (current === action ? null : current))
    }
  }, [applyStatus, beginStoreMutation, endStoreMutation, toast])

  const stopOutput = useCallback(async () => {
    const action = 'stop'
    const relayUiState = relayUiStateRef.current
    const token = relayUiState.beginAction(action)
    if (!token) return
    const capturedFormRevision = relayUiState.currentFormRevision()
    const mutationEpoch = beginStoreMutation()
    setLoadingAction(action)
    try {
      const response = await relayInvoke(IPC_CHANNELS.tasks.relay.control, 'stop')
      applyStatus(response, token, capturedFormRevision, true, mutationEpoch)
      if (response.error || response.state === 'unknown') {
        toast.error(response.error || '停止操作状态待确认，请稍后刷新')
      } else {
        toast.success('转播输出已停止')
      }
    } catch (error) {
      toast.error(`停止转播输出失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    } finally {
      endStoreMutation()
      relayUiState.endAction(action)
      setLoadingAction(current => (current === action ? null : current))
    }
  }, [applyStatus, beginStoreMutation, endStoreMutation, toast])

  const executeShutdown = useCallback(async () => {
    const action = 'shutdown'
    const relayUiState = relayUiStateRef.current
    if (!relayUiState.beginAction(action)) return
    beginStoreMutation()
    let mutationOpen = true
    const closeMutation = () => {
      if (!mutationOpen) return
      mutationOpen = false
      endStoreMutation()
    }
    setLoadingAction(action)
    try {
      const response = await relayInvoke(IPC_CHANNELS.tasks.relay.shutdown)
      if (response.ok) {
        toast.success('转播服务已关闭')
        closeMutation()
        relayUiState.endAction(action)
        setLoadingAction(null)
        await refreshStatus()
      } else {
        toast.error(response.error || '转播服务关闭失败')
      }
    } catch (error) {
      toast.error(`关闭转播服务失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    } finally {
      closeMutation()
      relayUiState.endAction(action)
      setLoadingAction(current => (current === action ? null : current))
    }
  }, [beginStoreMutation, endStoreMutation, refreshStatus, toast])

  const handleShutdownClick = useCallback(async () => {
    let activeClients = data?.active_clients ?? 0
    let activeRecordings = (data?.active_recordings ?? 0) + (data?.active_post_processes ?? 0)
    try {
      const fresh = await relayInvoke(IPC_CHANNELS.tasks.relay.status, false)
      if (fresh.data) {
        activeClients = fresh.data.active_clients
        activeRecordings =
          (fresh.data.active_recordings ?? 0) + (fresh.data.active_post_processes ?? 0)
        setStatus(fresh)
        setStoreStatus(fresh)
      }
    } catch {}
    if (activeClients > 0 || activeRecordings > 0) {
      setShutdownClientCount(activeClients)
      setShutdownRecordingCount(activeRecordings)
      setShutdownConfirmOpen(true)
      return
    }
    void executeShutdown()
  }, [
    data?.active_clients,
    data?.active_post_processes,
    data?.active_recordings,
    executeShutdown,
    setStoreStatus,
  ])

  const sendCurrentRoomToRecorder = useCallback(async () => {
    const trimmed = form.room_url.trim()
    if (!trimmed) return
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.addTasks, [
        { room_url: trimmed, quality: form.quality, monitor_enabled: true },
      ])
      if (res.added > 0) {
        toast.success('已将当前直播间加入「录制」列表')
      } else if (res.skipped > 0) {
        toast.success('该直播间已在「录制」列表中')
      } else if (res.error) {
        toast.error(res.error)
      }
    } catch (error) {
      toast.error(`加入录制失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    }
  }, [form.quality, form.room_url, toast])

  const openPanel = useCallback(async () => {
    const action = 'open-panel'
    const relayUiState = relayUiStateRef.current
    if (!relayUiState.beginAction(action)) return
    setLoadingAction(action)
    try {
      const opened = await relayInvoke(IPC_CHANNELS.tasks.relay.openPanel)
      const error = panelOpenError(opened)
      if (error) toast.error(error)
    } catch (error) {
      toast.error(`打开转播控制台失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    } finally {
      relayUiState.endAction(action)
      setLoadingAction(current => (current === action ? null : current))
    }
  }, [toast])

  const clearSavedCookie = useCallback(async () => {
    setForm(current => ({ ...current, cookie: '' }))
    setCookieTouched(false)
    if (!serviceReady) {
      toast.success('已清除本地 Cookie 输入')
      return
    }
    const action = 'clear-cookie'
    const relayUiState = relayUiStateRef.current
    const token = relayUiState.beginAction(action)
    if (!token) return
    const capturedFormRevision = relayUiState.currentFormRevision()
    const mutationEpoch = beginStoreMutation()
    setLoadingAction(action)
    try {
      const updated = await relayInvoke(IPC_CHANNELS.tasks.relay.updateSettings, {
        cookie: '',
        resolve: false,
      })
      applyStatus(updated, token, capturedFormRevision, true, mutationEpoch)
      if (!updated.error) {
        toast.success('已清除保存的 Cookie')
      } else {
        toast.error(updated.error)
      }
    } catch (error) {
      toast.error(`清除 Cookie 失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    } finally {
      endStoreMutation()
      relayUiState.endAction(action)
      setLoadingAction(current => (current === action ? null : current))
    }
  }, [applyStatus, beginStoreMutation, endStoreMutation, serviceReady, toast])

  const applyPortChange = useCallback(async () => {
    const nextPort = Number.parseInt(portInput, 10)
    if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
      toast.error('端口必须为 1024 到 65535 之间的整数')
      return
    }
    const action = 'set-port'
    const relayUiState = relayUiStateRef.current
    const token = relayUiState.beginAction(action)
    if (!token) return
    const capturedFormRevision = relayUiState.currentFormRevision()
    const mutationEpoch = beginStoreMutation()
    setLoadingAction(action)
    setMonitorRestoreError(null)
    try {
      const nextStatus = await relayInvoke(IPC_CHANNELS.tasks.relay.setPort, nextPort)
      applyStatus(nextStatus, token, capturedFormRevision, true, mutationEpoch)
      if (nextStatus.port === nextPort && nextStatus.monitorRestorePending) {
        const msg =
          nextStatus.monitorRestoreError ||
          nextStatus.error ||
          '端口已切换，但后台自动巡检尚未恢复，请点击恢复自动巡检。'
        setMonitorRestoreError(msg)
        toast.error(msg)
      } else if (nextStatus.port === nextPort && nextStatus.errorCode !== 'operation') {
        toast.success(
          nextStatus.monitorRestored
            ? `本地端口已切换为 ${nextPort}，后台自动巡检已恢复`
            : `本地端口已切换为 ${nextPort}`,
        )
      } else {
        toast.error(nextStatus.error || '端口切换失败')
      }
    } catch (error) {
      toast.error(`端口切换失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    } finally {
      endStoreMutation()
      relayUiState.endAction(action)
      setLoadingAction(current => (current === action ? null : current))
    }
  }, [applyStatus, beginStoreMutation, endStoreMutation, portInput, toast])

  const restoreBackgroundMonitor = useCallback(async () => {
    setRestoringMonitor(true)
    try {
      const recStatus = await relayInvoke(IPC_CHANNELS.tasks.recorder.status, true)
      if (recStatus.serviceRunning && recStatus.data?.monitor_running) {
        setMonitorRestoreError(null)
        toast.success('后台自动巡检已恢复')
        await refreshStatus(false)
      } else {
        const msg = recStatus.error || '后台自动巡检仍未就绪，请稍后重试'
        setMonitorRestoreError(msg)
        toast.error(msg)
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : '恢复后台自动巡检失败'
      setMonitorRestoreError(msg)
      toast.error(msg)
    } finally {
      setRestoringMonitor(false)
    }
  }, [refreshStatus, toast])

  const copyWithFeedback = useCallback(
    async (key: string, text: string, successMessage: string) => {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(current => (current === key ? null : current))
      }, 1500)
      toast.success(successMessage)
    },
    [toast],
  )

  const capturePreview = useCallback(async () => {
    setPreviewLoading(true)
    try {
      const preview = await relayInvoke(IPC_CHANNELS.tasks.relay.preview)
      setPreviewResult(preview)
    } catch (error) {
      setPreviewResult({
        ok: false,
        error: error instanceof Error ? error.message : '抓取画面失败',
      })
    } finally {
      setPreviewLoading(false)
    }
  }, [])

  const setField = <Key extends keyof RelayForm>(key: Key, value: RelayForm[Key]) => {
    relayUiStateRef.current.markEdited()
    notifyFormEdited()
    setForm(current => ({ ...current, [key]: value }))
  }

  const restoreSavedForm = () => {
    const rev = relayUiStateRef.current.resetDirty()
    if (data?.settings) {
      hydrateForm(data.settings, rev)
    } else {
      setForm(defaultForm)
      setCookieTouched(false)
    }
  }

  const pasteRoomUrl = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim()
      if (!text) {
        toast.error('剪贴板为空')
        return
      }
      setField('room_url', text)
    } catch {
      toast.error('无法读取剪贴板，请直接粘贴')
    }
  }

  const handlePrimaryAction = () => {
    if (vm.primaryAction.kind === 'resume') {
      void resumeOutput()
      return
    }
    if (vm.primaryAction.kind === 'resolve') {
      void refreshStatus(true)
      return
    }
    void saveAndStart()
  }

  const handleRecovery = (recovery: RelayRecoveryAction) => {
    if (recovery === 'open_cookie') {
      setAdvancedOpen(true)
      window.setTimeout(() => cookieInputRef.current?.focus(), 50)
      return
    }
    if (recovery === 'open_proxy') {
      setAdvancedOpen(true)
      window.setTimeout(() => proxyInputRef.current?.focus(), 50)
      return
    }
    if (recovery === 'change_port') {
      setAdvancedOpen(true)
      window.setTimeout(() => portInputRef.current?.focus(), 50)
      return
    }
    if (recovery === 'switch_transcode') {
      setField('output_mode', 'transcode')
      void saveAndStart({ output_mode: 'transcode' })
      return
    }
    void refreshStatus(true)
  }

  const parsedPortInput = Number.parseInt(portInput, 10)
  const portValid =
    Number.isInteger(parsedPortInput) && parsedPortInput >= 1024 && parsedPortInput <= 65535
  const portChanged = portValid && parsedPortInput !== activePort

  return (
    <div className="min-w-0 space-y-2.5" data-testid="relay-page">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h1 className="text-2xl font-semibold tracking-tight">转播</h1>
          <p className="text-sm text-muted-foreground">连接直播源，为 OBS 提供固定地址</p>
          {accounts.length > 1 && (
            <Badge variant="outline" className="text-[11px] font-normal text-muted-foreground">
              不随账号切换
            </Badge>
          )}
        </div>
        <Badge variant={phaseBadgeVariant(vm.phase)} className="h-7 px-3">
          {phaseBadgeLabel(vm.phase)}
        </Badge>
      </div>

      {isUnsupported && (
        <div className="rounded-md border border-destructive/30 px-3 py-2 text-sm text-destructive">
          转播功能当前仅支持 Windows。macOS 版本暂不托管 video-box 后台服务。
        </div>
      )}

      {monitorRestoreError && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          data-testid="relay-monitor-restore-banner"
        >
          <span>{monitorRestoreError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={restoringMonitor}
            onClick={() => void restoreBackgroundMonitor()}
            data-testid="relay-restore-monitor-btn"
          >
            {restoringMonitor ? '正在恢复...' : '恢复后台巡检'}
          </Button>
        </div>
      )}

      <Card data-testid="relay-workspace" className="overflow-hidden">
        <RelayPipelineStrip
          vm={vm}
          status={status}
          data={data}
          savedRoomName={activeSavedRoomName}
          formOutputMode={form.output_mode}
          loadingAction={loadingAction}
          onRefreshResolve={() => void refreshStatus(true)}
          onRecovery={handleRecovery}
        />

        <CardContent className="space-y-3 p-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Label htmlFor="relay-room-url">直播间地址</Label>
                <PlatformSupportPopover />
                {detectedPlatform.kind !== 'empty' && (
                  <Badge
                    variant={detectedPlatform.kind === 'unsupported' ? 'destructive' : 'secondary'}
                    className="h-5 px-1.5 text-[11px] font-normal"
                  >
                    {detectedPlatform.label}
                  </Badge>
                )}
              </div>
              {relayHistoryUrls.length > 0 && (
                <HistoryPopover
                  items={relayHistoryUrls}
                  onSelect={url => setField('room_url', url)}
                  onTogglePin={toggleRelayHistoryPin}
                  onSetAlias={setRelayHistoryAlias}
                  onRemove={removeRelayHistoryUrl}
                  trigger={
                    <button
                      type="button"
                      className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      已保存 {relayHistoryUrls.length} 条
                    </button>
                  }
                />
              )}
            </div>

            <div className="flex min-w-0 gap-2">
              <div className="relative min-w-0 flex-1">
                <Input
                  className="min-w-0 pr-16"
                  id="relay-room-url"
                  value={form.room_url}
                  onChange={event => setField('room_url', event.target.value)}
                  placeholder="https://live.douyin.com/... 或 .flv / .m3u8 直链"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="absolute right-1 top-1/2 h-7 -translate-y-1/2 px-2 text-xs text-muted-foreground"
                  onClick={() => void pasteRoomUrl()}
                >
                  <ClipboardPaste className="mr-1 h-3.5 w-3.5" />
                  粘贴
                </Button>
              </div>
              {detectedPlatform.kind !== 'empty' && detectedPlatform.kind !== 'unsupported' && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  title="将该直播间加入录制监控列表"
                  onClick={() => void sendCurrentRoomToRecorder()}
                >
                  <Video className="mr-1.5 h-3.5 w-3.5" />
                  加入录制
                </Button>
              )}
              {relayHistoryUrls.length > 0 && (
                <HistoryPopover
                  items={relayHistoryUrls}
                  onSelect={url => setField('room_url', url)}
                  onTogglePin={toggleRelayHistoryPin}
                  onSetAlias={setRelayHistoryAlias}
                  onRemove={removeRelayHistoryUrl}
                  trigger={
                    <Button
                      variant="outline"
                      size="icon"
                      className="shrink-0"
                      aria-label="选择历史直播间"
                      title="选择历史直播间"
                    >
                      <History className="h-4 w-4" />
                    </Button>
                  }
                />
              )}
            </div>

            {quickChannels.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {quickChannels.map(item => {
                  const chipLabel = formatRelayHistoryDisplayName(item)
                  const isActiveSource =
                    data?.settings.room_url === item.url && form.room_url === item.url
                  return (
                    <button
                      key={item.url}
                      type="button"
                      disabled={loadingAction !== null || isUnsupported}
                      onClick={() => {
                        setField('room_url', item.url)
                        void saveAndStart({ room_url: item.url })
                      }}
                      title={item.url}
                      className={cn(
                        'inline-flex max-w-44 items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors',
                        isActiveSource
                          ? 'border-primary/40 bg-primary/10 text-primary'
                          : 'bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground',
                      )}
                    >
                      {item.pinned && <Pin className="h-3 w-3 shrink-0" />}
                      <span className="truncate">{chipLabel}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-end justify-between gap-2.5">
            <div className="flex min-w-0 flex-wrap items-end gap-2.5">
              <div className="w-28 space-y-1">
                <Label htmlFor="relay-quality" className="text-xs">
                  清晰度
                </Label>
                <Select value={form.quality} onValueChange={value => setField('quality', value)}>
                  <SelectTrigger id="relay-quality">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {qualityOptions.map(option => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="w-40 space-y-1">
                <Label htmlFor="relay-output-mode" className="text-xs">
                  输出模式
                </Label>
                <Select
                  value={form.output_mode}
                  onValueChange={value =>
                    setField('output_mode', value as RelayForm['output_mode'])
                  }
                >
                  <SelectTrigger id="relay-output-mode">
                    <SelectValue>
                      {outputModeOptions.find(option => option.value === form.output_mode)?.label ??
                        form.output_mode}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {outputModeOptions.map(option => (
                      <SelectItem key={option.value} value={option.value}>
                        <div>
                          <div>{option.label}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {option.description}
                          </div>
                        </div>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {vm.dirty && serviceReady && (
                <div className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
                  <span>未应用修改</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-1.5 text-xs"
                    onClick={restoreSavedForm}
                  >
                    还原
                  </Button>
                </div>
              )}
              <Button
                data-testid="relay-primary-action"
                onClick={handlePrimaryAction}
                disabled={loadingAction !== null || isUnsupported}
                className="min-w-32"
              >
                {loadingAction === 'save-start' || loadingAction === 'resolve' ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : vm.primaryAction.kind === 'resolve' ? (
                  <RefreshCw className="mr-2 h-4 w-4" />
                ) : (
                  <Play className="mr-2 h-4 w-4" />
                )}
                {vm.busyLabel || vm.primaryAction.label}
              </Button>
              {streamEnabled && (
                <Button
                  variant="outline"
                  onClick={() => void stopOutput()}
                  disabled={loadingAction !== null || !serviceReady}
                >
                  <Square className="mr-2 h-4 w-4" />
                  停止输出
                </Button>
              )}
            </div>
          </div>

          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                className="group h-7 px-0 text-xs text-muted-foreground hover:bg-transparent"
              >
                高级设置
                <ChevronDown className="ml-1.5 h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-3 pt-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="relay-cookie">Cookie</Label>
                  {data?.settings.cookie && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs text-destructive hover:text-destructive"
                      onClick={() => void clearSavedCookie()}
                      disabled={loadingAction !== null}
                    >
                      <Trash2 className="mr-1 h-3 w-3" />
                      清除已存 Cookie
                    </Button>
                  )}
                </div>
                <Textarea
                  ref={cookieInputRef}
                  id="relay-cookie"
                  value={form.cookie}
                  onChange={event => {
                    setField('cookie', event.target.value)
                    setCookieTouched(true)
                  }}
                  placeholder={
                    data?.settings.cookie
                      ? '已配置 Cookie；留空不会覆盖'
                      : detectedPlatform.kind === 'platform' &&
                          data?.shared_cookie_platforms?.includes(detectedPlatform.label)
                        ? `已共享「${detectedPlatform.label}」Cookie；留空自动生效，此处填写可覆盖`
                        : '可选，用于需要登录态的直播源'
                  }
                  rows={3}
                  className="min-h-18 resize-y"
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="relay-proxy">上游代理</Label>
                  <Input
                    ref={proxyInputRef}
                    id="relay-proxy"
                    value={form.upstream_proxy}
                    onChange={event => setField('upstream_proxy', event.target.value)}
                    placeholder="http://127.0.0.1:7890"
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="relay-preset">转码预设</Label>
                    <span className="text-[11px] text-muted-foreground">仅转码模式生效</span>
                  </div>
                  <Select
                    value={form.transcode_preset}
                    onValueChange={value => setField('transcode_preset', value)}
                  >
                    <SelectTrigger
                      id="relay-preset"
                      className={cn(form.output_mode !== 'transcode' && 'opacity-70')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {presetOptions.map(option => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="relay-port">本地端口</Label>
                  <div className="flex gap-1.5">
                    <Input
                      ref={portInputRef}
                      id="relay-port"
                      type="number"
                      min={1024}
                      max={65535}
                      value={portInput}
                      onChange={event => setPortInput(event.target.value)}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!portChanged || loadingAction !== null || isUnsupported}
                      onClick={() => void applyPortChange()}
                      className="shrink-0"
                    >
                      应用端口
                    </Button>
                  </div>
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </CardContent>

        <div className="border-t px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">OBS 固定地址</span>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label="查看 OBS 配置说明"
                  >
                    <CircleHelp className="h-4 w-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right" className="max-w-72">
                  <div className="space-y-1 text-left">
                    <div className="font-medium">OBS 配置</div>
                    <div>添加“媒体源”，取消勾选“本地文件”。</div>
                    <div>
                      输入框填写：<code className="ml-1">{obsUrl}</code>
                    </div>
                  </div>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
            <code className="min-w-0 flex-1 break-all text-sm" data-testid="relay-obs-url">
              {obsUrl}
            </code>
            <Popover
              open={previewOpen}
              onOpenChange={nextOpen => {
                setPreviewOpen(nextOpen)
                if (nextOpen) void capturePreview()
              }}
            >
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!serviceReady || !streamEnabled || !data?.result?.ok}
                >
                  <Eye className="mr-1.5 h-4 w-4" />
                  预览画面
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80 p-3">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium">当前流单帧快照</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      disabled={previewLoading}
                      onClick={() => void capturePreview()}
                    >
                      重新抓取
                    </Button>
                  </div>
                  {previewLoading ? (
                    <div className="flex h-36 items-center justify-center rounded bg-muted text-xs text-muted-foreground">
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      正在抓取画面...
                    </div>
                  ) : previewResult?.ok && previewResult.imageDataUrl ? (
                    <div className="space-y-1.5">
                      <img
                        src={previewResult.imageDataUrl}
                        alt="当前转播画面快照"
                        className="w-full rounded border bg-black object-contain"
                      />
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>
                          {previewResult.width && previewResult.height
                            ? `${previewResult.width}×${previewResult.height}`
                            : '已解码画面'}
                        </span>
                        <span>{previewResult.hasAudio ? '含音频轨' : '无音频轨'}</span>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
                      {previewResult?.error || '暂无可预览画面'}
                    </div>
                  )}
                </div>
              </PopoverContent>
            </Popover>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void copyWithFeedback('obs', obsUrl, 'OBS 地址已复制')}
            >
              {copiedKey === 'obs' ? (
                <Check className="mr-1.5 h-4 w-4 text-emerald-600" />
              ) : (
                <ClipboardCopy className="mr-1.5 h-4 w-4" />
              )}
              {copiedKey === 'obs' ? '已复制' : '复制'}
            </Button>
          </div>

          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                className="group h-7 px-0 text-xs text-muted-foreground hover:bg-transparent"
              >
                局域网地址
                {data?.lan_urls?.length ? (
                  <span className="ml-1.5">({data.lan_urls.length})</span>
                ) : null}
                <ChevronDown className="ml-1.5 h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-1.5 pt-1.5">
              {data?.lan_urls?.length ? (
                data.lan_urls.map(url => (
                  <div
                    key={url}
                    className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-1.5 text-sm"
                  >
                    <code className="min-w-0 flex-1 break-all">{url}</code>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 shrink-0 px-2 text-xs"
                      onClick={() => void copyWithFeedback(url, url, '局域网地址已复制')}
                    >
                      {copiedKey === url ? (
                        <Check className="mr-1 h-3.5 w-3.5 text-emerald-600" />
                      ) : (
                        <ClipboardCopy className="mr-1 h-3.5 w-3.5" />
                      )}
                      {copiedKey === url ? '已复制' : '复制'}
                    </Button>
                  </div>
                ))
              ) : (
                <div className="rounded-md bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
                  启动服务后显示
                </div>
              )}
            </CollapsibleContent>
          </Collapsible>
        </div>
      </Card>

      <RelayLogPanel logs={data?.logs ?? []} />

      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="group px-2 text-muted-foreground">
            维护操作
            <ChevronDown className="ml-2 h-4 w-4 transition-transform group-data-[state=open]:rotate-180" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-2">
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => void openPanel()}
              disabled={loadingAction !== null || isUnsupported}
            >
              <ExternalLink className="mr-2 h-4 w-4" />
              打开原控制台
            </Button>
            <Button
              variant="destructive"
              onClick={() => void handleShutdownClick()}
              disabled={loadingAction !== null || !serviceReady}
            >
              <Power className="mr-2 h-4 w-4" />
              关闭后台服务
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            关闭后台服务将断开 OBS 连接；暂停转播请使用“停止输出”。
          </p>
        </CollapsibleContent>
      </Collapsible>

      <AlertDialog open={shutdownConfirmOpen} onOpenChange={setShutdownConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认关闭后台服务？</AlertDialogTitle>
            <AlertDialogDescription>
              {shutdownClientCount > 0 && shutdownRecordingCount > 0
                ? `当前有 ${shutdownClientCount} 个 OBS 连接正在拉流、${shutdownRecordingCount} 个后台录制或转封装任务正在运行，关闭服务将强制终止。`
                : shutdownRecordingCount > 0
                  ? `当前有 ${shutdownRecordingCount} 个后台录制或转封装任务正在运行，关闭后台服务将停止写入并尝试保存已完成分段。`
                  : `当前有 ${shutdownClientCount} 个 OBS 连接正在拉流，关闭后台服务将立即中断画面。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setShutdownConfirmOpen(false)
                void executeShutdown()
              }}
            >
              确认关闭
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
