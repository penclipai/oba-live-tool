import { ChevronDown, HardDrive, MonitorX, Settings, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  LanPeerPublic,
  LanRemoteAsset,
  RecorderAddTaskInput,
  RecorderLogEntry,
  RecorderRoomTask,
  RecorderServiceStatus,
  RecorderUpdateTaskInput,
} from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useLanLibrary } from '@/hooks/useLanLibrary'
import {
  type RecorderLogCategoryFilter,
  type RecorderMainTab,
  useRecorderStore,
} from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { AssetInspectorSheet } from './AssetInspectorSheet'
import { AssetLibrary } from './AssetLibrary'
import { LanPushDialog } from './LanPushDialog'
import { LanTransferQueue } from './LanTransferQueue'
import { MonitorPanel } from './MonitorPanel'
import { RoomInspectorSheet } from './RoomInspectorSheet'
import {
  deriveMonitorHealth,
  deriveRecorderSummary,
  type RoomMode,
  roomModeToFlags,
} from './recorderModel'
import { EmptyState, StatusDot } from './recorderUi'
import { SettingsSheet } from './SettingsSheet'

const headerStatusClass =
  'inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs whitespace-nowrap'

function RecorderLogPanel({ logs }: { logs: RecorderLogEntry[] }) {
  const expanded = useRecorderStore(state => state.logExpanded)
  const setExpanded = useRecorderStore(state => state.setLogExpanded)
  const onlyErrors = useRecorderStore(state => state.logOnlyErrors)
  const setOnlyErrors = useRecorderStore(state => state.setLogOnlyErrors)
  const categoryFilter = useRecorderStore(state => state.logCategoryFilter)
  const setCategoryFilter = useRecorderStore(state => state.setLogCategoryFilter)
  const clearedSeq = useRecorderStore(state => state.logClearedSeq)
  const setClearedSeq = useRecorderStore(state => state.setLogClearedSeq)
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const onlyErrorsId = useId()

  const activeLogs = useMemo(() => logs.filter(entry => entry.seq > clearedSeq), [logs, clearedSeq])
  const notifyCount = useMemo(
    () => activeLogs.filter(entry => entry.category === 'notify').length,
    [activeLogs],
  )
  const visibleLogs = useMemo(() => {
    let list = activeLogs
    if (categoryFilter === 'notify') {
      list = list.filter(entry => entry.category === 'notify')
    } else if (categoryFilter === 'recorder') {
      list = list.filter(entry => entry.category !== 'notify')
    }
    if (onlyErrors) {
      list = list.filter(entry => ['error', 'fatal', 'warn'].includes(entry.level))
    }
    return list
  }, [activeLogs, categoryFilter, onlyErrors])
  const errorCount = activeLogs.filter(entry => ['error', 'fatal'].includes(entry.level)).length
  const latest = activeLogs.at(-1)

  useEffect(() => {
    if (!expanded || visibleLogs.length === 0) return
    const viewport = scrollAreaRef.current?.querySelector<HTMLDivElement>(
      '[data-radix-scroll-area-viewport]',
    )
    if (viewport) viewport.scrollTop = viewport.scrollHeight
  }, [expanded, visibleLogs])

  const categoryButtons: Array<{ key: RecorderLogCategoryFilter; label: string }> = [
    { key: 'all', label: '全部' },
    { key: 'recorder', label: '录制' },
    { key: 'notify', label: notifyCount > 0 ? `推送 ${notifyCount}` : '推送' },
  ]

  return (
    <Collapsible open={expanded} onOpenChange={setExpanded}>
      <Card data-testid="recorder-logs" className="shrink-0 overflow-hidden rounded-xl shadow-none">
        <div className="flex h-10 min-w-0 items-center gap-2 px-3">
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="group shrink-0 gap-2 px-1.5 hover:bg-transparent"
              data-testid="recorder-log-toggle"
            >
              <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
              录制日志
              <span className="text-xs font-normal text-muted-foreground">
                {activeLogs.length} 条记录
              </span>
            </Button>
          </CollapsibleTrigger>
          {errorCount > 0 && (
            <span className="shrink-0 rounded-md bg-red-500/10 px-1.5 py-0.5 text-xs font-medium text-red-700 dark:text-red-300">
              {errorCount} 条异常
            </span>
          )}
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-xs text-muted-foreground',
              latest &&
                ['error', 'fatal'].includes(latest.level) &&
                'text-red-600 dark:text-red-400',
            )}
          >
            {latest ? (
              <>
                {latest.category === 'notify' && (
                  <span className="mr-1.5 rounded bg-sky-500/15 px-1.5 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300">
                    推送
                  </span>
                )}
                {latest.message}
              </>
            ) : (
              '等待添加房间或开始监控'
            )}
          </span>
        </div>

        <CollapsibleContent className="border-t">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5">
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex items-center rounded-lg bg-muted p-0.5">
                {categoryButtons.map(btn => (
                  <button
                    key={btn.key}
                    type="button"
                    className={cn(
                      'h-6 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      categoryFilter === btn.key
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                    aria-pressed={categoryFilter === btn.key}
                    data-testid={`recorder-log-filter-${btn.key}`}
                    onClick={() => setCategoryFilter(btn.key)}
                  >
                    {btn.label}
                  </button>
                ))}
              </div>
              <label
                htmlFor={onlyErrorsId}
                className="flex items-center gap-2 text-xs text-muted-foreground"
              >
                <Switch id={onlyErrorsId} checked={onlyErrors} onCheckedChange={setOnlyErrors} />
                只看错误
              </label>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground"
              disabled={activeLogs.length === 0}
              onClick={() => setClearedSeq(logs.at(-1)?.seq ?? 0)}
            >
              <Trash2 className="mr-1 h-3.5 w-3.5" />
              清空
            </Button>
          </div>
          <ScrollArea ref={scrollAreaRef} className="h-40 px-3 py-2">
            {visibleLogs.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">暂无匹配日志</div>
            ) : (
              <div className="space-y-0.5 font-mono text-xs leading-5">
                {visibleLogs.map(entry => (
                  <div
                    key={entry.seq}
                    className={cn(
                      'flex gap-2.5',
                      entry.level === 'error' || entry.level === 'fatal'
                        ? 'text-red-600 dark:text-red-400'
                        : entry.level === 'warn'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-foreground/80',
                    )}
                  >
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {new Date(entry.time * 1000).toLocaleTimeString()}
                    </span>
                    <span className="min-w-0 break-words">
                      {entry.category === 'notify' && (
                        <span className="mr-1.5 rounded bg-sky-500/15 px-1.5 py-0.5 font-sans text-xs font-medium text-sky-700 dark:text-sky-300">
                          推送
                        </span>
                      )}
                      {entry.message}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </ScrollArea>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  )
}

export default function Recorder() {
  const { toast } = useToast()
  const status = useRecorderStore(state => state.status)
  const assets = useRecorderStore(state => state.assets)
  const directories = useRecorderStore(state => state.directories)
  const assetFacets = useRecorderStore(state => state.assetFacets)
  const scanning = useRecorderStore(state => state.scanning)
  const mediaBaseUrl = useRecorderStore(state => state.mediaBaseUrl)
  const assetFilter = useRecorderStore(state => state.assetFilter)
  const setAssetFilter = useRecorderStore(state => state.setAssetFilter)
  const beginMutation = useRecorderStore(state => state.beginMutation)
  const commitMutation = useRecorderStore(state => state.commitMutation)
  const endMutation = useRecorderStore(state => state.endMutation)
  const ensureReady = useRecorderStore(state => state.ensureReady)
  const pollOnce = useRecorderStore(state => state.pollOnce)
  const refreshAssets = useRecorderStore(state => state.refreshAssets)
  const refreshDirectories = useRecorderStore(state => state.refreshDirectories)
  const scanDirectories = useRecorderStore(state => state.scanDirectories)
  const acquirePolling = useRecorderStore(state => state.acquirePolling)
  const releasePolling = useRecorderStore(state => state.releasePolling)

  const activeTab = useRecorderStore(state => state.activeTab)
  const setActiveTab = useRecorderStore(state => state.setActiveTab)
  const setSettingsTab = useRecorderStore(state => state.setSettingsTab)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [busyRoomIds, setBusyRoomIds] = useState<Record<string, boolean>>({})
  const busyRoomIdsRef = useRef<Record<string, boolean>>({})
  const [inspectedRoomId, setInspectedRoomId] = useState<string | null>(null)
  const [inspectedAssetId, setInspectedAssetId] = useState<string | null>(null)
  const lan = useLanLibrary(true)
  const [selectedLanPeerId, setSelectedLanPeerId] = useState<string | null>(null)
  const [remoteAssets, setRemoteAssets] = useState<LanRemoteAsset[]>([])
  const [remoteCanManage, setRemoteCanManage] = useState(false)
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [remoteError, setRemoteError] = useState('')
  const [inspectorPushAssetId, setInspectorPushAssetId] = useState<string | null>(null)
  const [pairPeerTarget, setPairPeerTarget] = useState<LanPeerPublic | null>(null)
  const [pairingCodeInput, setPairingCodeInput] = useState('')
  const [pairingBusy, setPairingBusy] = useState(false)
  const [manualPeerOpen, setManualPeerOpen] = useState(false)
  const [manualHost, setManualHost] = useState('')
  const [manualPort, setManualPort] = useState('5000')
  const [manualBusy, setManualBusy] = useState(false)

  useEffect(() => {
    acquirePolling()
    void ensureReady()
    return () => releasePolling()
  }, [acquirePolling, ensureReady, releasePolling])

  const data = status?.data ?? null
  const isUnsupported = status?.supported === false
  const summary = useMemo(() => deriveRecorderSummary(status), [status])
  // The index also contains recordings outside the current directory roots.
  const totalAssetCount =
    data?.asset_count ??
    Math.max(
      assets.length,
      directories.reduce((sum, dir) => sum + dir.asset_count, 0),
    )
  const activeWatchCount = useMemo(
    () => (data?.tasks ?? []).filter(t => t.monitor_enabled || t.notify_enabled).length,
    [data?.tasks],
  )
  const monitorHealth = useMemo(() => deriveMonitorHealth(data), [data])

  const inspectedRoom = useMemo(
    () => (inspectedRoomId ? (data?.tasks.find(t => t.id === inspectedRoomId) ?? null) : null),
    [data?.tasks, inspectedRoomId],
  )
  const selectedLanPeer = useMemo(
    () => lan.peers.find(peer => peer.id === selectedLanPeerId) ?? null,
    [lan.peers, selectedLanPeerId],
  )
  const defaultDirectoryId = useMemo(() => {
    const saveDir = data?.settings.save_dir
    const matched = directories.find(dir => dir.path === saveDir)
    return matched?.id ?? directories[0]?.id ?? 'default'
  }, [data?.settings.save_dir, directories])

  const loadRemoteAssets = async (peerId: string) => {
    setRemoteLoading(true)
    setRemoteError('')
    try {
      const result = await lan.loadPeerAssets(peerId)
      if (!result.ok) {
        setRemoteAssets([])
        setRemoteCanManage(false)
        setRemoteError(result.error || '读取远程素材库失败。')
        return
      }
      setRemoteAssets(result.assets)
      setRemoteCanManage(Boolean(result.can_manage))
    } finally {
      setRemoteLoading(false)
    }
  }

  const handleSelectLanPeer = (peer: LanPeerPublic) => {
    if (!peer.online) {
      toast.error('该设备当前离线，请确认对方已开启局域网共享。')
      return
    }
    if (!peer.paired) {
      setPairPeerTarget(peer)
      setPairingCodeInput('')
      return
    }
    setSelectedLanPeerId(peer.id)
    setActiveTab('assets')
    void loadRemoteAssets(peer.id)
  }

  const inspectedAsset = useMemo(
    () => (inspectedAssetId ? (assets.find(a => a.id === inspectedAssetId) ?? null) : null),
    [assets, inspectedAssetId],
  )

  const runMutation = useCallback(
    async <T extends RecorderServiceStatus>(action: () => Promise<T>): Promise<T | null> => {
      const epoch = beginMutation()
      try {
        const next = await action()
        commitMutation(epoch, next)
        return next
      } finally {
        endMutation()
      }
    },
    [beginMutation, commitMutation, endMutation],
  )

  const handleEnsureReady = useCallback(() => {
    void ensureReady()
  }, [ensureReady])

  const handleAddTasks = async (
    items: RecorderAddTaskInput[],
  ): Promise<{ ok: boolean; added: number; skipped: number; error?: string }> => {
    const res = await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.addTasks, items),
    )
    if (!res) {
      toast.error('添加录制房间失败')
      return { ok: false, added: 0, skipped: items.length, error: '请求失败' }
    }
    if (res.ok === false || !res.serviceRunning || res.error) {
      const errMsg = res.error || '添加录制房间失败'
      toast.error(errMsg)
      return { ok: false, added: 0, skipped: res.skipped ?? items.length, error: errMsg }
    }
    if (res.added > 0 && res.skipped > 0) {
      toast.success(`已添加 ${res.added} 个录制房间，跳过 ${res.skipped} 个重复或无效链接`)
    } else if (res.added > 0) {
      toast.success(`已添加 ${res.added} 个录制房间`)
    } else if (res.skipped > 0) {
      toast.error('房间已存在或链接格式不受支持')
    }
    return { ok: true, added: res.added, skipped: res.skipped }
  }

  const runRoomAction = useCallback(async <T,>(taskId: string, fn: () => Promise<T>) => {
    if (busyRoomIdsRef.current[taskId]) return
    busyRoomIdsRef.current[taskId] = true
    setBusyRoomIds(prev => ({ ...prev, [taskId]: true }))
    try {
      return await fn()
    } finally {
      delete busyRoomIdsRef.current[taskId]
      setBusyRoomIds(prev => {
        const next = { ...prev }
        delete next[taskId]
        return next
      })
    }
  }, [])

  const handleChangeRoomMode = async (task: RecorderRoomTask, mode: RoomMode) => {
    await runRoomAction(task.id, async () => {
      const patch = roomModeToFlags(mode)
      const wasRecording =
        task.state === 'recording' || task.state === 'starting' || task.state === 'stopping'
      const res = await runMutation(() =>
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateTask, task.id, patch),
      )
      if (!res || res.ok === false || res.error) {
        toast.error(res?.error || '切换运行模式失败')
        return
      }
      if (res.warning) {
        toast.error(res.warning)
        return
      }
      if (!patch.monitor_enabled && wasRecording) {
        toast.success(
          mode === 'paused' ? '已暂停该房间并安全停止当前录制' : '已切换为仅通知并安全停止当前录制',
        )
      }
    })
  }

  const handleOpenNotifySettings = useCallback(() => {
    setSettingsTab('notify')
    setSettingsOpen(true)
  }, [setSettingsTab])

  const handleControlTask = async (task: RecorderRoomTask, action: 'start' | 'stop') => {
    await runRoomAction(task.id, async () => {
      const res = await runMutation(() =>
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.controlTask, task.id, action),
      )
      if (!res || res.ok === false || res.error) {
        toast.error(res?.error || '控制录制任务失败')
        return
      }
      if (res.warning) {
        toast.error(res.warning)
        return
      }
      if (action === 'start' && res.actionStatus) {
        if (res.actionStatus === 'started') {
          toast.success(res.actionMessage || '已开始录制')
        } else {
          toast.error(res.actionMessage || '当前无法启动录制')
        }
      }
    })
  }

  const handleDeleteTask = async (task: RecorderRoomTask) => {
    await runRoomAction(task.id, async () => {
      const res = await runMutation(() =>
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.deleteTask, task.id),
      )
      if (!res || res.ok === false || res.error) {
        toast.error(res?.error || '移除房间失败')
        return
      }
      toast.success('已移除录制房间')
    })
  }

  const saveRoomPatch = async (id: string, patch: RecorderUpdateTaskInput) => {
    return runRoomAction(id, async () => {
      const res = await runMutation(() =>
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateTask, id, patch),
      )
      if (
        !res ||
        res.ok === false ||
        !res.serviceRunning ||
        res.error ||
        res.settingsSaved === false ||
        res.warning
      ) {
        toast.error(res?.error || res?.configSaveError || res?.warning || '更新房间配置失败')
        return false
      }
      if (
        patch.room_note !== undefined &&
        res.data?.tasks.find(task => task.id === id)?.room_note !== patch.room_note
      ) {
        toast.error('录制服务未确认备注，请更新录制服务后重试')
        return false
      }
      return true
    })
  }

  const handleSaveRoomOverrides = async (id: string, patch: RecorderUpdateTaskInput) => {
    if (await saveRoomPatch(id, patch)) {
      toast.success('房间配置已更新')
      setInspectedRoomId(null)
    }
  }

  const handleSaveRoomNote = async (id: string, note: string) => {
    try {
      if (!(await saveRoomPatch(id, { room_note: note }))) return false
      toast.success(note ? '房间备注已保存' : '房间备注已清空')
      return true
    } catch {
      toast.error('无法连接录制服务，请稍后重试')
      return false
    }
  }

  const handleStopAll = async (pauseMonitors: boolean) => {
    const res = await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.stopAll, { pauseMonitors }),
    )
    const remaining = res?.data?.active_recordings ?? 0
    if (!res || res.ok === false || res.error || remaining > 0) {
      toast.error(res?.error || `仍有 ${remaining} 个录制任务未停止`)
      return
    }
    if (res.warning) {
      toast.error(res.warning)
      return
    }
    const stillWatching = res.autoRecordRemaining ?? 0
    if (!pauseMonitors && stillWatching > 0) {
      toast.success(`已停止当前录制，另有 ${stillWatching} 个房间保持自动录制`)
      return
    }
    toast.success(pauseMonitors ? '已停止全部录制并暂停所有自动录制' : '已停止所有当前录制任务')
  }

  return (
    <div
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col gap-3"
      data-testid="recorder-page"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">直播录制</h1>
          <Tabs value={activeTab} onValueChange={val => setActiveTab(val as RecorderMainTab)}>
            <TabsList>
              <TabsTrigger value="monitor" data-testid="recorder-tab-monitor">
                监控录制
                <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                  {data?.tasks.length ?? 0}
                </span>
              </TabsTrigger>
              <TabsTrigger value="assets" data-testid="recorder-tab-assets">
                素材库
                <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                  {totalAssetCount}
                </span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {status?.stale && (
            <span
              className={cn(
                headerStatusClass,
                'bg-amber-500/10 text-amber-700 dark:text-amber-300',
              )}
              data-testid="recorder-stale-badge"
            >
              <StatusDot tone="warning" />
              连接波动 · 显示上次状态
            </span>
          )}

          {activeWatchCount > 0 && (
            <span
              className={cn(
                headerStatusClass,
                monitorHealth.status === 'error'
                  ? 'bg-red-500/10 text-red-700 dark:text-red-300'
                  : monitorHealth.status === 'delayed'
                    ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    : 'text-muted-foreground',
              )}
              title={monitorHealth.detail || undefined}
              data-testid="recorder-auto-monitor-badge"
            >
              <StatusDot
                tone={
                  monitorHealth.status === 'healthy'
                    ? 'recording'
                    : monitorHealth.status === 'starting'
                      ? 'live'
                      : monitorHealth.status === 'delayed'
                        ? 'warning'
                        : monitorHealth.status === 'error'
                          ? 'error'
                          : 'off'
                }
                pulse={monitorHealth.status === 'healthy' || monitorHealth.status === 'starting'}
              />
              {monitorHealth.label}
            </span>
          )}

          <span
            className={cn(
              headerStatusClass,
              'font-mono tabular-nums',
              summary.diskLow || summary.diskUnavailable
                ? 'bg-red-500/10 text-red-700 dark:text-red-300'
                : 'text-muted-foreground',
            )}
            data-testid="recorder-disk-badge"
            title={summary.diskError || undefined}
          >
            <HardDrive className="h-3.5 w-3.5" />
            {summary.diskUnavailable
              ? summary.freeLabel
              : summary.diskLow
                ? `空间不足 · ${summary.freeLabel}`
                : summary.freeLabel}
          </span>

          <Button
            variant="outline"
            disabled={isUnsupported}
            onClick={() => setSettingsOpen(true)}
            data-testid="recorder-settings-btn"
            className="relative shadow-none"
          >
            <Settings className="mr-1.5 h-4 w-4" />
            录制设置
            {data?.notify?.circuit_open ? (
              <span
                className="ml-1.5 h-2 w-2 rounded-full bg-red-500"
                title="PushPlus 自动推送当前处于熔断保护状态"
              />
            ) : (data?.notify?.recent_failed_count ?? 0) > 0 ? (
              <span
                className="ml-1.5 h-2 w-2 rounded-full bg-amber-500"
                title="最近存在 PushPlus 推送失败记录，点击查看详情"
              />
            ) : null}
          </Button>
        </div>
      </div>

      {isUnsupported ? (
        <EmptyState
          icon={MonitorX}
          title="录制引擎不可用"
          description={status?.error || '当前系统暂不支持直播录制后台引擎。'}
          className="flex-1"
          data-testid="recorder-unsupported"
        />
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={val => setActiveTab(val as RecorderMainTab)}
          className="flex min-h-0 flex-1 flex-col gap-3"
        >
          <TabsContent
            value="monitor"
            className="mt-0 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain scrollbar-quiet"
          >
            <MonitorPanel
              tasks={data?.tasks ?? []}
              defaultQuality={data?.settings.quality ?? 'OD'}
              defaultFormat={data?.settings.format ?? 'ts'}
              diskLow={summary.diskLow}
              disabled={isUnsupported}
              busyRoomIds={busyRoomIds}
              notifySummary={data?.notify ?? null}
              assetCount={totalAssetCount}
              onAddTasks={handleAddTasks}
              onChangeRoomMode={handleChangeRoomMode}
              onControlTask={handleControlTask}
              onDeleteTask={handleDeleteTask}
              onInspectTask={task => setInspectedRoomId(task.id)}
              onSaveNote={handleSaveRoomNote}
              onStopAll={handleStopAll}
              onOpenNotifySettings={handleOpenNotifySettings}
              onOpenAssets={() => setActiveTab('assets')}
            />
            <RecorderLogPanel logs={data?.logs ?? []} />
          </TabsContent>

          <TabsContent value="assets" className="mt-0 flex min-h-0 flex-1 flex-col">
            <AssetLibrary
              assets={assets}
              totalAssetCount={totalAssetCount}
              directories={directories}
              facets={assetFacets}
              mediaBaseUrl={mediaBaseUrl}
              filter={assetFilter}
              scanning={scanning}
              inspectedAssetId={inspectedAssetId}
              settingsOpen={settingsOpen}
              defaultDeleteRawAfterRemux={status?.data?.settings?.delete_raw_after_remux ?? true}
              defaultRemuxReencodeH264={status?.data?.settings?.remux_reencode_h264 ?? false}
              queuedRemuxIds={status?.data?.queued_remux_ids ?? []}
              onFilterChange={setAssetFilter}
              onSelectAsset={asset => setInspectedAssetId(asset.id)}
              onRefresh={async () => {
                await Promise.all([refreshAssets(), refreshDirectories(), pollOnce()])
              }}
              onScan={scanDirectories}
              lanPeers={lan.peers}
              selectedLanPeer={selectedLanPeer}
              remoteAssets={remoteAssets}
              remoteLoading={remoteLoading}
              remoteError={remoteError}
              remoteCanManage={remoteCanManage}
              defaultDirectoryId={defaultDirectoryId}
              onRefreshLanPeers={() => void lan.refreshPeers()}
              onAddManualLanPeer={() => setManualPeerOpen(true)}
              onSelectLanPeer={handleSelectLanPeer}
              onRefreshRemoteAssets={() => {
                if (selectedLanPeerId) void loadRemoteAssets(selectedLanPeerId)
              }}
              onBackToLocalLibrary={() => {
                setSelectedLanPeerId(null)
                setRemoteAssets([])
                setRemoteCanManage(false)
                setRemoteError('')
              }}
              onCopyRemoteAssets={async (assetIds, targetDirectoryId) => {
                if (!selectedLanPeerId) return
                const result = await window.ipcRenderer.invoke(
                  IPC_CHANNELS.tasks.lanLibrary.pullAssets,
                  {
                    peerId: selectedLanPeerId,
                    assetIds,
                    targetDirectoryId,
                  },
                )
                if (!result.ok) {
                  toast.error(result.error || '创建复制任务失败。')
                  return
                }
                toast.success('已加入复制队列')
                await lan.refreshJobs()
              }}
              onUpdateRemoteAsset={async (assetId, patch) => {
                if (!selectedLanPeerId) return
                const result = await window.ipcRenderer.invoke(
                  IPC_CHANNELS.tasks.lanLibrary.updatePeerAssetMetadata,
                  selectedLanPeerId,
                  assetId,
                  patch,
                )
                if (!result.ok) {
                  toast.error(result.error || '更新远程素材失败。')
                  return
                }
                await loadRemoteAssets(selectedLanPeerId)
              }}
              onDeleteRemoteAsset={async assetId => {
                if (!selectedLanPeerId) return
                const result = await window.ipcRenderer.invoke(
                  IPC_CHANNELS.tasks.lanLibrary.deletePeerAsset,
                  selectedLanPeerId,
                  assetId,
                )
                if (!result.ok) {
                  toast.error(result.error || '删除远程素材失败。')
                  return
                }
                toast.success('已删除远程素材')
                await loadRemoteAssets(selectedLanPeerId)
              }}
              onPushLocalAssets={async (assetIds, peerId, targetDirectoryId) => {
                const result = await window.ipcRenderer.invoke(
                  IPC_CHANNELS.tasks.lanLibrary.pushAssets,
                  {
                    peerId,
                    assetIds,
                    targetDirectoryId,
                  },
                )
                if (!result.ok) {
                  toast.error(result.error || '创建推送任务失败。')
                  return
                }
                toast.success('已加入推送队列')
                await lan.refreshJobs()
              }}
            />
          </TabsContent>
        </Tabs>
      )}

      <RoomInspectorSheet
        task={inspectedRoom}
        assets={assets}
        logs={data?.logs ?? []}
        savingDisabled={Boolean(inspectedRoom && busyRoomIds[inspectedRoom.id])}
        onOpenChange={open => {
          if (!open) setInspectedRoomId(null)
        }}
        onSave={handleSaveRoomOverrides}
        onOpenAsset={asset => {
          setInspectedRoomId(null)
          setActiveTab('assets')
          setInspectedAssetId(asset.id)
        }}
      />

      <AssetInspectorSheet
        asset={inspectedAsset}
        allAssets={assets}
        directories={directories}
        mediaBaseUrl={mediaBaseUrl}
        defaultDeleteRawAfterRemux={status?.data?.settings?.delete_raw_after_remux ?? true}
        queuedRemuxIds={status?.data?.queued_remux_ids ?? []}
        onOpenChange={open => {
          if (!open) setInspectedAssetId(null)
        }}
        onSelectAsset={next => setInspectedAssetId(next.id)}
        onRefresh={async () => {
          await Promise.all([refreshAssets(), refreshDirectories(), pollOnce()])
        }}
        onChanged={async next => {
          await Promise.all([refreshAssets(), refreshDirectories(), pollOnce()])
          if (next === null) {
            setInspectedAssetId(null)
          } else if (next) {
            setInspectedAssetId(next.id)
          }
        }}
        onSendToLan={asset => setInspectorPushAssetId(asset.id)}
      />

      <LanPushDialog
        open={inspectorPushAssetId !== null}
        assetIds={inspectorPushAssetId ? [inspectorPushAssetId] : []}
        peers={lan.peers}
        onOpenChange={open => {
          if (!open) setInspectorPushAssetId(null)
        }}
        onConfirm={async (peerId, targetDirectoryId) => {
          if (!inspectorPushAssetId) return
          const result = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.pushAssets, {
            peerId,
            assetIds: [inspectorPushAssetId],
            targetDirectoryId,
          })
          if (!result.ok) {
            toast.error(result.error || '创建推送任务失败。')
            return
          }
          toast.success('已加入推送队列')
          await lan.refreshJobs()
        }}
      />

      <LanTransferQueue
        jobs={lan.jobs}
        onCancel={jobId => {
          void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.cancelTransfer, jobId)
        }}
        onRetry={jobId => {
          void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.retryTransfer, jobId)
        }}
        onClearFinished={() => {
          void window.ipcRenderer
            .invoke(IPC_CHANNELS.tasks.lanLibrary.clearFinishedTransfers)
            .then(next => lan.setJobs(next))
        }}
      />

      <Dialog open={manualPeerOpen} onOpenChange={setManualPeerOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>手动添加局域网设备</DialogTitle>
            <DialogDescription>输入对方设备的 IP 与端口，默认端口为 5000。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="lan-manual-host">IP 或主机名</Label>
              <Input
                id="lan-manual-host"
                value={manualHost}
                onChange={e => setManualHost(e.target.value)}
                placeholder="192.168.1.20"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lan-manual-port">端口</Label>
              <Input
                id="lan-manual-port"
                value={manualPort}
                onChange={e => setManualPort(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setManualPeerOpen(false)}>
              取消
            </Button>
            <Button
              disabled={manualBusy}
              onClick={async () => {
                setManualBusy(true)
                try {
                  const result = await window.ipcRenderer.invoke(
                    IPC_CHANNELS.tasks.lanLibrary.addManualPeer,
                    manualHost,
                    Number.parseInt(manualPort, 10) || 5000,
                  )
                  if (!result.ok) {
                    toast.error(result.error || '添加设备失败。')
                    return
                  }
                  setManualPeerOpen(false)
                  await lan.refreshPeers()
                  toast.success('已添加局域网设备')
                } finally {
                  setManualBusy(false)
                }
              }}
            >
              添加
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={pairPeerTarget !== null}
        onOpenChange={open => !open && setPairPeerTarget(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>配对 {pairPeerTarget?.deviceName}</DialogTitle>
            <DialogDescription>请输入对方设备上显示的 6 位配对码。</DialogDescription>
          </DialogHeader>
          <Input
            value={pairingCodeInput}
            onChange={e => setPairingCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="6 位配对码"
            inputMode="numeric"
            className="font-mono tracking-[0.3em]"
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setPairPeerTarget(null)}>
              取消
            </Button>
            <Button
              disabled={pairingBusy || pairingCodeInput.length !== 6}
              onClick={async () => {
                if (!pairPeerTarget) return
                setPairingBusy(true)
                try {
                  const result = await window.ipcRenderer.invoke(
                    IPC_CHANNELS.tasks.lanLibrary.pairPeer,
                    pairPeerTarget.id,
                    pairingCodeInput,
                  )
                  if (!result.ok || !result.peer) {
                    toast.error(result.error || '配对失败。')
                    return
                  }
                  setPairPeerTarget(null)
                  setSelectedLanPeerId(result.peer.id)
                  setActiveTab('assets')
                  await lan.refreshPeers()
                  void loadRemoteAssets(result.peer.id)
                  toast.success('配对成功')
                } finally {
                  setPairingBusy(false)
                }
              }}
            >
              配对
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SettingsSheet
        open={settingsOpen}
        settings={data?.settings ?? null}
        sharedCookies={data?.shared_cookies ?? {}}
        serviceError={status?.error}
        onEnsureReady={handleEnsureReady}
        onOpenChange={setSettingsOpen}
        onSaved={async () => {
          await Promise.all([pollOnce(), refreshDirectories(), refreshAssets()])
        }}
      />
    </div>
  )
}
