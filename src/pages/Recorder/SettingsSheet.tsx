import { FolderOpen, Loader2, Save, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { RecorderSettings } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { type RecorderSettingsTab, useRecorderStore } from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { RELAY_PLATFORMS } from '../Relay/platformMatcher'
import { NotifySettingsTab } from './NotifySettingsTab'

interface SettingsSheetProps {
  open: boolean
  settings: RecorderSettings | null
  sharedCookies: Record<string, boolean>
  serviceError?: string
  onEnsureReady: () => void
  onOpenChange: (open: boolean) => void
  onSaved: () => Promise<void>
}

const formatOptions = [
  { value: 'ts', label: 'TS（推荐）', description: '断流不损坏文件，结束后自动无损转 MP4' },
  { value: 'mp4', label: 'MP4 直录', description: '分片 Moov 直写，直接可读' },
  { value: 'flv', label: 'FLV', description: '标准 H.264 直播流直录容器' },
  { value: 'mkv', label: 'MKV', description: '多轨兼容容器' },
  { value: 'mp3', label: 'MP3', description: '仅保存音频轨（320kbps）' },
  { value: 'm4a', label: 'M4A', description: '仅保存 AAC 音频轨' },
] as const

const qualityOptions = [
  { value: 'OD', label: '原画' },
  { value: 'BD', label: '蓝光' },
  { value: 'UHD', label: '超清' },
  { value: 'HD', label: '高清' },
  { value: 'SD', label: '标清' },
  { value: 'LD', label: '流畅' },
] as const

const defaultCookiePlatforms = [
  '抖音直播',
  '快手直播',
  'B站直播',
  '虎牙直播',
  '斗鱼直播',
  '小红书直播',
  'TikTok直播',
  'TwitchTV',
  'Youtube',
  '淘宝直播',
  '京东直播',
  'SOOP',
  'CHZZK',
  '微博直播',
]

export function SettingsSheet({
  open,
  settings,
  sharedCookies,
  serviceError,
  onEnsureReady,
  onOpenChange,
  onSaved,
}: SettingsSheetProps) {
  const { toast } = useToast()
  const hydratedRef = useRef(false)
  const settingsTab = useRecorderStore(state => state.settingsTab)
  const setSettingsTab = useRecorderStore(state => state.setSettingsTab)
  const selectedCookiePlatform = useRecorderStore(state => state.selectedCookiePlatform)
  const setSelectedCookiePlatform = useRecorderStore(state => state.setSelectedCookiePlatform)
  const [draft, setDraft] = useState<RecorderSettings | null>(null)
  const [cookieInput, setCookieInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [savingCookie, setSavingCookie] = useState(false)

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false
      return
    }
    if (!settings) {
      onEnsureReady()
      return
    }
    if (hydratedRef.current) return
    hydratedRef.current = true
    setDraft({ ...settings, proxy_platforms: [...settings.proxy_platforms] })
    setCookieInput('')
  }, [open, settings, onEnsureReady])

  const overseasPlatforms = useMemo(
    () => RELAY_PLATFORMS.filter(p => p.region === 'overseas').map(p => p.name),
    [],
  )

  const allCookiePlatforms = useMemo(() => {
    const names = new Set<string>(defaultCookiePlatforms)
    for (const p of RELAY_PLATFORMS) names.add(p.name)
    return Array.from(names)
  }, [])

  const handleBrowseDir = async () => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.selectSaveDir)
    const chosenPath = res.path
    if (res.ok && !res.canceled && chosenPath) {
      setDraft(prev => (prev ? { ...prev, save_dir: chosenPath } : prev))
    } else if (!res.ok && res.error) {
      toast.error(res.error)
    }
  }

  const handleOpenDir = async () => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.openSaveDir)
    if (!res.ok && res.error) toast.error(res.error)
  }

  const handleSaveSettings = async () => {
    if (!draft) return
    setSaving(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateSettings, draft)
      if (!res || res.ok === false || !res.serviceRunning || res.error) {
        toast.error(res?.error || '保存录制设置失败')
        return
      }
      toast.success('录制设置已保存')
      await onSaved()
      onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  const handleSavePlatformCookie = async () => {
    if (!cookieInput.trim()) {
      toast.error('请先粘贴该平台的 Cookie 内容')
      return
    }
    setSavingCookie(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateCookies, {
        updates: { [selectedCookiePlatform]: cookieInput.trim() },
      })
      if (!res.ok) {
        toast.error(res.error || '保存平台 Cookie 失败')
        return
      }
      setCookieInput('')
      toast.success(`已保存「${selectedCookiePlatform}」共享 Cookie`)
      await onSaved()
    } finally {
      setSavingCookie(false)
    }
  }

  const handleClearPlatformCookie = async () => {
    setSavingCookie(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateCookies, {
        clear: [selectedCookiePlatform],
      })
      if (!res.ok) {
        toast.error(res.error || '清除 Cookie 失败')
        return
      }
      setCookieInput('')
      toast.success(`已清除「${selectedCookiePlatform}」共享 Cookie`)
      await onSaved()
    } finally {
      setSavingCookie(false)
    }
  }

  const toggleProxyPlatform = (name: string, checked: boolean) => {
    setDraft(prev => {
      if (!prev) return prev
      const next = new Set(prev.proxy_platforms)
      if (checked) next.add(name)
      else next.delete(name)
      return { ...prev, proxy_platforms: Array.from(next) }
    })
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full p-0 sm:max-w-xl">
        <SheetHeader className="border-b px-5 py-4">
          <SheetTitle>录制设置</SheetTitle>
          <SheetDescription>
            配置存储归档、封装格式、网络巡检、共享 Cookie 与开播推送。
          </SheetDescription>
        </SheetHeader>

        {!draft ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-muted-foreground">
            {serviceError ? (
              <>
                <p className="text-destructive">{serviceError}</p>
                <Button variant="outline" size="sm" onClick={onEnsureReady}>
                  重试连接后台服务
                </Button>
              </>
            ) : (
              <>
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                <span>正在启动并读取录制配置...</span>
              </>
            )}
          </div>
        ) : (
          <>
            <Tabs
              value={settingsTab}
              onValueChange={val => setSettingsTab(val as RecorderSettingsTab)}
              className="flex min-h-0 flex-1 flex-col"
            >
              <div className="border-b px-5 pt-3 pb-2">
                <TabsList className="grid w-full grid-cols-5">
                  <TabsTrigger value="storage">存储归档</TabsTrigger>
                  <TabsTrigger value="format">录制与封装</TabsTrigger>
                  <TabsTrigger value="network">网络与监控</TabsTrigger>
                  <TabsTrigger value="cookies">平台 Cookie</TabsTrigger>
                  <TabsTrigger value="notify" data-testid="recorder-settings-tab-notify">
                    开播推送
                  </TabsTrigger>
                </TabsList>
              </div>

              <ScrollArea
                className={cn('min-h-0 flex-1 px-5 py-4', settingsTab === 'notify' && 'hidden')}
              >
                <TabsContent value="storage" className="mt-0 space-y-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="save-dir-input" className="text-xs">
                      保存根目录
                    </Label>
                    <div className="flex gap-2">
                      <Input
                        id="save-dir-input"
                        value={draft.save_dir}
                        onChange={e => setDraft({ ...draft, save_dir: e.target.value })}
                        className="font-mono text-xs"
                      />
                      <Button variant="outline" size="sm" onClick={() => void handleBrowseDir()}>
                        选择
                      </Button>
                      <Button
                        variant="outline"
                        size="icon"
                        aria-label="打开保存目录"
                        onClick={() => void handleOpenDir()}
                      >
                        <FolderOpen className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="min-free-gb" className="text-xs">
                      磁盘空间保护阈值（GB）
                    </Label>
                    <Input
                      id="min-free-gb"
                      type="number"
                      min={0.5}
                      max={500}
                      step={0.5}
                      value={draft.min_free_gb}
                      onChange={e =>
                        setDraft({
                          ...draft,
                          min_free_gb: Number.parseFloat(e.target.value) || 2,
                        })
                      }
                    />
                    <p className="text-xs text-muted-foreground">
                      可用空间低于此数值时拒绝新录制，并自动安全停止写入中任务以防损坏文件。
                    </p>
                  </div>

                  <div className="space-y-2.5 border-t pt-3">
                    <Label className="text-xs text-muted-foreground">子文件夹归档规则</Label>
                    {(
                      [
                        ['folder_by_platform', '按平台建文件夹（例如 抖音直播/）'],
                        ['folder_by_author', '按主播名称建文件夹'],
                        ['folder_by_date', '按开播日期建文件夹（YYYY-MM-DD）'],
                        ['folder_by_title', '按直播标题建文件夹'],
                        ['filename_include_title', '文件名附带直播间标题'],
                      ] as const
                    ).map(([key, label]) => (
                      <div key={key} className="flex items-center justify-between py-1">
                        <span className="text-sm">{label}</span>
                        <Switch
                          checked={draft[key]}
                          onCheckedChange={checked => setDraft({ ...draft, [key]: checked })}
                        />
                      </div>
                    ))}
                  </div>
                </TabsContent>

                <TabsContent value="format" className="mt-0 space-y-4">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label className="text-xs">录制容器格式</Label>
                      <Select
                        value={draft.format}
                        onValueChange={value =>
                          setDraft({ ...draft, format: value as RecorderSettings['format'] })
                        }
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue>
                            {formatOptions.find(opt => opt.value === draft.format)?.label}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {formatOptions.map(opt => (
                            <SelectItem key={opt.value} value={opt.value}>
                              <div className="flex flex-col text-left">
                                <span>{opt.label}</span>
                                <span className="text-xs text-muted-foreground">
                                  {opt.description}
                                </span>
                              </div>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs">默认画质</Label>
                      <Select
                        value={draft.quality}
                        onValueChange={value => setDraft({ ...draft, quality: value })}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue>
                            {qualityOptions.find(opt => opt.value === draft.quality)?.label ??
                              draft.quality}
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
                    </div>
                  </div>

                  <div className="space-y-2.5 border-t pt-3">
                    <div className="flex items-center justify-between py-1">
                      <div>
                        <div className="text-sm">结束后自动无损转封装为 MP4</div>
                        <div className="text-xs text-muted-foreground">
                          先写入临时文件并校验通过后再替换，零重编码耗时
                        </div>
                      </div>
                      <Switch
                        checked={draft.auto_remux_mp4}
                        onCheckedChange={checked => setDraft({ ...draft, auto_remux_mp4: checked })}
                      />
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <div>
                        <div className="text-sm">生成 MP4 后删除原始 TS 文件</div>
                        <div className="text-xs text-muted-foreground">
                          仅在目标 MP4 经 FFprobe 校验发布后执行删除
                        </div>
                      </div>
                      <Switch
                        checked={draft.delete_raw_after_remux}
                        disabled={!draft.auto_remux_mp4}
                        onCheckedChange={checked =>
                          setDraft({ ...draft, delete_raw_after_remux: checked })
                        }
                      />
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <div>
                        <div className="text-sm">强制转码为 H.264 兼容性 MP4</div>
                        <div className="text-xs text-muted-foreground">
                          用于将 H.265 素材转为所有剪辑软件通用的编码（占用 CPU）
                        </div>
                      </div>
                      <Switch
                        checked={draft.remux_reencode_h264}
                        disabled={!draft.auto_remux_mp4}
                        onCheckedChange={checked =>
                          setDraft({ ...draft, remux_reencode_h264: checked })
                        }
                      />
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <div>
                        <div className="text-sm">自动分段录制</div>
                        <div className="text-xs text-muted-foreground">
                          按设定秒数自动切分大文件，方便素材库逐段管理
                        </div>
                      </div>
                      <Switch
                        checked={draft.split_enabled}
                        onCheckedChange={checked => setDraft({ ...draft, split_enabled: checked })}
                      />
                    </div>
                    {draft.split_enabled && (
                      <div className="space-y-1.5 pl-1">
                        <Label htmlFor="split-seconds-input" className="text-xs">
                          分段间隔（秒，至少 60 秒）
                        </Label>
                        <Input
                          id="split-seconds-input"
                          type="number"
                          min={60}
                          max={86400}
                          value={draft.split_seconds}
                          onChange={e =>
                            setDraft({
                              ...draft,
                              split_seconds: Math.max(
                                60,
                                Number.parseInt(e.target.value, 10) || 1800,
                              ),
                            })
                          }
                        />
                      </div>
                    )}
                    <div className="flex items-center justify-between py-1">
                      <div>
                        <div className="text-sm">同步生成北京时间轴标记（.srt）</div>
                        <div className="text-xs text-muted-foreground">
                          自动记录开播后的真实北京时间节点（非语音转文字），详情页可点击时间戳跳转回看
                        </div>
                      </div>
                      <Switch
                        checked={draft.generate_subtitles}
                        onCheckedChange={checked =>
                          setDraft({ ...draft, generate_subtitles: checked })
                        }
                      />
                    </div>
                  </div>
                </TabsContent>

                <TabsContent value="network" className="mt-0 space-y-4">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="poll-interval" className="text-xs">
                        开播巡检间隔（秒）
                      </Label>
                      <Input
                        id="poll-interval"
                        type="number"
                        min={5}
                        max={3600}
                        value={draft.poll_interval_sec}
                        onChange={e =>
                          setDraft({
                            ...draft,
                            poll_interval_sec: Math.max(
                              5,
                              Number.parseInt(e.target.value, 10) || 60,
                            ),
                          })
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="max-concurrent" className="text-xs">
                        最大同时录制数（1 至 64）
                      </Label>
                      <Input
                        id="max-concurrent"
                        type="number"
                        min={1}
                        max={64}
                        value={draft.max_concurrent_tasks}
                        onChange={e =>
                          setDraft({
                            ...draft,
                            max_concurrent_tasks: Math.max(
                              1,
                              Math.min(64, Number.parseInt(e.target.value, 10) || 3),
                            ),
                          })
                        }
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between border-t pt-3">
                    <div>
                      <div className="text-sm">使用 HTTPS 协议拉流</div>
                      <div className="text-xs text-muted-foreground">
                        提升部分平台稳定性，Shopee/咪咕仍自动按 HTTP 处理
                      </div>
                    </div>
                    <Switch
                      checked={draft.enable_https_recording}
                      onCheckedChange={checked =>
                        setDraft({ ...draft, enable_https_recording: checked })
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-sm">系统桌面开播与完成通知</div>
                      <div className="text-xs text-muted-foreground">
                        开播录制、完成导出及磁盘低空间时弹出桌面提示
                      </div>
                    </div>
                    <Switch
                      checked={draft.desktop_notifications}
                      onCheckedChange={checked =>
                        setDraft({ ...draft, desktop_notifications: checked })
                      }
                    />
                  </div>

                  <div className="space-y-3 border-t pt-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-sm">启用 HTTP 代理访问海外平台</div>
                        <div className="text-xs text-muted-foreground">仅对下方勾选的平台生效</div>
                      </div>
                      <Switch
                        checked={draft.proxy_enabled}
                        onCheckedChange={checked => setDraft({ ...draft, proxy_enabled: checked })}
                      />
                    </div>
                    <Input
                      value={draft.proxy_address}
                      onChange={e => setDraft({ ...draft, proxy_address: e.target.value })}
                      placeholder="127.0.0.1:7890"
                      disabled={!draft.proxy_enabled}
                    />
                    <div className="grid grid-cols-2 gap-2 rounded-md border p-3 sm:grid-cols-3">
                      {overseasPlatforms.map(name => {
                        const checkboxId = `proxy-platform-${name}`
                        return (
                          <div key={name} className="flex items-center gap-2 text-xs">
                            <Checkbox
                              id={checkboxId}
                              checked={draft.proxy_platforms.includes(name)}
                              disabled={!draft.proxy_enabled}
                              onCheckedChange={checked =>
                                toggleProxyPlatform(name, Boolean(checked))
                              }
                            />
                            <Label
                              htmlFor={checkboxId}
                              className="cursor-pointer truncate text-xs font-normal"
                            >
                              {name}
                            </Label>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </TabsContent>

                <TabsContent value="cookies" className="mt-0 space-y-4">
                  <div className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    此处保存的 Cookie 为「录制」与「转播」共同使用。单房间设置独立 Cookie
                    时优先使用独立值。
                  </div>

                  <div className="space-y-2">
                    <Label className="text-xs">选择平台</Label>
                    <div className="flex items-center gap-2">
                      <Select
                        value={selectedCookiePlatform}
                        onValueChange={val => {
                          setSelectedCookiePlatform(val)
                          setCookieInput('')
                        }}
                      >
                        <SelectTrigger className="flex-1">
                          <SelectValue>{selectedCookiePlatform}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {allCookiePlatforms.map(name => (
                            <SelectItem key={name} value={name}>
                              {name}
                              {sharedCookies[name] ? '（已配置）' : ''}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Badge
                        variant={sharedCookies[selectedCookiePlatform] ? 'default' : 'secondary'}
                      >
                        {sharedCookies[selectedCookiePlatform] ? '已配置' : '未配置'}
                      </Badge>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="shared-cookie-input" className="text-xs">
                      更新 {selectedCookiePlatform} Cookie
                    </Label>
                    <Textarea
                      id="shared-cookie-input"
                      rows={4}
                      value={cookieInput}
                      onChange={e => setCookieInput(e.target.value)}
                      placeholder={
                        sharedCookies[selectedCookiePlatform]
                          ? '已保存共享 Cookie；输入新内容点击保存可覆盖更新'
                          : '从浏览器复制对应平台请求头 Cookie 粘贴到此处'
                      }
                    />
                  </div>

                  {sharedCookies[selectedCookiePlatform] && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-destructive"
                        disabled={savingCookie}
                        onClick={() => void handleClearPlatformCookie()}
                      >
                        <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                        清除该平台 Cookie
                      </Button>
                    </div>
                  )}

                  <div className="space-y-1.5 border-t pt-3">
                    <div className="text-xs text-muted-foreground">
                      当前已配置共享 Cookie 的平台
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {Object.keys(sharedCookies).length === 0 ? (
                        <span className="text-xs text-muted-foreground">
                          暂无已配置的平台 Cookie
                        </span>
                      ) : (
                        Object.keys(sharedCookies).map(platform => (
                          <Badge
                            key={platform}
                            variant="outline"
                            className="cursor-pointer"
                            onClick={() => setSelectedCookiePlatform(platform)}
                          >
                            {platform}
                          </Badge>
                        ))
                      )}
                    </div>
                  </div>
                </TabsContent>
              </ScrollArea>

              <TabsContent
                value="notify"
                className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
              >
                <NotifySettingsTab active={open && settingsTab === 'notify'} onSaved={onSaved} />
              </TabsContent>
            </Tabs>

            {settingsTab !== 'notify' && (
              <SheetFooter className="border-t bg-background px-5 py-3 sm:flex-row sm:justify-end">
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  {settingsTab === 'cookies' ? '关闭' : '取消'}
                </Button>
                {settingsTab === 'cookies' ? (
                  <Button
                    disabled={savingCookie || !cookieInput.trim()}
                    onClick={() => void handleSavePlatformCookie()}
                  >
                    {savingCookie ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <Save className="mr-1.5 h-4 w-4" />
                    )}
                    保存共享 Cookie
                  </Button>
                ) : (
                  <Button disabled={saving} onClick={() => void handleSaveSettings()}>
                    {saving ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <Save className="mr-1.5 h-4 w-4" />
                    )}
                    保存录制设置
                  </Button>
                )}
              </SheetFooter>
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
