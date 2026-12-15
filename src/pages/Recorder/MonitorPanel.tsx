import {
  ArrowRightLeft,
  ClipboardPaste,
  ListPlus,
  Loader2,
  Play,
  Plus,
  Settings2,
  Square,
  Trash2,
  Video,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import type { RecorderAddTaskInput, RecorderRoomTask } from 'shared/electron-api'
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
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { type MonitorFilterTab, useRecorderStore } from '@/hooks/useRecorderStore'
import { useRelayStore } from '@/hooks/useRelayStore'
import { cn } from '@/lib/utils'
import { detectRelayPlatform } from '../Relay/platformMatcher'
import {
  formatBitrate,
  formatBytes,
  formatDurationSec,
  parseBatchRoomLines,
  roomDisplayName,
  roomStateLabel,
} from './recorderModel'

interface MonitorPanelProps {
  tasks: RecorderRoomTask[]
  defaultQuality: string
  diskLow: boolean
  disabled: boolean
  onAddTasks: (items: RecorderAddTaskInput[]) => Promise<void>
  onToggleMonitor: (task: RecorderRoomTask, enabled: boolean) => Promise<void>
  onControlTask: (task: RecorderRoomTask, action: 'start' | 'stop') => Promise<void>
  onDeleteTask: (task: RecorderRoomTask) => Promise<void>
  onInspectTask: (task: RecorderRoomTask) => void
  onStopAll: () => Promise<void>
}

const qualityOptions = [
  { value: 'OD', label: '原画' },
  { value: 'BD', label: '蓝光' },
  { value: 'UHD', label: '超清' },
  { value: 'HD', label: '高清' },
  { value: 'SD', label: '标清' },
  { value: 'LD', label: '流畅' },
]

export function MonitorPanel({
  tasks,
  defaultQuality,
  diskLow,
  disabled,
  onAddTasks,
  onToggleMonitor,
  onControlTask,
  onDeleteTask,
  onInspectTask,
  onStopAll,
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
  const [adding, setAdding] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchText, setBatchText] = useState('')
  const [busyRoomId, setBusyRoomId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<RecorderRoomTask | null>(null)

  const detected = useMemo(() => detectRelayPlatform(roomInput), [roomInput])
  const batchParsed = useMemo(() => parseBatchRoomLines(batchText, quality), [batchText, quality])
  const canImportRelay = Boolean(
    relayRoomUrl && !tasks.some(task => task.room_url === relayRoomUrl.trim()),
  )

  const counts = useMemo(() => {
    const summary = { all: tasks.length, recording: 0, monitoring: 0, paused: 0, error: 0 }
    for (const task of tasks) {
      if (task.state === 'recording' || task.state === 'starting' || task.state === 'stopping') {
        summary.recording += 1
      } else if (task.state === 'monitoring') {
        summary.monitoring += 1
      } else if (task.state === 'error') {
        summary.error += 1
      } else {
        summary.paused += 1
      }
    }
    return summary
  }, [tasks])

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return tasks.filter(task => {
      if (filterTab === 'recording') {
        if (!['recording', 'starting', 'stopping'].includes(task.state)) return false
      } else if (filterTab === 'monitoring') {
        if (task.state !== 'monitoring') return false
      } else if (filterTab === 'paused') {
        if (task.state !== 'idle') return false
      } else if (filterTab === 'error') {
        if (task.state !== 'error') return false
      }
      if (!q) return true
      const haystack =
        `${task.anchor_name} ${task.custom_name} ${task.platform} ${task.title} ${task.room_url}`.toLowerCase()
      return haystack.includes(q)
    })
  }, [tasks, filterTab, searchQuery])

  const handleAddSingle = async () => {
    const trimmed = roomInput.trim()
    if (!trimmed) return
    setAdding(true)
    try {
      await onAddTasks([{ room_url: trimmed, quality, monitor_enabled: true }])
      setRoomInput('')
    } finally {
      setAdding(false)
    }
  }

  const handleAddBatch = async () => {
    if (batchParsed.valid.length === 0) return
    setAdding(true)
    try {
      await onAddTasks(batchParsed.valid)
      setBatchText('')
      setBatchOpen(false)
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
    setBusyRoomId(task.id)
    try {
      await onControlTask(task, action)
    } finally {
      setBusyRoomId(null)
    }
  }

  const confirmDelete = (task: RecorderRoomTask) => {
    if (['recording', 'starting', 'stopping'].includes(task.state)) {
      setPendingDelete(task)
      return
    }
    void onDeleteTask(task)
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
                  每行一个链接，支持使用 <code className="font-mono">链接,备注名</code>{' '}
                  设置自定义名称。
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

        <div className="flex items-center gap-2">
          <Input
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="筛选主播或标题..."
            className="h-8 w-44 text-xs"
          />
          {counts.recording > 0 && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs text-destructive"
              onClick={() => void onStopAll()}
            >
              <Square className="mr-1.5 h-3 w-3" />
              停止全部录制
            </Button>
          )}
        </div>
      </div>

      <Card className="overflow-hidden">
        {filteredTasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
            <Video className="h-8 w-8 text-muted-foreground/50" />
            <div className="text-sm font-medium">
              {tasks.length === 0 ? '尚未添加录制房间' : '当前筛选条件下没有匹配房间'}
            </div>
            <div className="max-w-md text-xs text-muted-foreground">
              {tasks.length === 0
                ? '在上方粘贴抖音、快手、B站、虎牙、斗鱼等 50+ 平台直播间链接，开启监控后开播自动录制并无损封装为 MP4。'
                : '可以切换上方状态标签或清空关键词。'}
            </div>
          </div>
        ) : (
          <div className="divide-y" data-testid="recorder-room-list">
            {filteredTasks.map(task => {
              const isRecording =
                task.state === 'recording' || task.state === 'starting' || task.state === 'stopping'
              const isRowBusy = busyRoomId === task.id
              return (
                <div
                  key={task.id}
                  data-testid={`recorder-room-${task.id}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/30"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <span
                      className={cn(
                        'h-2.5 w-2.5 shrink-0 rounded-full',
                        task.state === 'recording'
                          ? 'bg-emerald-500 animate-pulse'
                          : task.state === 'starting' || task.state === 'stopping'
                            ? 'bg-yellow-400 animate-pulse'
                            : task.state === 'monitoring'
                              ? 'bg-yellow-400'
                              : task.state === 'error'
                                ? 'bg-destructive'
                                : 'bg-muted-foreground/40',
                      )}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium">
                          {roomDisplayName(task)}
                        </span>
                        <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
                          {task.platform || '直播源'}
                        </Badge>
                        <Badge
                          variant={task.state === 'error' ? 'destructive' : 'secondary'}
                          className={cn(
                            'h-5 px-1.5 text-[11px]',
                            task.state === 'recording' &&
                              'border-transparent bg-emerald-600 text-white dark:bg-emerald-500 dark:text-emerald-950',
                          )}
                        >
                          {roomStateLabel(task.state)}
                        </Badge>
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

                  <div className="flex flex-wrap items-center gap-3">
                    {isRecording || task.bytes_written > 0 ? (
                      <div className="flex items-center gap-2 font-mono text-xs tabular-nums text-muted-foreground">
                        <span>{formatDurationSec(task.duration_sec)}</span>
                        {isRecording && <span>{formatBitrate(task.bitrate_bps)}</span>}
                        <span>{formatBytes(task.bytes_written)}</span>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {(task.format || 'ts').toUpperCase()} · {task.quality || defaultQuality}
                      </span>
                    )}

                    <div className="flex items-center gap-1.5" title="自动开播巡检监控">
                      <Switch
                        checked={task.monitor_enabled}
                        aria-label={`自动监控 ${roomDisplayName(task)}`}
                        onCheckedChange={checked => void onToggleMonitor(task, checked)}
                      />
                    </div>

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

                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title="发送到转播页面"
                      aria-label={`发送 ${roomDisplayName(task)} 到转播`}
                      onClick={() => navigate('/relay', { state: { roomUrl: task.room_url } })}
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                    </Button>

                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title="单房参数与录像记录"
                      aria-label={`编辑 ${roomDisplayName(task)}`}
                      onClick={() => onInspectTask(task)}
                    >
                      <Settings2 className="h-3.5 w-3.5" />
                    </Button>

                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      title="删除房间"
                      aria-label={`删除 ${roomDisplayName(task)}`}
                      onClick={() => confirmDelete(task)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={open => {
          if (!open) setPendingDelete(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认停止并删除该房间？</AlertDialogTitle>
            <AlertDialogDescription>
              「{pendingDelete ? roomDisplayName(pendingDelete) : ''}
              」当前正在录制中，删除前将安全关闭录制并保留已完成片段。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = pendingDelete
                setPendingDelete(null)
                if (target) void onDeleteTask(target)
              }}
            >
              停止并删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
