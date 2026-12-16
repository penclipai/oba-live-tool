import { Film, Loader2, Save, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MediaAsset, RecorderRoomTask, RecorderUpdateTaskInput } from 'shared/electron-api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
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
  SheetFooter,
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

  return (
    <Sheet open={task !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full p-0 sm:max-w-lg">
        {task && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex items-center gap-2 pr-8">
                <SheetTitle className="truncate">{roomDisplayName(task)}</SheetTitle>
                <Badge
                  variant={task.state === 'error' ? 'destructive' : 'secondary'}
                  className={cn(
                    task.state === 'recording' &&
                      'border-transparent bg-emerald-600 text-white dark:bg-emerald-500 dark:text-emerald-950',
                  )}
                >
                  {roomStateLabel(task.state)}
                </Badge>
              </div>
              <SheetDescription className="truncate font-mono text-xs">
                {task.platform || '未知平台'} · {task.room_url}
              </SheetDescription>
            </SheetHeader>

            <ScrollArea className="flex-1 px-5 py-4">
              <div className="space-y-5">
                {task.error && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                    {task.error}
                  </div>
                )}

                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="room-custom-name" className="text-xs">
                        自定义备注名
                      </Label>
                      <Input
                        id="room-custom-name"
                        value={customName}
                        onChange={e => setCustomName(e.target.value)}
                        placeholder={task.anchor_name || '留空则显示主播名'}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs">清晰度</Label>
                      <Select value={quality} onValueChange={setQuality}>
                        <SelectTrigger className="w-full">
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

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label className="text-xs">录制格式</Label>
                      <Select value={format} onValueChange={setFormat}>
                        <SelectTrigger className="w-full">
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
                      <Label className="text-xs">自动无损转 MP4</Label>
                      <Select value={remuxMode} onValueChange={setRemuxMode}>
                        <SelectTrigger className="w-full">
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

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="room-split-minutes" className="text-xs">
                        单房分段时长（分钟，留空跟随全局）
                      </Label>
                      <Input
                        id="room-split-minutes"
                        type="number"
                        min={1}
                        max={1440}
                        value={splitMinutes}
                        onChange={e => setSplitMinutes(e.target.value)}
                        placeholder="跟随全局设置"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="room-proxy-override" className="text-xs">
                        单独代理地址（可选）
                      </Label>
                      <Input
                        id="room-proxy-override"
                        value={proxyOverride}
                        onChange={e => setProxyOverride(e.target.value)}
                        placeholder="如 127.0.0.1:7890"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label className="text-xs">运行模式</Label>
                      <Select value={roomMode} onValueChange={val => setRoomMode(val as RoomMode)}>
                        <SelectTrigger className="w-full">
                          <SelectValue>
                            {ROOM_MODE_OPTIONS.find(opt => opt.value === roomMode)?.label}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {ROOM_MODE_OPTIONS.map(opt => (
                            <SelectItem key={opt.value} value={opt.value}>
                              <div className="flex flex-col">
                                <span>{opt.label}</span>
                                <span className="text-[11px] text-muted-foreground">
                                  {opt.description}
                                </span>
                              </div>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {task.last_notified_at && (
                        <p className="text-[11px] text-muted-foreground">
                          最近推送：{new Date(task.last_notified_at * 1000).toLocaleString()}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="room-cookie-override" className="text-xs">
                        房间独立 Cookie（优先于平台共享池）
                      </Label>
                      {task.cookie_override === 'configured' && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-xs text-destructive"
                          disabled={saving}
                          onClick={() => void handleClearCookieOverride()}
                        >
                          <Trash2 className="mr-1 h-3 w-3" />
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
                    />
                  </div>
                </div>

                <div className="space-y-2 border-t pt-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-medium">已录制素材（{roomAssets.length}）</h4>
                  </div>
                  {roomAssets.length === 0 ? (
                    <div className="rounded-md bg-muted/40 px-3 py-3 text-xs text-muted-foreground">
                      该房间暂无已保存的视频素材。
                    </div>
                  ) : (
                    <div className="divide-y rounded-md border">
                      {roomAssets.slice(0, 6).map(asset => (
                        <button
                          key={asset.id}
                          type="button"
                          onClick={() => onOpenAsset(asset)}
                          className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/50"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <Film className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate font-medium">
                              {asset.title || asset.anchor_name}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums text-muted-foreground">
                            <span>{asset.container.toUpperCase()}</span>
                            <span>{formatDurationSec(asset.duration_sec)}</span>
                            <span>{formatBytes(asset.size_bytes)}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-2 border-t pt-4">
                  <h4 className="text-sm font-medium">房间事件记录</h4>
                  {roomLogs.length === 0 ? (
                    <div className="rounded-md bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
                      暂无事件记录。
                    </div>
                  ) : (
                    <div className="max-h-40 overflow-y-auto rounded-md border bg-muted/20 p-2 font-mono text-xs">
                      {roomLogs.map(entry => (
                        <div
                          key={entry.seq}
                          className={
                            entry.level === 'error'
                              ? 'py-0.5 text-destructive'
                              : 'py-0.5 text-muted-foreground'
                          }
                        >
                          [{new Date(entry.time * 1000).toLocaleTimeString()}] {entry.message}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </ScrollArea>

            <SheetFooter className="border-t px-5 py-3 sm:flex-row sm:justify-end">
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                关闭
              </Button>
              <Button disabled={saving || savingDisabled} onClick={() => void handleSave()}>
                {saving || savingDisabled ? (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                ) : (
                  <Save className="mr-1.5 h-4 w-4" />
                )}
                保存房间设置
              </Button>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
