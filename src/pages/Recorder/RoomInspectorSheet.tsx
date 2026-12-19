import { AlertTriangle, Film, Loader2, Save, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  MediaAsset,
  RecorderRoomState,
  RecorderRoomTask,
  RecorderUpdateTaskInput,
} from 'shared/electron-api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import {
  deriveRoomMode,
  formatBytes,
  formatDurationSec,
  ROOM_MODE_OPTIONS,
  type RoomMode,
  roomDisplayName,
  roomModeToFlags,
  roomStateLabel,
} from './recorderModel'
import {
  fieldHintClass,
  fieldLabelClass,
  SettingRow,
  SheetSection,
  StatusDot,
  type StatusTone,
  sheetBodyClass,
  sheetContentClass,
  sheetFooterClass,
  sheetHeaderClass,
} from './recorderUi'

interface RoomInspectorSheetProps {
  task: RecorderRoomTask | null
  assets: MediaAsset[]
  savingDisabled?: boolean
  onOpenChange: (open: boolean) => void
  onSave: (id: string, patch: RecorderUpdateTaskInput) => Promise<void>
  onOpenAsset: (asset: MediaAsset) => void
  logs: Array<{ seq: number; time: number; level: string; room_id: string; message: string }>
}

const qualityChoices = [
  { value: '__inherit__', label: '跟随全局设置' },
  { value: 'OD', label: '原画 (OD)' },
  { value: 'BD', label: '蓝光 (BD)' },
  { value: 'UHD', label: '超清 (UHD)' },
  { value: 'HD', label: '高清 (HD)' },
  { value: 'SD', label: '标清 (SD)' },
  { value: 'LD', label: '流畅 (LD)' },
]

const formatChoices = [
  { value: '__inherit__', label: '跟随全局设置' },
  { value: 'ts', label: 'TS 流媒体分段容错' },
  { value: 'mp4', label: 'MP4 直录' },
  { value: 'flv', label: 'FLV 容器' },
  { value: 'mkv', label: 'MKV 容器' },
  { value: 'mp3', label: 'MP3 仅音频' },
  { value: 'm4a', label: 'M4A 仅音频' },
]

const remuxChoices = [
  { value: '__inherit__', label: '跟随全局设置' },
  { value: 'yes', label: '结束后自动无损转 MP4' },
  { value: 'no', label: '保留原容器，不自动转换' },
]

// `md:text-xs` is required because the shared Input sets `md:text-sm`, which a bare `text-xs` cannot override.
const monoInputClass = 'font-mono text-xs tabular-nums md:text-xs'

const quietDestructiveClass =
  'text-red-600 hover:bg-red-500/10 hover:text-red-600 dark:text-red-400 dark:hover:text-red-400'

const neutralPillClass = 'bg-muted text-muted-foreground'
const transitionalPillClass = 'bg-amber-500/10 text-amber-700 dark:text-amber-300'

const ROOM_STATE_PILL: Record<RecorderRoomState, { tone: StatusTone; className: string }> = {
  recording: {
    tone: 'recording',
    className: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  },
  starting: { tone: 'warning', className: transitionalPillClass },
  stopping: { tone: 'warning', className: transitionalPillClass },
  error: { tone: 'error', className: 'bg-red-500/10 text-red-700 dark:text-red-300' },
  monitoring: { tone: 'idle', className: neutralPillClass },
  idle: { tone: 'off', className: neutralPillClass },
}

export function RoomInspectorSheet({
  task,
  assets,
  savingDisabled = false,
  onOpenChange,
  onSave,
  onOpenAsset,
  logs,
}: RoomInspectorSheetProps) {
  const hydratedIdRef = useRef<string | null>(null)
  const [customName, setCustomName] = useState('')
  const [roomMode, setRoomMode] = useState<RoomMode>('record')
  const [quality, setQuality] = useState('__inherit__')
  const [format, setFormat] = useState('__inherit__')
  const [remuxMode, setRemuxMode] = useState('__inherit__')
  const [splitMinutes, setSplitMinutes] = useState('')
  const [proxyOverride, setProxyOverride] = useState('')
  const [cookieOverride, setCookieOverride] = useState('')
  const [cookieTouched, setCookieTouched] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!task) {
      hydratedIdRef.current = null
      return
    }
    if (hydratedIdRef.current === task.id) return
    hydratedIdRef.current = task.id
    setCustomName(task.custom_name || '')
    setRoomMode(deriveRoomMode(task))
    setQuality(task.quality || '__inherit__')
    setFormat(task.format || '__inherit__')
    setRemuxMode(task.auto_remux_mp4 === null ? '__inherit__' : task.auto_remux_mp4 ? 'yes' : 'no')
    setSplitMinutes(task.split_seconds ? String(Math.round(task.split_seconds / 60)) : '')
    setProxyOverride(task.proxy_override || '')
    setCookieOverride('')
    setCookieTouched(false)
  }, [task])

  const roomAssets = useMemo(
    () => (task ? assets.filter(asset => asset.room_id === task.id) : []),
    [assets, task],
  )

  const roomLogs = useMemo(
    () => (task ? logs.filter(item => item.room_id === task.id).slice(-25) : []),
    [logs, task],
  )

  const handleSave = async () => {
    if (!task) return
    setSaving(true)
    try {
      const minutesNum = Number.parseInt(splitMinutes.trim(), 10)
      const patch: RecorderUpdateTaskInput = {
        custom_name: customName.trim(),
        ...roomModeToFlags(roomMode),
        quality: quality === '__inherit__' ? '' : quality,
        format: format === '__inherit__' ? '' : format,
        auto_remux_mp4: remuxMode === '__inherit__' ? null : remuxMode === 'yes',
        split_seconds:
          Number.isFinite(minutesNum) && minutesNum > 0 ? Math.min(1440, minutesNum) * 60 : null,
        proxy_override: proxyOverride.trim(),
      }
      if (cookieTouched && cookieOverride.trim()) {
        patch.cookie_override = cookieOverride.trim()
      }
      await onSave(task.id, patch)
      setCookieTouched(false)
      setCookieOverride('')
    } finally {
      setSaving(false)
    }
  }

  const handleClearCookieOverride = async () => {
    if (!task) return
    setSaving(true)
    try {
      await onSave(task.id, { clear_cookie: true })
      setCookieOverride('')
      setCookieTouched(false)
    } finally {
      setSaving(false)
    }
  }

  const statePill = task ? (ROOM_STATE_PILL[task.state] ?? ROOM_STATE_PILL.idle) : null

  return (
    <Sheet open={task !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" className={cn(sheetContentClass, 'sm:max-w-lg')}>
        {task && statePill && (
          <>
            <SheetHeader className={sheetHeaderClass}>
              <div className="flex min-w-0 items-center gap-2">
                <SheetTitle className="truncate text-base">{roomDisplayName(task)}</SheetTitle>
                <span
                  className={cn(
                    'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium',
                    statePill.className,
                  )}
                >
                  <StatusDot tone={statePill.tone} pulse={task.state === 'recording'} />
                  {roomStateLabel(task.state)}
                </span>
              </div>
              <SheetDescription className="flex min-w-0 items-center gap-1.5 text-xs">
                <span className="shrink-0">{task.platform || '未知平台'}</span>
                <span aria-hidden="true">·</span>
                <span className="truncate font-mono">{task.room_url}</span>
              </SheetDescription>
            </SheetHeader>

            <div className={sheetBodyClass}>
              {task.error && (
                <div className="mt-5 flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2.5 text-xs leading-relaxed text-red-700 dark:text-red-300">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{task.error}</span>
                </div>
              )}

              <SheetSection title="基本设置">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="room-custom-name" className={fieldLabelClass}>
                      房间别名
                    </Label>
                    <Input
                      id="room-custom-name"
                      value={customName}
                      onChange={e => setCustomName(e.target.value)}
                      placeholder={task.anchor_name || '留空则显示主播名'}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="room-quality-select" className={fieldLabelClass}>
                      清晰度
                    </Label>
                    <Select value={quality} onValueChange={setQuality}>
                      <SelectTrigger id="room-quality-select" className="w-full">
                        <SelectValue>
                          {qualityChoices.find(q => q.value === quality)?.label}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {qualityChoices.map(choice => (
                          <SelectItem key={choice.value} value={choice.value}>
                            {choice.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <SettingRow
                  htmlFor="room-mode-select"
                  label="运行模式"
                  hint={
                    task.last_notified_at ? (
                      <>
                        最近推送：
                        <span className="font-mono tabular-nums">
                          {new Date(task.last_notified_at * 1000).toLocaleString()}
                        </span>
                      </>
                    ) : undefined
                  }
                >
                  <Select value={roomMode} onValueChange={val => setRoomMode(val as RoomMode)}>
                    <SelectTrigger id="room-mode-select" className="w-40">
                      <SelectValue>
                        {ROOM_MODE_OPTIONS.find(opt => opt.value === roomMode)?.label}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent align="end">
                      {ROOM_MODE_OPTIONS.map(opt => (
                        <SelectItem key={opt.value} value={opt.value}>
                          <div className="flex flex-col">
                            <span>{opt.label}</span>
                            <span className="text-xs text-muted-foreground">{opt.description}</span>
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingRow>
              </SheetSection>

              <SheetSection title="录制参数">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="room-format-select" className={fieldLabelClass}>
                      录制格式
                    </Label>
                    <Select value={format} onValueChange={setFormat}>
                      <SelectTrigger id="room-format-select" className="w-full">
                        <SelectValue>
                          {formatChoices.find(f => f.value === format)?.label}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {formatChoices.map(choice => (
                          <SelectItem key={choice.value} value={choice.value}>
                            {choice.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="room-remux-select" className={fieldLabelClass}>
                      自动无损转 MP4
                    </Label>
                    <Select value={remuxMode} onValueChange={setRemuxMode}>
                      <SelectTrigger id="room-remux-select" className="w-full">
                        <SelectValue>
                          {remuxChoices.find(r => r.value === remuxMode)?.label}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {remuxChoices.map(choice => (
                          <SelectItem key={choice.value} value={choice.value}>
                            {choice.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <SettingRow htmlFor="room-split-minutes" label="单房分段时长（分钟，留空跟随全局）">
                  <Input
                    id="room-split-minutes"
                    type="number"
                    min={1}
                    max={1440}
                    value={splitMinutes}
                    onChange={e => setSplitMinutes(e.target.value)}
                    placeholder="跟随全局设置"
                    className={cn('h-8 w-32', monoInputClass)}
                  />
                </SettingRow>
              </SheetSection>

              <SheetSection title="网络与 Cookie">
                <div className="space-y-1.5">
                  <Label htmlFor="room-proxy-override" className={fieldLabelClass}>
                    单独代理地址（可选）
                  </Label>
                  <Input
                    id="room-proxy-override"
                    value={proxyOverride}
                    onChange={e => setProxyOverride(e.target.value)}
                    placeholder="如 127.0.0.1:7890"
                    className={monoInputClass}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex min-h-7 items-center justify-between gap-2">
                    <Label htmlFor="room-cookie-override" className={fieldLabelClass}>
                      房间独立 Cookie（优先于平台共享池）
                    </Label>
                    {task.cookie_override === 'configured' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className={cn(
                          'h-7 gap-1.5 px-2 text-xs [&_svg]:size-3.5',
                          quietDestructiveClass,
                        )}
                        disabled={saving}
                        onClick={() => void handleClearCookieOverride()}
                      >
                        <Trash2 />
                        清除独立 Cookie
                      </Button>
                    )}
                  </div>
                  <Textarea
                    id="room-cookie-override"
                    rows={2}
                    value={cookieOverride}
                    onChange={e => {
                      setCookieOverride(e.target.value)
                      setCookieTouched(true)
                    }}
                    placeholder={
                      task.cookie_override === 'configured'
                        ? '已配置独立 Cookie；留空保存不会覆盖'
                        : '留空则自动读取该平台的共享 Cookie'
                    }
                    className="font-mono text-xs leading-5 md:text-xs"
                  />
                </div>
              </SheetSection>

              <SheetSection title={<span>已录制素材（{roomAssets.length}）</span>}>
                {roomAssets.length === 0 ? (
                  <p className={fieldHintClass}>该房间暂无已保存的视频素材。</p>
                ) : (
                  <div className="-mx-2">
                    {roomAssets.slice(0, 6).map(asset => (
                      <button
                        key={asset.id}
                        type="button"
                        onClick={() => onOpenAsset(asset)}
                        className="flex w-full items-center justify-between gap-3 rounded-md px-2 py-2 text-left text-xs transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Film className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate font-medium">
                            {asset.title || asset.anchor_name}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-3 font-mono text-muted-foreground tabular-nums">
                          <span className="w-8">{asset.container.toUpperCase()}</span>
                          <span className="w-16 text-right">
                            {formatDurationSec(asset.duration_sec)}
                          </span>
                          <span className="w-16 text-right">{formatBytes(asset.size_bytes)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </SheetSection>

              <SheetSection title="房间事件记录">
                {roomLogs.length === 0 ? (
                  <p className={fieldHintClass}>暂无事件记录。</p>
                ) : (
                  <div className="max-h-40 overflow-y-auto overscroll-contain scrollbar-quiet rounded-md bg-muted/40 px-3 py-2 font-mono text-xs leading-5 tabular-nums">
                    {roomLogs.map(entry => (
                      <div
                        key={entry.seq}
                        className={cn(
                          'break-words',
                          entry.level === 'error'
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-muted-foreground',
                        )}
                      >
                        [{new Date(entry.time * 1000).toLocaleTimeString()}] {entry.message}
                      </div>
                    ))}
                  </div>
                )}
              </SheetSection>
            </div>

            <div className={sheetFooterClass}>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                关闭
              </Button>
              <Button disabled={saving || savingDisabled} onClick={() => void handleSave()}>
                {saving || savingDisabled ? <Loader2 className="animate-spin" /> : <Save />}
                保存房间设置
              </Button>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
