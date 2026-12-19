import {
  AlertTriangle,
  ArrowRightLeft,
  BellRing,
  ClipboardPaste,
  Film,
  Link2,
  ListPlus,
  Loader2,
  NotebookPen,
  Play,
  Plus,
  Search,
  SearchX,
  Settings2,
  Trash2,
  Video,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import type { PushPlusSummary, RecorderAddTaskInput, RecorderRoomTask } from 'shared/electron-api'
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
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { type MonitorFilterTab, useRecorderStore } from '@/hooks/useRecorderStore'
import { useRelayStore } from '@/hooks/useRelayStore'
import { cn } from '@/lib/utils'
import { detectRelayPlatform } from '../Relay/platformMatcher'
import { RoomNoteSheet } from './RoomNoteSheet'
import {
  deriveRoomMode,
  formatBitrate,
  formatBytes,
  formatDurationSec,
  parseBatchRoomLines,
  ROOM_MODE_OPTIONS,
  type RoomMode,
  roomDisplayName,
  roomWriteHealthLabel,
} from './recorderModel'
import {
  ConfirmIcon,
  destructiveActionClass,
  EmptyState,
  IconAction,
  panelClass,
  StatusDot,
  type StatusTone,
} from './recorderUi'
import { matchMonitorRoom, type NoteMatch, roomSearchTerms } from './roomSearch'

const bannerClass =
  'flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg px-3.5 py-2 text-xs'

const stopAllButtonClass =
  'h-8 text-xs text-red-600 shadow-none hover:bg-red-500/10 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300'

const rowIconButtonClass =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 [&_svg]:h-4 [&_svg]:w-4'

const STATUS_TEXT_CLASS: Record<StatusTone, string> = {
  recording: 'text-emerald-700 dark:text-emerald-400',
  live: 'text-sky-700 dark:text-sky-300',
  warning: 'text-amber-700 dark:text-amber-400',
  error: 'text-red-600 dark:text-red-400',
  idle: 'text-foreground/70',
  off: 'text-muted-foreground',
}

function describeRoomStatus(
  task: RecorderRoomTask,
  mode: RoomMode,
): { label: string; tone: StatusTone; pulse: boolean } {
  if (task.state === 'recording') {
    const healthy = task.write_health !== 'stalled' && task.write_health !== 'connecting'
    return {
      label: roomWriteHealthLabel(task),
      tone: healthy ? 'recording' : 'warning',
      pulse: true,
    }
  }
  if (task.state === 'starting' || task.state === 'stopping') {
    return { label: roomWriteHealthLabel(task), tone: 'warning', pulse: true }
  }
  if (task.state === 'error')
    return { label: roomWriteHealthLabel(task), tone: 'error', pulse: false }
  if (mode === 'paused') return { label: '已暂停', tone: 'off', pulse: false }
  if (mode === 'notify') {
    return task.is_live
      ? { label: '直播中', tone: 'live', pulse: true }
      : { label: '监听中 · 仅通知', tone: 'live', pulse: false }
  }
  return { label: '监听中', tone: 'idle', pulse: false }
}

interface MonitorPanelProps {
  tasks: RecorderRoomTask[]
  defaultQuality: string
  defaultFormat?: string
  diskLow: boolean
  disabled: boolean
  busyRoomIds?: Record<string, boolean>
  notifySummary?: PushPlusSummary | null
  assetCount?: number
  onAddTasks: (
    items: RecorderAddTaskInput[],
  ) => Promise<{ ok: boolean; added: number; skipped: number; error?: string }>
  onChangeRoomMode: (task: RecorderRoomTask, mode: RoomMode) => Promise<void>
  onControlTask: (task: RecorderRoomTask, action: 'start' | 'stop') => Promise<void>
  onDeleteTask: (task: RecorderRoomTask) => Promise<void>
  onInspectTask: (task: RecorderRoomTask) => void
  onSaveNote: (id: string, note: string) => Promise<boolean>
  onStopAll: (pauseMonitors: boolean) => Promise<void>
  onOpenNotifySettings: () => void
  onOpenAssets?: () => void
}

const qualityOptions = [
  { value: 'OD', label: '原画' },
  { value: 'BD', label: '蓝光' },
  { value: 'UHD', label: '超清' },
  { value: 'HD', label: '高清' },
  { value: 'SD', label: '标清' },
  { value: 'LD', label: '流畅' },
]

function NoteMatches({ matches, terms }: { matches: NoteMatch[]; terms: string[] }) {
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? matches : matches.slice(0, 2)
  return (
    <div
      className="ml-5 min-w-0 flex-1 basis-full rounded-lg bg-muted/50 px-3 py-2 text-sm leading-6"
      data-testid="room-note-matches"
    >
      <div className="text-xs text-muted-foreground">备注匹配 · {matches.length} 条</div>
      {visible.map(({ line, text, normalized }) => {
        const pieces = []
        let start = 0
        for (let i = 0; i < text.length; ) {
          const word = terms.find(term => normalized.startsWith(term, i))
          if (!word) {
            i++
            continue
          }
          pieces.push(
            text.slice(start, i),
            <mark key={i} className="rounded-sm bg-amber-200 px-0.5 text-zinc-950">
              {text.slice(i, i + word.length)}
            </mark>,
          )
          i += word.length
          start = i
        }
        return (
          <div key={line} className="break-words">
            {pieces}
            {text.slice(start)}
          </div>
        )
      })}
      {matches.length > 2 && (
        <button
          type="button"
          className="rounded-sm text-xs text-sky-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-sky-300"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起' : `展开其余 ${matches.length - 2} 条`}
        </button>
      )}
    </div>
  )
}

export function MonitorPanel({
  tasks,
  defaultQuality,
  defaultFormat = 'ts',
  diskLow,
  disabled,
  busyRoomIds = {},
  notifySummary,
  assetCount = 0,
  onAddTasks,
  onChangeRoomMode,
  onControlTask,
  onDeleteTask,
  onInspectTask,
  onSaveNote,
  onStopAll,
  onOpenNotifySettings,
  onOpenAssets,
}: MonitorPanelProps) {
  const navigate = useNavigate()
  const relayRoomUrl = useRelayStore(state => state.status?.data?.settings.room_url ?? '')

  const filterTab = useRecorderStore(state => state.monitorFilterTab)
  const setFilterTab = useRecorderStore(state => state.setMonitorFilterTab)
  const searchQuery = useRecorderStore(state => state.monitorSearchQuery)
  const setSearchQuery = useRecorderStore(state => state.setMonitorSearchQuery)
  const addRoomQuality = useRecorderStore(state => state.addRoomQuality)
  const setAddRoomQuality = useRecorderStore(state => state.setAddRoomQuality)
  const quality = addRoomQuality ?? (defaultQuality || 'OD')

  const [roomInput, setRoomInput] = useState('')
  const [noteTask, setNoteTask] = useState<RecorderRoomTask | null>(null)
  const [adding, setAdding] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchText, setBatchText] = useState('')
  const [stopAllMenuOpen, setStopAllMenuOpen] = useState(false)
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const pendingDelete = useMemo(
    () => (pendingDeleteId ? (tasks.find(task => task.id === pendingDeleteId) ?? null) : null),
    [pendingDeleteId, tasks],
  )
  const stopsRecording =
    pendingDelete && ['recording', 'starting', 'stopping'].includes(pendingDelete.state)

  useEffect(() => {
    if (pendingDeleteId && !pendingDelete) setPendingDeleteId(null)
  }, [pendingDelete, pendingDeleteId])

  const otherAutoRecordCount = useMemo(
    () =>
      tasks.filter(
        t =>
          t.monitor_enabled &&
          t.state !== 'recording' &&
          t.state !== 'starting' &&
          t.state !== 'stopping',
      ).length,
    [tasks],
  )

  const detected = useMemo(() => detectRelayPlatform(roomInput), [roomInput])
  const batchParsed = useMemo(() => parseBatchRoomLines(batchText, quality), [batchText, quality])
  const canImportRelay = Boolean(
    relayRoomUrl && !tasks.some(task => task.room_url === relayRoomUrl.trim()),
  )
  const notifyEnabledCount = useMemo(
    () => tasks.filter(task => task.notify_enabled).length,
    [tasks],
  )

  const counts = useMemo(() => {
    const summary = { all: tasks.length, recording: 0, monitoring: 0, paused: 0, error: 0 }
    for (const task of tasks) {
      if (task.state === 'recording' || task.state === 'starting' || task.state === 'stopping') {
        summary.recording += 1
      } else if (task.state === 'error') {
        summary.error += 1
      } else if (task.monitor_enabled || task.notify_enabled) {
        summary.monitoring += 1
      } else {
        summary.paused += 1
      }
    }
    return summary
  }, [tasks])

  const terms = useMemo(() => roomSearchTerms(searchQuery), [searchQuery])
  const filteredTasks = useMemo(() => {
    return tasks.flatMap(task => {
      const isRec = ['recording', 'starting', 'stopping'].includes(task.state)
      const isErr = task.state === 'error'
      const isWatching = !isRec && !isErr && (task.monitor_enabled || task.notify_enabled)
      const isPaused = !isRec && !isErr && !task.monitor_enabled && !task.notify_enabled
      if (filterTab === 'recording' && !isRec) return []
      if (filterTab === 'monitoring' && !isWatching) return []
      if (filterTab === 'paused' && !isPaused) return []
      if (filterTab === 'error' && !isErr) return []
      const matches = matchMonitorRoom(task, terms)
      return matches === null ? [] : [{ task, matches }]
    })
  }, [tasks, filterTab, terms])

  const handleAddSingle = async () => {
    const trimmed = roomInput.trim()
    if (!trimmed) return
    setAdding(true)
    try {
      const res = await onAddTasks([{ room_url: trimmed, quality, monitor_enabled: true }])
      if (res.ok && res.added > 0) {
        setRoomInput('')
      }
    } finally {
      setAdding(false)
    }
  }

  const handleAddBatch = async () => {
    if (batchParsed.valid.length === 0) return
    setAdding(true)
    try {
      const res = await onAddTasks(batchParsed.valid)
      if (!res.ok) return
      if (res.added > 0 && batchParsed.invalid.length === 0) {
        setBatchText('')
        setBatchOpen(false)
      } else if (res.added > 0 && batchParsed.invalid.length > 0) {
        setBatchText(batchParsed.invalid.join('\n'))
      }
    } finally {
      setAdding(false)
    }
  }

  const handleImportRelay = async () => {
    if (!relayRoomUrl.trim()) return
    setAdding(true)
    try {
      await onAddTasks([{ room_url: relayRoomUrl.trim(), quality, monitor_enabled: true }])
    } finally {
      setAdding(false)
    }
  }

  const handleControl = async (task: RecorderRoomTask, action: 'start' | 'stop') => {
    if (busyRoomIds[task.id]) return
    await onControlTask(task, action)
  }

  const handleChangeMode = async (task: RecorderRoomTask, mode: RoomMode) => {
    if (busyRoomIds[task.id]) return
    await onChangeRoomMode(task, mode)
  }

  const handleDelete = async (task: RecorderRoomTask) => {
    if (busyRoomIds[task.id]) return
    await onDeleteTask(task)
  }

  const confirmDelete = (task: RecorderRoomTask) => {
    if (busyRoomIds[task.id]) return
    setPendingDeleteId(task.id)
  }

  const filterButtons: Array<{
    key: MonitorFilterTab
    label: string
    count: number
    tone?: StatusTone
  }> = [
    { key: 'all', label: '全部', count: counts.all },
    { key: 'recording', label: '录制中', count: counts.recording, tone: 'recording' },
    { key: 'monitoring', label: '监听中', count: counts.monitoring },
    { key: 'paused', label: '已暂停', count: counts.paused },
    { key: 'error', label: '异常', count: counts.error, tone: 'error' },
  ]

  return (
    <div className="flex min-h-[340px] flex-1 flex-col gap-3">
      <div className={cn(panelClass, 'shrink-0 p-2')}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[260px] flex-1">
            <Link2
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={roomInput}
              onChange={e => setRoomInput(e.target.value)}
              onKeyDown={e => {
                if (
                  e.key === 'Enter' &&
                  detected.kind !== 'empty' &&
                  detected.kind !== 'unsupported'
                ) {
                  void handleAddSingle()
                }
              }}
              placeholder="粘贴直播间链接（如抖音、B站、快手、虎牙、TikTok）或 .flv/.m3u8 地址..."
              className="border-transparent bg-muted/50 pr-28 pl-9 shadow-none transition-colors hover:bg-muted focus-visible:border-input focus-visible:bg-background"
              data-testid="recorder-add-input"
              disabled={disabled}
            />
            {detected.kind !== 'empty' && (
              <span
                className={cn(
                  'pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded-md px-1.5 py-0.5 text-xs font-medium',
                  detected.kind === 'unsupported'
                    ? 'bg-red-500/10 text-red-700 dark:text-red-300'
                    : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
                )}
              >
                {detected.label}
              </span>
            )}
          </div>

          <Select value={quality} onValueChange={setAddRoomQuality} disabled={disabled}>
            <SelectTrigger className="w-24 shadow-none" aria-label="清晰度">
              <SelectValue>
                {qualityOptions.find(opt => opt.value === quality)?.label ?? quality}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {qualityOptions.map(opt => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            disabled={
              disabled || adding || detected.kind === 'empty' || detected.kind === 'unsupported'
            }
            onClick={() => void handleAddSingle()}
            data-testid="recorder-add-btn"
          >
            {adding ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
            ) : (
              <Plus className="mr-1.5 h-4 w-4" />
            )}
            添加房间
          </Button>

          <Popover open={batchOpen} onOpenChange={setBatchOpen}>
            <PopoverTrigger asChild>
              <Button variant="ghost" className="px-3 text-muted-foreground" disabled={disabled}>
                <ListPlus className="mr-1.5 h-4 w-4" />
                批量导入
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-96 space-y-3 p-3.5">
              <div className="space-y-1">
                <div className="text-sm font-medium">批量粘贴直播间链接</div>
                <div className="text-xs text-muted-foreground">
                  每行一个链接，支持使用 <code className="font-mono">链接,房间别名</code> 设置别名。
                </div>
              </div>
              <Textarea
                rows={5}
                value={batchText}
                onChange={e => setBatchText(e.target.value)}
                placeholder={
                  'https://live.douyin.com/123456,一号主播\nhttps://live.bilibili.com/7890'
                }
                className="font-mono text-xs"
              />
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  可导入 {batchParsed.valid.length} 个
                  {batchParsed.invalid.length > 0
                    ? `，${batchParsed.invalid.length} 行格式不支持`
                    : ''}
                </span>
                <Button
                  size="sm"
                  disabled={adding || batchParsed.valid.length === 0}
                  onClick={() => void handleAddBatch()}
                >
                  导入全部
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          {canImportRelay && (
            <Button
              variant="ghost"
              className="px-3 text-muted-foreground"
              disabled={disabled || adding}
              onClick={() => void handleImportRelay()}
            >
              <ClipboardPaste className="mr-1.5 h-4 w-4" />
              导入转播房间
            </Button>
          )}
        </div>
      </div>

      {tasks.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <div className="inline-flex flex-wrap items-center rounded-lg bg-muted p-0.5">
            {filterButtons.map(btn => (
              <button
                key={btn.key}
                type="button"
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  filterTab === btn.key
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
                aria-pressed={filterTab === btn.key}
                data-testid={`monitor-filter-${btn.key}`}
                onClick={() => setFilterTab(btn.key)}
              >
                {btn.tone && btn.count > 0 && (
                  <StatusDot tone={btn.tone} pulse={btn.key === 'recording'} />
                )}
                {btn.label}
                <span
                  className={cn(
                    'font-mono tabular-nums',
                    filterTab === btn.key ? 'text-muted-foreground' : 'text-muted-foreground/70',
                  )}
                >
                  {btn.count}
                </span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {notifySummary && notifySummary.pending_count > 0 && (
              <span
                className="inline-flex h-7 items-center gap-1 rounded-md bg-sky-500/10 px-2 text-xs text-sky-700 dark:text-sky-300"
                data-testid="notify-pending-badge"
              >
                <Loader2 className="h-3 w-3 animate-spin" />
                推送排队 · {notifySummary.pending_count}
              </span>
            )}
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="搜索主播、标题、链接或备注"
                aria-label="搜索主播、标题、链接或备注"
                data-testid="monitor-search"
                className={cn(
                  'h-8 w-60 bg-background pl-8 text-xs shadow-none',
                  searchQuery && 'pr-7',
                )}
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {counts.recording > 0 &&
              (otherAutoRecordCount > 0 ? (
                <Popover open={stopAllMenuOpen} onOpenChange={setStopAllMenuOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      className={stopAllButtonClass}
                      data-testid="stop-all-btn"
                    >
                      <span
                        className="mr-1.5 size-2.5 rounded-[2px] bg-current"
                        aria-hidden="true"
                      />
                      停止全部录制
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-64 space-y-1.5 p-2">
                    <div className="px-1.5 py-1 text-xs text-muted-foreground">
                      另有 {otherAutoRecordCount} 个待机房间开启了自动录制
                    </div>
                    <Button
                      variant="destructive"
                      size="sm"
                      className="h-8 w-full justify-start text-xs"
                      data-testid="stop-all-and-pause-btn"
                      onClick={() => {
                        setStopAllMenuOpen(false)
                        void onStopAll(true)
                      }}
                    >
                      停止并暂停全部自动录制
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 w-full justify-start text-xs shadow-none"
                      data-testid="stop-current-only-btn"
                      onClick={() => {
                        setStopAllMenuOpen(false)
                        void onStopAll(false)
                      }}
                    >
                      仅停止当前录制（保留待机巡检）
                    </Button>
                  </PopoverContent>
                </Popover>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  className={stopAllButtonClass}
                  data-testid="stop-all-btn"
                  onClick={() => void onStopAll(true)}
                >
                  <span className="mr-1.5 size-2.5 rounded-[2px] bg-current" aria-hidden="true" />
                  停止全部录制
                </Button>
              ))}
          </div>
        </div>
      )}

      {notifySummary?.circuit_open && (
        <div
          className={cn(bannerClass, 'bg-red-500/10 text-red-700 dark:text-red-300')}
          data-testid="notify-circuit-banner"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {notifySummary.circuit_reason || 'PushPlus 推送触发熔断保护，自动推送已暂时暂停。'}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-7 bg-background px-2.5 text-xs text-foreground shadow-none"
            onClick={onOpenNotifySettings}
          >
            查看推送设置
          </Button>
        </div>
      )}

      {!notifySummary?.circuit_open &&
        notifyEnabledCount > 0 &&
        notifySummary &&
        !notifySummary.token_configured && (
          <div
            className={cn(bannerClass, 'bg-amber-500/10 text-amber-800 dark:text-amber-200')}
            data-testid="notify-setup-banner"
          >
            <div className="flex items-center gap-2">
              <BellRing className="h-4 w-4 shrink-0" />
              <span>
                已有 {notifyEnabledCount} 个房间开启了开播通知，请配置 PushPlus Token
                后即可自动推送。
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-7 bg-background px-2.5 text-xs text-foreground shadow-none"
              onClick={onOpenNotifySettings}
            >
              配置 PushPlus
            </Button>
          </div>
        )}

      {!notifySummary?.circuit_open &&
        notifyEnabledCount > 0 &&
        notifySummary?.token_configured &&
        !notifySummary.enabled && (
          <div
            className={cn(bannerClass, 'bg-amber-500/10 text-amber-800 dark:text-amber-200')}
            data-testid="notify-disabled-banner"
          >
            <div className="flex items-center gap-2">
              <BellRing className="h-4 w-4 shrink-0" />
              <span>
                已有 {notifyEnabledCount} 个房间开启了开播通知，但 PushPlus
                总开关当前处于关闭状态，开播不会自动推送。
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-7 bg-background px-2.5 text-xs text-foreground shadow-none"
              onClick={onOpenNotifySettings}
            >
              前往开启
            </Button>
          </div>
        )}

      <div
        className={cn(
          panelClass,
          '@container/rooms flex min-h-0 flex-col overflow-hidden',
          filteredTasks.length === 0 ? 'flex-1' : 'shrink',
        )}
      >
        {filteredTasks.length === 0 ? (
          <EmptyState
            icon={tasks.length === 0 ? Video : SearchX}
            title={tasks.length === 0 ? '尚未添加录制房间' : '当前筛选条件下没有匹配房间'}
            description={
              tasks.length === 0
                ? '在上方粘贴抖音、快手、B站、虎牙、斗鱼等 50+ 平台直播间链接，添加后自动巡检开播，可按房间切换自动录制或 PushPlus 通知模式。'
                : '可以切换上方状态标签或清空关键词。'
            }
            className="min-h-64 flex-1 rounded-none border-0"
            data-testid="monitor-empty-state"
          >
            {tasks.length === 0 && (
              <>
                {canImportRelay && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="shadow-none"
                    disabled={disabled || adding}
                    onClick={() => void handleImportRelay()}
                  >
                    <ClipboardPaste className="mr-1.5 h-3.5 w-3.5" />
                    导入转播房间
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="shadow-none"
                  disabled={disabled}
                  onClick={onOpenNotifySettings}
                >
                  <BellRing className="mr-1.5 h-3.5 w-3.5" />
                  配置开播推送
                </Button>
                {onOpenAssets && (
                  <Button variant="ghost" size="sm" onClick={onOpenAssets}>
                    <Film className="mr-1.5 h-3.5 w-3.5" />
                    浏览素材库{assetCount > 0 ? `（${assetCount}）` : ''}
                  </Button>
                )}
              </>
            )}
          </EmptyState>
        ) : (
          <TooltipProvider delayDuration={300}>
            <div
              className="min-h-0 flex-1 divide-y overflow-y-auto overscroll-contain scrollbar-quiet"
              data-testid="recorder-room-list"
            >
              {filteredTasks.map(({ task, matches }) => {
                const isRecording =
                  task.state === 'recording' ||
                  task.state === 'starting' ||
                  task.state === 'stopping'
                const roomMode = deriveRoomMode(task)
                const isRowBusy = Boolean(busyRoomIds[task.id])
                const status = describeRoomStatus(task, roomMode)
                const isLiveNotify =
                  roomMode === 'notify' && task.is_live && !isRecording && task.state !== 'error'
                return (
                  <div
                    key={task.id}
                    data-testid={`recorder-room-${task.id}`}
                    className={cn(
                      'flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5 transition-colors',
                      task.state === 'recording'
                        ? 'bg-emerald-500/[0.05] hover:bg-emerald-500/[0.08]'
                        : 'hover:bg-muted/40',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
                      <StatusDot tone={status.tone} pulse={status.pulse} />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="min-w-0 truncate text-sm font-medium">
                            {roomDisplayName(task)}
                          </span>
                          <span className="shrink-0 rounded-md bg-muted px-1.5 text-xs leading-5 text-muted-foreground">
                            {task.platform || '直播源'}
                          </span>
                          {task.notify_enabled && task.last_notified_at && (
                            <span
                              className="hidden shrink-0 items-center gap-1 rounded-md bg-sky-500/10 px-1.5 font-mono text-xs leading-5 text-sky-700 tabular-nums @[900px]/rooms:inline-flex dark:text-sky-300"
                              title={`最近开播推送时间：${new Date(task.last_notified_at * 1000).toLocaleString()}`}
                              data-testid={`room-notified-badge-${task.id}`}
                            >
                              <BellRing className="h-3 w-3" />
                              <span className="hidden font-sans @[1080px]/rooms:inline">
                                已推送
                              </span>
                              {new Date(task.last_notified_at * 1000).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs">
                          <span
                            className={cn('shrink-0 font-medium', STATUS_TEXT_CLASS[status.tone])}
                            data-testid={isLiveNotify ? `room-live-badge-${task.id}` : undefined}
                          >
                            {status.label}
                          </span>
                          <span className="text-muted-foreground/50" aria-hidden="true">
                            ·
                          </span>
                          {isRecording && (
                            <span className="shrink-0 font-mono tabular-nums text-muted-foreground @[820px]/rooms:hidden">
                              {formatDurationSec(task.duration_sec)} ·{' '}
                              {formatBytes(task.bytes_written)}
                            </span>
                          )}
                          {task.error ? (
                            <span
                              className="truncate text-red-600 dark:text-red-400"
                              title={task.error}
                            >
                              {task.error}
                            </span>
                          ) : (
                            <span className="truncate text-muted-foreground">
                              {task.title || task.room_url}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="hidden shrink-0 justify-end pl-1 font-mono text-xs tabular-nums text-muted-foreground @[820px]/rooms:flex">
                        {isRecording || task.bytes_written > 0 ? (
                          <span className="flex items-center gap-2">
                            <span className={cn(isRecording && 'font-medium text-foreground')}>
                              {formatDurationSec(task.duration_sec)}
                            </span>
                            {isRecording && <span>{formatBitrate(task.bitrate_bps)}</span>}
                            <span>{formatBytes(task.bytes_written)}</span>
                          </span>
                        ) : task.error ? null : (
                          <span>
                            {(task.format || defaultFormat).toUpperCase()} ·{' '}
                            {task.quality || defaultQuality}
                          </span>
                        )}
                      </div>

                      <Select
                        value={roomMode}
                        disabled={isRowBusy}
                        onValueChange={val => void handleChangeMode(task, val as RoomMode)}
                      >
                        <SelectTrigger
                          size="sm"
                          className={cn(
                            'h-8 w-[116px] border-transparent bg-muted/60 text-xs shadow-none transition-colors hover:bg-muted',
                            (roomMode === 'notify' || roomMode === 'record_notify') &&
                              'text-sky-700 dark:text-sky-300',
                            roomMode === 'paused' && 'text-muted-foreground',
                          )}
                          aria-label={`运行模式 ${roomDisplayName(task)}`}
                          data-testid={`room-mode-select-${task.id}`}
                        >
                          <SelectValue>
                            {ROOM_MODE_OPTIONS.find(opt => opt.value === roomMode)?.label}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {ROOM_MODE_OPTIONS.map(opt => (
                            <SelectItem key={opt.value} value={opt.value}>
                              <div className="flex flex-col">
                                <span>{opt.label}</span>
                                <span className="text-xs text-muted-foreground">
                                  {opt.description}
                                </span>
                              </div>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>

                      {isRecording ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 w-[92px] px-0 text-xs shadow-none"
                          disabled={isRowBusy}
                          onClick={() => void handleControl(task, 'stop')}
                        >
                          {isRowBusy ? (
                            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <span
                              className="mr-1.5 size-2.5 rounded-[2px] bg-red-500"
                              aria-hidden="true"
                            />
                          )}
                          停止录制
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 w-[92px] px-0 text-xs shadow-none"
                          disabled={isRowBusy || diskLow || disabled}
                          onClick={() => void handleControl(task, 'start')}
                        >
                          {isRowBusy ? (
                            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Play className="mr-1 h-3.5 w-3.5" />
                          )}
                          立即录制
                        </Button>
                      )}

                      <div className="flex items-center">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              className={cn(
                                rowIconButtonClass,
                                'mr-1 w-[86px] justify-start gap-1.5 px-2 text-xs font-medium',
                                task.room_note &&
                                  'bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 hover:text-sky-800 dark:text-sky-300 dark:hover:text-sky-200',
                              )}
                              data-testid={`room-note-btn-${task.id}`}
                              aria-label={`${task.room_note ? '查看或编辑' : '添加'}房间备注 ${roomDisplayName(task)}`}
                              disabled={disabled || isRowBusy}
                              onClick={() => setNoteTask(task)}
                            >
                              {task.room_note ? <NotebookPen /> : <Plus />}
                              {task.room_note ? '备注' : '添加备注'}
                            </button>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-80">
                            <div className="line-clamp-8 whitespace-pre-wrap break-words">
                              {task.room_note || '记录商品、价格与佣金'}
                            </div>
                          </TooltipContent>
                        </Tooltip>
                        <IconAction
                          label={`发送 ${roomDisplayName(task)} 到转播`}
                          tooltip="发送到转播页面"
                          onClick={() => navigate('/relay', { state: { roomUrl: task.room_url } })}
                        >
                          <ArrowRightLeft />
                        </IconAction>
                        <IconAction
                          label={`编辑 ${roomDisplayName(task)}`}
                          tooltip="单房参数与录像记录"
                          disabled={isRowBusy}
                          onClick={() => onInspectTask(task)}
                        >
                          <Settings2 />
                        </IconAction>
                        <IconAction
                          label={`删除 ${roomDisplayName(task)}`}
                          tooltip="移除房间"
                          className="hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                          disabled={isRowBusy}
                          onClick={() => confirmDelete(task)}
                        >
                          <Trash2 />
                        </IconAction>
                      </div>
                    </div>
                    {matches.length > 0 && (
                      <NoteMatches key={searchQuery} matches={matches} terms={terms} />
                    )}
                  </div>
                )
              })}
            </div>
          </TooltipProvider>
        )}
      </div>

      <RoomNoteSheet
        task={noteTask}
        onSave={onSaveNote}
        onOpenChange={open => {
          if (!open) setNoteTask(null)
        }}
      />

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={open => {
          if (!open) setPendingDeleteId(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <ConfirmIcon icon={Trash2} tone="danger" />
            <AlertDialogTitle>
              {stopsRecording ? '确认停止并删除该房间？' : '确认移除该录制房间？'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {stopsRecording
                ? `「${roomDisplayName(pendingDelete)}」当前正在录制中，删除前将安全关闭录制并保留已完成片段。`
                : `将移除「${pendingDelete ? roomDisplayName(pendingDelete) : ''}」的巡检配置与单房覆盖参数，已录制的本地素材文件不会被删除。`}
              {pendingDelete?.room_note && ' 该房间的备注也会一并删除。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => {
                const target = pendingDelete
                setPendingDeleteId(null)
                if (target) void handleDelete(target)
              }}
            >
              {stopsRecording ? '停止并删除' : '确认移除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
