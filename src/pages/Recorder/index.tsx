import { ChevronDown, HardDrive, Settings, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  RecorderAddTaskInput,
  RecorderLogEntry,
  RecorderRoomTask,
  RecorderServiceStatus,
  RecorderUpdateTaskInput,
} from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  type RecorderLogCategoryFilter,
  type RecorderMainTab,
  useRecorderStore,
} from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { AssetInspectorSheet } from './AssetInspectorSheet'
import { AssetLibrary } from './AssetLibrary'
import { MonitorPanel } from './MonitorPanel'
import { RoomInspectorSheet } from './RoomInspectorSheet'
import {
  deriveMonitorHealth,
  deriveRecorderSummary,
  type RoomMode,
  roomModeToFlags,
} from './recorderModel'
import { SettingsSheet } from './SettingsSheet'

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
      <Card data-testid="recorder-logs" className="overflow-hidden">
        <div className="flex h-10 min-w-0 items-center gap-2 px-3">
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="group shrink-0 gap-2 px-1"
              data-testid="recorder-log-toggle"
            >
              <ChevronDown className="h-4 w-4 transition-transform group-data-[state=open]:rotate-180" />
              录制日志
              <span className="text-xs font-normal text-muted-foreground">
                {activeLogs.length} 条记录
              </span>
            </Button>
          </CollapsibleTrigger>
          {errorCount > 0 && (
            <span className="shrink-0 text-xs font-medium text-destructive">
              {errorCount} 条异常
            </span>
          )}
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-xs text-muted-foreground',
              latest && ['error', 'fatal'].includes(latest.level) && 'text-destructive',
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

        <CollapsibleContent className="border-t bg-muted/20">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1">
                {categoryButtons.map(btn => (
                  <Button
                    key={btn.key}
                    variant={categoryFilter === btn.key ? 'secondary' : 'ghost'}
                    size="sm"
                    className="h-7 px-2 text-xs"
                    aria-pressed={categoryFilter === btn.key}
                    data-testid={`recorder-log-filter-${btn.key}`}
                    onClick={() => setCategoryFilter(btn.key)}
                  >
                    {btn.label}
                  </Button>
                ))}
              </div>
              <label htmlFor={onlyErrorsId} className="flex items-center gap-2 text-xs">
                <Switch id={onlyErrorsId} checked={onlyErrors} onCheckedChange={setOnlyErrors} />
                只看错误
              </label>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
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
              <div className="space-y-1 font-mono text-xs">
                {visibleLogs.map(entry => (
                  <div
                    key={entry.seq}
                    className={
                      entry.level === 'error'
                        ? 'text-destructive'
                        : entry.level === 'warn'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-muted-foreground'
                    }
                  >
                    [{new Date(entry.time * 1000).toLocaleTimeString()}]{' '}
                    {entry.category === 'notify' && (
                      <span className="mr-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300">
                        [推送]
                      </span>
                    )}
                    {entry.message}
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
            <Badge
              variant="outline"
              className="h-8 gap-1.5 border-amber-500/40 bg-amber-500/10 px-2.5 text-xs font-normal text-amber-700 dark:text-amber-300"
              data-testid="recorder-stale-badge"
            >
              连接波动 · 显示上次状态
            </Badge>
          )}

          <Badge
            variant={summary.diskLow || summary.diskUnavailable ? 'destructive' : 'outline'}
            className="h-8 gap-1.5 px-2.5 font-mono text-xs tabular-nums"
            data-testid="recorder-disk-badge"
            title={summary.diskError || undefined}
          >
            <HardDrive className="h-3.5 w-3.5" />
            {summary.diskUnavailable
              ? summary.freeLabel
              : summary.diskLow
                ? `空间不足 · ${summary.freeLabel}`
                : summary.freeLabel}
          </Badge>

          {activeWatchCount > 0 && (
            <Badge
              variant={monitorHealth.status === 'error' ? 'destructive' : 'outline'}
              className={cn(
                'h-8 gap-1.5 px-2.5 text-xs font-normal',
                monitorHealth.status === 'delayed' &&
                  'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
              )}
              title={monitorHealth.detail || undefined}
              data-testid="recorder-auto-monitor-badge"
            >
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  monitorHealth.status === 'healthy'
                    ? 'bg-emerald-500 animate-pulse'
                    : monitorHealth.status === 'starting'
                      ? 'bg-sky-500 animate-pulse'
                      : monitorHealth.status === 'delayed'
                        ? 'bg-amber-500'
                        : 'bg-muted-foreground/50',
                )}
              />
              {monitorHealth.label}
            </Badge>
          )}

          <Button
            variant="outline"
            disabled={isUnsupported}
            onClick={() => setSettingsOpen(true)}
            data-testid="recorder-settings-btn"
            className="relative"
          >
            <Settings className="mr-1.5 h-4 w-4" />
            录制设置
            {data?.notify?.circuit_open ? (
              <span
                className="ml-1.5 h-2 w-2 rounded-full bg-destructive"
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
        <Card className="p-6 text-sm text-muted-foreground">
          {status?.error || '当前系统暂不支持直播录制后台引擎。'}
        </Card>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={val => setActiveTab(val as RecorderMainTab)}
          className="flex min-h-0 flex-1 flex-col gap-3"
        >
          <TabsContent
            value="monitor"
            className="mt-0 min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain"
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
              onFilterChange={setAssetFilter}
              onSelectAsset={asset => setInspectedAssetId(asset.id)}
              onRefresh={async () => {
                await Promise.all([refreshAssets(), refreshDirectories(), pollOnce()])
              }}
              onScan={scanDirectories}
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
        onOpenChange={open => {
          if (!open) setInspectedAssetId(null)
        }}
        onSelectAsset={next => setInspectedAssetId(next.id)}
        onChanged={async next => {
          await Promise.all([refreshAssets(), refreshDirectories(), pollOnce()])
          if (next === null) {
            setInspectedAssetId(null)
          } else if (next) {
            setInspectedAssetId(next.id)
          }
        }}
      />

      <SettingsSheet
        open={settingsOpen}
        settings={data?.settings ?? null}
        sharedCookies={data?.shared_cookies ?? {}}
        serviceError={status?.error}
        onEnsureReady={handleEnsureReady}
        onOpenChange={setSettingsOpen}
        onSaved={async () => {
          await pollOnce()
        }}
      />
    </div>
  )
}
