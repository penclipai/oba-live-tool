import { FolderOpen, HardDrive, Loader2, Plus, Save, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AssetDirectoryInfo, RecorderSettings } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { type RecorderSettingsTab, useRecorderStore } from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { RELAY_PLATFORMS } from '../Relay/platformMatcher'
import { LanSharingSettings } from './LanSharingSettings'
import { NotifySettingsTab } from './NotifySettingsTab'
import {
  directoryDiskTone,
  formatBytes,
  formatDirectoryFreeSpace,
  formatRecordingDirectorySwitchToast,
} from './recorderModel'
import {
  fieldHintClass,
  fieldLabelClass,
  SettingRow,
  SheetSection,
  StatusDot,
  sheetBodyClass,
  sheetContentClass,
  sheetFooterClass,
  sheetHeaderClass,
} from './recorderUi'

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

// The shared TabsTrigger is a filled pill; these overrides turn it into an underline tab so five
// labels fit the 576px sheet at their natural width.
const tabTriggerClass =
  'h-full flex-none rounded-none border-0 border-b-2 border-transparent bg-transparent px-1 text-sm font-medium text-muted-foreground shadow-none transition-colors hover:text-foreground data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none dark:hover:text-foreground dark:data-[state=active]:border-primary dark:data-[state=active]:bg-transparent'

// `md:text-xs` is required because the shared Input sets `md:text-sm`, which a bare `text-xs` cannot override.
const monoInputClass = 'font-mono text-xs tabular-nums md:text-xs'
const compactNumberClass = `h-8 w-24 ${monoInputClass}`

const quietDestructiveClass =
  'text-red-600 hover:bg-red-500/10 hover:text-red-600 dark:text-red-400 dark:hover:text-red-400'

const archiveRules = [
  ['folder_by_platform', '按平台建文件夹（例如 抖音直播/）'],
  ['folder_by_author', '按主播名称建文件夹'],
  ['folder_by_date', '按开播日期建文件夹（YYYY-MM-DD）'],
  ['folder_by_title', '按直播标题建文件夹'],
  ['filename_include_title', '文件名附带直播间标题'],
] as const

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
  const directories = useRecorderStore(state => state.directories)
  const refreshDirectories = useRecorderStore(state => state.refreshDirectories)
  const [draft, setDraft] = useState<RecorderSettings | null>(null)
  const [cookieInput, setCookieInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [savingCookie, setSavingCookie] = useState(false)
  const [pendingLibraryPath, setPendingLibraryPath] = useState<string | null>(null)
  const [libraryBusy, setLibraryBusy] = useState(false)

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
    setPendingLibraryPath(null)
    void refreshDirectories()
  }, [open, settings, onEnsureReady, refreshDirectories])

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
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.selectDirectory)
    const chosenPath = res.path
    if (res.ok && !res.canceled && chosenPath) {
      setPendingLibraryPath(chosenPath)
    } else if (!res.ok && res.error) {
      toast.error(res.error)
    }
  }

  const handleOpenDir = async (dirPath?: string) => {
    if (dirPath) {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.openDirectory,
        dirPath,
      )
      if (!res.ok && res.error) toast.error(res.error)
      return
    }
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.openSaveDir)
    if (!res.ok && res.error) toast.error(res.error)
  }

  const applyRecordingSwitch = async (directoryId: string, fallbackPath: string) => {
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.setRecordingDirectory,
      directoryId,
    )
    if (!res.ok) {
      toast.error(res.error || '切换录制目录失败')
      return false
    }
    const nextPath = res.snapshot?.settings.save_dir || fallbackPath
    setDraft(prev => (prev ? { ...prev, save_dir: nextPath } : prev))
    await refreshDirectories()
    toast.success(formatRecordingDirectorySwitchToast(nextPath, res.preserved_directory))
    await onSaved()
    return true
  }

  const applyRecordingSwitchByPath = async (saveDir: string) => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateSettings, {
      save_dir: saveDir,
    })
    if (!res || res.ok === false || !res.serviceRunning || res.error) {
      toast.error(res?.error || '切换录制目录失败')
      return false
    }
    const nextPath = res.data?.settings.save_dir || saveDir
    setDraft(prev => (prev ? { ...prev, save_dir: nextPath } : prev))
    await refreshDirectories()
    toast.success(formatRecordingDirectorySwitchToast(nextPath, res.data?.preserved_directory))
    await onSaved()
    return true
  }

  const handleSetRecordingDirectory = async (dir: AssetDirectoryInfo) => {
    if (dir.is_default || libraryBusy) return
    setLibraryBusy(true)
    try {
      await applyRecordingSwitch(dir.id, dir.path)
    } finally {
      setLibraryBusy(false)
    }
  }

  const handleRemoveLibraryDirectory = async (dir: AssetDirectoryInfo) => {
    if (dir.is_default || libraryBusy) return
    setLibraryBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.removeDirectory,
        dir.id,
      )
      if (!res.ok) {
        toast.error(res.error || '移出素材库失败')
        return
      }
      toast.success(`已将「${dir.name}」移出素材库，磁盘文件已保留`)
      await refreshDirectories()
      await onSaved()
    } finally {
      setLibraryBusy(false)
    }
  }

  const handleAddLibraryPath = async (asRecording: boolean) => {
    if (!pendingLibraryPath || libraryBusy) return
    setLibraryBusy(true)
    try {
      const existing = directories.find(dir => dir.path === pendingLibraryPath)
      if (existing) {
        if (asRecording) {
          await applyRecordingSwitch(existing.id, existing.path)
        } else {
          toast.success(`「${existing.name}」已在素材库中`)
        }
        setPendingLibraryPath(null)
        return
      }
      if (asRecording) {
        // Nested child/parent paths are valid recording targets even though
        // addDirectory rejects overlapping library roots.
        const switched = await applyRecordingSwitchByPath(pendingLibraryPath)
        if (switched) setPendingLibraryPath(null)
        return
      }
      const added = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.addDirectory, {
        path: pendingLibraryPath,
        auto_scan: true,
      })
      if (!added.ok || !added.directory) {
        toast.error(added.error || '添加素材库路径失败')
        return
      }
      toast.success(`已添加素材库路径「${added.directory.name}」`)
      await refreshDirectories()
      await onSaved()
      setPendingLibraryPath(null)
    } finally {
      setLibraryBusy(false)
    }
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
      const preserved = res.data?.preserved_directory
      if (preserved?.path) {
        toast.success(
          formatRecordingDirectorySwitchToast(
            res.data?.settings.save_dir || draft.save_dir,
            preserved,
          ),
        )
      } else {
        toast.success('录制设置已保存')
      }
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

  const cookieConfigured = Boolean(sharedCookies[selectedCookiePlatform])
  const configuredCookiePlatforms = Object.keys(sharedCookies)

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className={cn(sheetContentClass, 'sm:max-w-xl')}>
        <SheetHeader className={sheetHeaderClass}>
          <SheetTitle className="text-base">录制设置</SheetTitle>
          <SheetDescription className="text-xs">
            配置存储归档、封装格式、网络巡检、共享 Cookie 与开播推送。
          </SheetDescription>
        </SheetHeader>

        {!draft ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-muted-foreground">
            {serviceError ? (
              <>
                <p className="text-red-600 dark:text-red-400">{serviceError}</p>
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
              className="flex min-h-0 flex-1 flex-col gap-0"
            >
              <div className="shrink-0 border-b px-5">
                <TabsList className="-mb-px flex h-10 w-full items-stretch justify-start gap-4 rounded-none bg-transparent p-0">
                  <TabsTrigger value="storage" className={tabTriggerClass}>
                    存储归档
                  </TabsTrigger>
                  <TabsTrigger value="format" className={tabTriggerClass}>
                    录制与封装
                  </TabsTrigger>
                  <TabsTrigger value="network" className={tabTriggerClass}>
                    网络与监控
                  </TabsTrigger>
                  <TabsTrigger
                    value="lan"
                    className={tabTriggerClass}
                    data-testid="recorder-settings-tab-lan"
                  >
                    局域网
                  </TabsTrigger>
                  <TabsTrigger value="cookies" className={tabTriggerClass}>
                    平台 Cookie
                  </TabsTrigger>
                  <TabsTrigger
                    value="notify"
                    className={tabTriggerClass}
                    data-testid="recorder-settings-tab-notify"
                  >
                    开播推送
                  </TabsTrigger>
                </TabsList>
              </div>

              <div
                className={cn(
                  sheetBodyClass,
                  (settingsTab === 'notify' || settingsTab === 'lan') && 'hidden',
                )}
              >
                <TabsContent value="storage" className="mt-0">
                  <SheetSection
                    title="素材库路径与录制目录"
                    description="所有已添加路径都会统一浏览、搜索和管理。带「录制目录」标记的路径用于写入新录像。"
                  >
                    <div className="space-y-2" data-testid="library-path-manager">
                      {directories.map(dir => {
                        const diskTone = directoryDiskTone(
                          dir.accessible ? dir.disk_state : 'unavailable',
                        )
                        return (
                          <div
                            key={dir.id}
                            className="rounded-lg border px-3 py-2"
                            data-testid={`settings-library-path-${dir.id}`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 space-y-1">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <HardDrive className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                  <span className="truncate text-sm font-medium">{dir.name}</span>
                                  {dir.is_default && (
                                    <Badge
                                      variant="outline"
                                      className="h-5 shrink-0 px-1.5 text-xs font-normal"
                                    >
                                      录制目录
                                    </Badge>
                                  )}
                                  {!dir.accessible && (
                                    <Badge
                                      variant="outline"
                                      className="h-5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground"
                                    >
                                      离线
                                    </Badge>
                                  )}
                                </div>
                                <div className={cn('truncate', monoInputClass)}>{dir.path}</div>
                                <div
                                  className={cn(
                                    'text-xs',
                                    diskTone === 'critical'
                                      ? 'text-red-600 dark:text-red-400'
                                      : diskTone === 'low'
                                        ? 'text-amber-700 dark:text-amber-300'
                                        : 'text-muted-foreground',
                                  )}
                                >
                                  {formatDirectoryFreeSpace(dir)}
                                  {typeof dir.disk_total_bytes === 'number'
                                    ? ` / ${formatBytes(dir.disk_total_bytes)}`
                                    : ''}
                                </div>
                              </div>
                              <div className="flex shrink-0 flex-col items-end gap-1">
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7"
                                  aria-label={`打开 ${dir.name}`}
                                  onClick={() => void handleOpenDir(dir.path)}
                                >
                                  <FolderOpen className="h-3.5 w-3.5" />
                                </Button>
                                {!dir.is_default && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7 px-2 text-xs"
                                    disabled={libraryBusy}
                                    onClick={() => void handleSetRecordingDirectory(dir)}
                                  >
                                    设为录制目录
                                  </Button>
                                )}
                                {!dir.is_default && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 px-2 text-xs text-muted-foreground"
                                    disabled={libraryBusy}
                                    onClick={() => void handleRemoveLibraryDirectory(dir)}
                                  >
                                    移除（不删文件）
                                  </Button>
                                )}
                              </div>
                            </div>
                          </div>
                        )
                      })}

                      {pendingLibraryPath && (
                        <div className="space-y-2 rounded-lg border border-dashed px-3 py-2">
                          <div className="text-xs text-muted-foreground">已选择新路径</div>
                          <div className={cn('truncate', monoInputClass)}>{pendingLibraryPath}</div>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              className="h-7 px-2 text-xs"
                              disabled={libraryBusy}
                              onClick={() => void handleAddLibraryPath(true)}
                            >
                              添加并设为录制目录
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              disabled={libraryBusy}
                              onClick={() => void handleAddLibraryPath(false)}
                            >
                              仅添加到素材库
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => setPendingLibraryPath(null)}
                            >
                              取消
                            </Button>
                          </div>
                        </div>
                      )}

                      <Button
                        variant="outline"
                        className="w-full"
                        disabled={libraryBusy}
                        onClick={() => void handleBrowseDir()}
                        data-testid="settings-add-library-path"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        添加新路径…
                      </Button>
                      <p className="text-xs leading-5 text-muted-foreground">
                        切换录制目录后，原路径会自动保留在素材库中，旧素材仍可统一管理；正在录制的任务将继续写入原路径。
                      </p>
                    </div>
                  </SheetSection>

                  <SheetSection title="磁盘保护">
                    <SettingRow
                      htmlFor="min-free-gb"
                      label="磁盘空间保护阈值（GB）"
                      hint="可用空间低于此数值时拒绝新录制，并自动安全停止写入中任务以防损坏文件。"
                    >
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
                        className={compactNumberClass}
                      />
                    </SettingRow>
                  </SheetSection>

                  <SheetSection title="子文件夹归档规则">
                    <div>
                      {archiveRules.map(([key, label]) => (
                        <SettingRow key={key} htmlFor={`archive-rule-${key}`} label={label}>
                          <Switch
                            id={`archive-rule-${key}`}
                            checked={draft[key]}
                            onCheckedChange={checked => setDraft({ ...draft, [key]: checked })}
                          />
                        </SettingRow>
                      ))}
                    </div>
                  </SheetSection>
                </TabsContent>

                <TabsContent value="format" className="mt-0">
                  <SheetSection title="格式与画质">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="recorder-format-select" className={fieldLabelClass}>
                          录制容器格式
                        </Label>
                        <Select
                          value={draft.format}
                          onValueChange={value =>
                            setDraft({ ...draft, format: value as RecorderSettings['format'] })
                          }
                        >
                          <SelectTrigger id="recorder-format-select" className="w-full">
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
                        <Label htmlFor="recorder-quality-select" className={fieldLabelClass}>
                          默认画质
                        </Label>
                        <Select
                          value={draft.quality}
                          onValueChange={value => setDraft({ ...draft, quality: value })}
                        >
                          <SelectTrigger id="recorder-quality-select" className="w-full">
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
                  </SheetSection>

                  <SheetSection title="MP4 转封装">
                    <div>
                      <SettingRow
                        htmlFor="setting-auto-remux-mp4"
                        label="结束后自动无损转封装为 MP4"
                        hint="先写入临时文件并校验通过后再替换，零重编码耗时"
                      >
                        <Switch
                          id="setting-auto-remux-mp4"
                          checked={draft.auto_remux_mp4}
                          onCheckedChange={checked =>
                            setDraft({ ...draft, auto_remux_mp4: checked })
                          }
                        />
                      </SettingRow>
                      <SettingRow
                        htmlFor="setting-delete-raw-after-remux"
                        label="生成 MP4 后删除原始 TS 文件"
                        hint="仅在目标 MP4 经 FFprobe 校验发布后执行删除"
                      >
                        <Switch
                          id="setting-delete-raw-after-remux"
                          checked={draft.delete_raw_after_remux}
                          disabled={!draft.auto_remux_mp4}
                          onCheckedChange={checked =>
                            setDraft({ ...draft, delete_raw_after_remux: checked })
                          }
                        />
                      </SettingRow>
                      <SettingRow
                        htmlFor="setting-remux-reencode-h264"
                        label="强制转码为 H.264 兼容性 MP4"
                        hint="用于将 H.265 素材转为所有剪辑软件通用的编码（占用 CPU）"
                      >
                        <Switch
                          id="setting-remux-reencode-h264"
                          checked={draft.remux_reencode_h264}
                          disabled={!draft.auto_remux_mp4}
                          onCheckedChange={checked =>
                            setDraft({ ...draft, remux_reencode_h264: checked })
                          }
                        />
                      </SettingRow>
                    </div>
                  </SheetSection>

                  <SheetSection title="分段与时间轴">
                    <div>
                      <SettingRow
                        htmlFor="setting-split-enabled"
                        label="自动分段录制"
                        hint="按设定秒数自动切分大文件，方便素材库逐段管理"
                      >
                        <Switch
                          id="setting-split-enabled"
                          checked={draft.split_enabled}
                          onCheckedChange={checked =>
                            setDraft({ ...draft, split_enabled: checked })
                          }
                        />
                      </SettingRow>
                      {draft.split_enabled && (
                        <SettingRow
                          htmlFor="split-seconds-input"
                          label="分段间隔（秒，至少 60 秒）"
                          className="pl-4"
                        >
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
                            className={compactNumberClass}
                          />
                        </SettingRow>
                      )}
                      <SettingRow
                        htmlFor="setting-generate-subtitles"
                        label="同步生成北京时间轴标记（.srt）"
                        hint="自动记录开播后的真实北京时间节点（非语音转文字），详情页可点击时间戳跳转回看"
                      >
                        <Switch
                          id="setting-generate-subtitles"
                          checked={draft.generate_subtitles}
                          onCheckedChange={checked =>
                            setDraft({ ...draft, generate_subtitles: checked })
                          }
                        />
                      </SettingRow>
                    </div>
                  </SheetSection>
                </TabsContent>

                <TabsContent value="network" className="mt-0">
                  <SheetSection title="巡检与并发">
                    <div>
                      <SettingRow htmlFor="poll-interval" label="开播巡检间隔（秒）">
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
                          className={compactNumberClass}
                        />
                      </SettingRow>
                      <SettingRow htmlFor="max-concurrent" label="最大同时录制数（1 至 64）">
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
                          className={compactNumberClass}
                        />
                      </SettingRow>
                    </div>
                  </SheetSection>

                  <SheetSection title="拉流与通知">
                    <div>
                      <SettingRow
                        htmlFor="setting-https-recording"
                        label="使用 HTTPS 协议拉流"
                        hint="提升部分平台稳定性，Shopee/咪咕仍自动按 HTTP 处理"
                      >
                        <Switch
                          id="setting-https-recording"
                          checked={draft.enable_https_recording}
                          onCheckedChange={checked =>
                            setDraft({ ...draft, enable_https_recording: checked })
                          }
                        />
                      </SettingRow>
                      <SettingRow
                        htmlFor="setting-desktop-notifications"
                        label="系统桌面开播与完成通知"
                        hint="开播录制、完成导出及磁盘低空间时弹出桌面提示"
                      >
                        <Switch
                          id="setting-desktop-notifications"
                          checked={draft.desktop_notifications}
                          onCheckedChange={checked =>
                            setDraft({ ...draft, desktop_notifications: checked })
                          }
                        />
                      </SettingRow>
                    </div>
                  </SheetSection>

                  <SheetSection title="海外平台代理">
                    <SettingRow
                      htmlFor="setting-proxy-enabled"
                      label="启用 HTTP 代理访问海外平台"
                      hint="仅对下方勾选的平台生效"
                    >
                      <Switch
                        id="setting-proxy-enabled"
                        checked={draft.proxy_enabled}
                        onCheckedChange={checked => setDraft({ ...draft, proxy_enabled: checked })}
                      />
                    </SettingRow>
                    <div className="space-y-1.5">
                      <Label htmlFor="proxy-address-input" className={fieldLabelClass}>
                        代理地址
                      </Label>
                      <Input
                        id="proxy-address-input"
                        value={draft.proxy_address}
                        onChange={e => setDraft({ ...draft, proxy_address: e.target.value })}
                        placeholder="127.0.0.1:7890"
                        disabled={!draft.proxy_enabled}
                        className={monoInputClass}
                      />
                    </div>
                    <div className="space-y-2">
                      <div className={fieldLabelClass}>生效平台</div>
                      <div className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3">
                        {overseasPlatforms.map(name => {
                          const checkboxId = `proxy-platform-${name}`
                          return (
                            <div key={name} className="flex min-w-0 items-center gap-2">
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
                                className="cursor-pointer truncate text-xs leading-5 font-normal"
                              >
                                {name}
                              </Label>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </SheetSection>
                </TabsContent>

                <TabsContent value="cookies" className="mt-0">
                  <SheetSection
                    title="共享 Cookie"
                    description={
                      <>
                        此处保存的 Cookie 为「录制」与「转播」共同使用。单房间设置独立 Cookie
                        时优先使用独立值。
                      </>
                    }
                  >
                    <div className="space-y-1.5">
                      <Label htmlFor="shared-cookie-platform" className={fieldLabelClass}>
                        选择平台
                      </Label>
                      <div className="flex items-center gap-3">
                        <Select
                          value={selectedCookiePlatform}
                          onValueChange={val => {
                            setSelectedCookiePlatform(val)
                            setCookieInput('')
                          }}
                        >
                          <SelectTrigger id="shared-cookie-platform" className="min-w-0 flex-1">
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
                        <span
                          className={cn(
                            'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium',
                            cookieConfigured
                              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                              : 'bg-muted text-muted-foreground',
                          )}
                        >
                          <StatusDot tone={cookieConfigured ? 'recording' : 'off'} />
                          {cookieConfigured ? '已配置' : '未配置'}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex min-h-7 items-center justify-between gap-2">
                        <Label htmlFor="shared-cookie-input" className={fieldLabelClass}>
                          更新 {selectedCookiePlatform} Cookie
                        </Label>
                        {cookieConfigured && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className={cn(
                              'h-7 gap-1.5 px-2 [&_svg]:size-3.5',
                              quietDestructiveClass,
                            )}
                            disabled={savingCookie}
                            onClick={() => void handleClearPlatformCookie()}
                          >
                            <Trash2 />
                            清除该平台 Cookie
                          </Button>
                        )}
                      </div>
                      <Textarea
                        id="shared-cookie-input"
                        rows={4}
                        value={cookieInput}
                        onChange={e => setCookieInput(e.target.value)}
                        placeholder={
                          cookieConfigured
                            ? '已保存共享 Cookie；输入新内容点击保存可覆盖更新'
                            : '从浏览器复制对应平台请求头 Cookie 粘贴到此处'
                        }
                        className="font-mono text-xs leading-5 md:text-xs"
                      />
                    </div>
                  </SheetSection>

                  <SheetSection title="当前已配置共享 Cookie 的平台">
                    {configuredCookiePlatforms.length === 0 ? (
                      <p className={fieldHintClass}>暂无已配置的平台 Cookie</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {configuredCookiePlatforms.map(platform => (
                          <button
                            key={platform}
                            type="button"
                            className={cn(
                              'inline-flex h-7 items-center rounded-full border px-2.5 text-xs transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                              platform === selectedCookiePlatform
                                ? 'border-foreground/25 bg-accent text-foreground'
                                : 'text-muted-foreground',
                            )}
                            onClick={() => setSelectedCookiePlatform(platform)}
                          >
                            {platform}
                          </button>
                        ))}
                      </div>
                    )}
                  </SheetSection>
                </TabsContent>
              </div>

              <TabsContent
                value="lan"
                className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
              >
                <div className={sheetBodyClass}>
                  <LanSharingSettings active={open && settingsTab === 'lan'} />
                </div>
              </TabsContent>

              <TabsContent
                value="notify"
                className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
              >
                <NotifySettingsTab active={open && settingsTab === 'notify'} onSaved={onSaved} />
              </TabsContent>
            </Tabs>

            {settingsTab !== 'notify' && settingsTab !== 'lan' && (
              <div className={sheetFooterClass}>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  {settingsTab === 'cookies' ? '关闭' : '取消'}
                </Button>
                {settingsTab === 'cookies' ? (
                  <Button
                    disabled={savingCookie || !cookieInput.trim()}
                    onClick={() => void handleSavePlatformCookie()}
                  >
                    {savingCookie ? <Loader2 className="animate-spin" /> : <Save />}
                    保存共享 Cookie
                  </Button>
                ) : (
                  <Button disabled={saving} onClick={() => void handleSaveSettings()}>
                    {saving ? <Loader2 className="animate-spin" /> : <Save />}
                    保存录制设置
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
