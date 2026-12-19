import {
  AlertTriangle,
  ArrowRightLeft,
  BellRing,
  ClipboardPaste,
  Film,
  ListPlus,
  Loader2,
  NotebookPen,
  Play,
  Plus,
  Settings2,
  Square,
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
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
import { matchMonitorRoom, type NoteMatch, roomSearchTerms } from './roomSearch'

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
      className="ml-5 min-w-0 flex-1 basis-full border-l-2 border-sky-500/40 pl-3 text-sm leading-6"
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
            <mark key={i} className="rounded-sm bg-amber-200 text-zinc-950">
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
          className="text-xs text-sky-700 hover:underline dark:text-sky-300"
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

  const filterButtons: Array<{ key: MonitorFilterTab; label: string; count: number }> = [
    { key: 'all', label: '全部', count: counts.all },
    { key: 'recording', label: '录制中', count: counts.recording },
    { key: 'monitoring', label: '监听中', count: counts.monitoring },
    { key: 'paused', label: '已暂停', count: counts.paused },
    { key: 'error', label: '异常', count: counts.error },
  ]

  return (
    <div className="space-y-3">
      <Card className="p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[260px] flex-1">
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
              className="pr-28"
              data-testid="recorder-add-input"
              disabled={disabled}
            />
            {detected.kind !== 'empty' && (
              <Badge
                variant={detected.kind === 'unsupported' ? 'destructive' : 'secondary'}
                className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-xs"
              >
                {detected.label}
              </Badge>
            )}
          </div>

          <Select value={quality} onValueChange={setAddRoomQuality} disabled={disabled}>
            <SelectTrigger className="w-24">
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
              <Button variant="outline" disabled={disabled}>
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
              variant="outline"
              disabled={disabled || adding}
              onClick={() => void handleImportRelay()}
            >
              <ClipboardPaste className="mr-1.5 h-4 w-4" />
              导入转播房间
            </Button>
          )}
        </div>
      </Card>

      {tasks.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {filterButtons.map(btn => (
              <Button
                key={btn.key}
                variant={filterTab === btn.key ? 'secondary' : 'ghost'}
                size="sm"
                className="h-8 px-2.5 text-xs"
                aria-pressed={filterTab === btn.key}
                data-testid={`monitor-filter-${btn.key}`}
                onClick={() => setFilterTab(btn.key)}
              >
                {btn.label}
                <span className="ml-1.5 font-mono text-muted-foreground">{btn.count}</span>
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {notifySummary && notifySummary.pending_count > 0 && (
              <Badge
                variant="outline"
                className="h-7 gap-1 border-sky-500/40 bg-sky-500/10 px-2 text-xs font-normal text-sky-700 dark:text-sky-300"
                data-testid="notify-pending-badge"
              >
                <Loader2 className="h-3 w-3 animate-spin" />
                推送排队 · {notifySummary.pending_count}
              </Badge>
            )}
            <div className="relative">
              <Input
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="搜索主播、标题、链接或备注"
                aria-label="搜索主播、标题、链接或备注"
                data-testid="monitor-search"
                className={cn('h-8 w-56 text-xs', searchQuery && 'pr-7')}
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded-sm text-muted-foreground hover:text-foreground"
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
                      className="h-8 text-xs text-destructive"
                      data-testid="stop-all-btn"
                    >
                      <Square className="mr-1.5 h-3 w-3" />
                      停止全部录制
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-64 p-2 space-y-1.5">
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
                      className="h-8 w-full justify-start text-xs"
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
                  className="h-8 text-xs text-destructive"
                  data-testid="stop-all-btn"
                  onClick={() => void onStopAll(true)}
                >
                  <Square className="mr-1.5 h-3 w-3" />
                  停止全部录制
                </Button>
              ))}
          </div>
        </div>
      )}

      {notifySummary?.circuit_open && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3.5 py-2 text-xs text-destructive"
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
            className="h-7 px-2.5 text-xs"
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
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300"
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
              className="h-7 px-2.5 text-xs"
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
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300"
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
              className="h-7 px-2.5 text-xs"
              onClick={onOpenNotifySettings}
            >
              前往开启
            </Button>
          </div>
        )}

      <Card className="overflow-hidden">
        {filteredTasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
            <Video className="h-8 w-8 text-muted-foreground/50" />
            <div className="space-y-1">
              <div className="text-sm font-medium">
                {tasks.length === 0 ? '尚未添加录制房间' : '当前筛选条件下没有匹配房间'}
              </div>
              <div className="max-w-md text-xs text-muted-foreground">
                {tasks.length === 0
                  ? '在上方粘贴抖音、快手、B站、虎牙、斗鱼等 50+ 平台直播间链接，添加后自动巡检开播，可按房间切换自动录制或 PushPlus 通知模式。'
                  : '可以切换上方状态标签或清空关键词。'}
              </div>
            </div>
            {tasks.length === 0 && (
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {canImportRelay && (
                  <Button
                    variant="outline"
                    size="sm"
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
              </div>
            )}
          </div>
        ) : (
          <TooltipProvider delayDuration={300}>
            <div className="divide-y" data-testid="recorder-room-list">
              {filteredTasks.map(({ task, matches }) => {
                const isRecording =
                  task.state === 'recording' ||
                  task.state === 'starting' ||
                  task.state === 'stopping'
                const roomMode = deriveRoomMode(task)
                const isRowBusy = Boolean(busyRoomIds[task.id])
                return (
                  <div
                    key={task.id}
                    data-testid={`recorder-room-${task.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/30"
                  >
                    <div className="flex min-w-0 flex-1 basis-48 items-center gap-3">
                      <span
                        className={cn(
                          'h-2.5 w-2.5 shrink-0 rounded-full',
                          task.state === 'recording'
                            ? task.write_health === 'stalled'
                              ? 'bg-amber-500 animate-pulse'
                              : task.write_health === 'connecting'
                                ? 'bg-amber-400 animate-pulse'
                                : 'bg-emerald-500 animate-pulse'
                            : task.state === 'starting' || task.state === 'stopping'
                              ? 'bg-yellow-400 animate-pulse'
                              : task.state === 'error'
                                ? 'bg-destructive'
                                : roomMode === 'notify'
                                  ? cn('bg-sky-500', task.is_live && 'animate-pulse')
                                  : roomMode === 'paused'
                                    ? 'bg-muted-foreground/40'
                                    : 'bg-yellow-400',
                        )}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium">
                            {roomDisplayName(task)}
                          </span>
                          <Badge variant="outline" className="h-5 px-1.5 text-xs">
                            {task.platform || '直播源'}
                          </Badge>
                          {roomMode === 'notify' &&
                            task.is_live &&
                            !isRecording &&
                            task.state !== 'error' && (
                              <Badge
                                variant="outline"
                                className="h-5 border-sky-500/40 bg-sky-500/10 px-1.5 text-xs text-sky-700 dark:text-sky-300"
                                data-testid={`room-live-badge-${task.id}`}
                              >
                                直播中
                              </Badge>
                            )}
                          {task.notify_enabled && task.last_notified_at && (
                            <Badge
                              variant="outline"
                              className="h-5 border-emerald-500/30 bg-emerald-500/10 px-1.5 font-mono text-xs font-normal text-emerald-700 dark:text-emerald-300"
                              title={`最近开播推送时间：${new Date(task.last_notified_at * 1000).toLocaleString()}`}
                              data-testid={`room-notified-badge-${task.id}`}
                            >
                              已推送{' '}
                              {new Date(task.last_notified_at * 1000).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </Badge>
                          )}
                          {(isRecording || task.state === 'error') && (
                            <Badge
                              variant={task.state === 'error' ? 'destructive' : 'secondary'}
                              className={cn(
                                'h-5 px-1.5 text-xs',
                                task.state === 'recording' &&
                                  (task.write_health === 'stalled'
                                    ? 'border-transparent bg-amber-500 text-amber-950'
                                    : task.write_health === 'connecting'
                                      ? ''
                                      : 'border-transparent bg-emerald-600 text-white dark:bg-emerald-500 dark:text-emerald-950'),
                              )}
                            >
                              {roomWriteHealthLabel(task)}
                            </Badge>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {task.error ? (
                            <span className="text-destructive">{task.error}</span>
                          ) : (
                            task.title || task.room_url
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      {isRecording || task.bytes_written > 0 ? (
                        <div className="flex items-center gap-2 font-mono text-xs tabular-nums text-muted-foreground">
                          <span>{formatDurationSec(task.duration_sec)}</span>
                          {isRecording && <span>{formatBitrate(task.bitrate_bps)}</span>}
                          <span>{formatBytes(task.bytes_written)}</span>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {(task.format || defaultFormat).toUpperCase()} ·{' '}
                          {task.quality || defaultQuality}
                        </span>
                      )}

                      <Select
                        value={roomMode}
                        disabled={isRowBusy}
                        onValueChange={val => void handleChangeMode(task, val as RoomMode)}
                      >
                        <SelectTrigger
                          size="sm"
                          className={cn(
                            'h-8 w-[122px] text-xs',
                            (roomMode === 'notify' || roomMode === 'record_notify') &&
                              'border-sky-500/40 bg-sky-500/5 text-sky-700 dark:text-sky-300',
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
                          className="h-8 px-2.5 text-xs"
                          disabled={isRowBusy}
                          onClick={() => void handleControl(task, 'stop')}
                        >
                          {isRowBusy ? (
                            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Square className="mr-1 h-3.5 w-3.5" />
                          )}
                          停止录制
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-8 px-2.5 text-xs"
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

                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            className={cn(
                              'h-8 gap-1.5 px-2 text-xs',
                              task.room_note
                                ? 'bg-sky-500/10 text-sky-700 hover:bg-sky-500/15 hover:text-sky-800 dark:text-sky-300 dark:hover:text-sky-200'
                                : 'text-muted-foreground',
                            )}
                            data-testid={`room-note-btn-${task.id}`}
                            aria-label={`${task.room_note ? '查看或编辑' : '添加'}房间备注 ${roomDisplayName(task)}`}
                            disabled={disabled || isRowBusy}
                            onClick={() => setNoteTask(task)}
                          >
                            {task.room_note ? <NotebookPen /> : <Plus />}
                            {task.room_note ? '备注' : '添加备注'}
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-80">
                          <div className="line-clamp-8 whitespace-pre-wrap break-words">
                            {task.room_note || '记录商品、价格与佣金'}
                          </div>
                        </TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8"
                            aria-label={`发送 ${roomDisplayName(task)} 到转播`}
                            onClick={() =>
                              navigate('/relay', { state: { roomUrl: task.room_url } })
                            }
                          >
                            <ArrowRightLeft className="h-3.5 w-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>发送到转播页面</TooltipContent>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8"
                            disabled={isRowBusy}
                            aria-label={`编辑 ${roomDisplayName(task)}`}
                            onClick={() => onInspectTask(task)}
                          >
                            <Settings2 className="h-3.5 w-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>单房参数与录像记录</TooltipContent>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground hover:text-destructive"
                            disabled={isRowBusy}
                            aria-label={`删除 ${roomDisplayName(task)}`}
                            onClick={() => confirmDelete(task)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>移除房间</TooltipContent>
                      </Tooltip>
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
      </Card>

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
