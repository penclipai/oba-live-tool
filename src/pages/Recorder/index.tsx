import { ChevronDown, HardDrive, Loader2, Play, Settings, Square, Trash2 } from 'lucide-react'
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
import { type RecorderMainTab, useRecorderStore } from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { AssetInspectorSheet } from './AssetInspectorSheet'
import { AssetLibrary } from './AssetLibrary'
import { MonitorPanel } from './MonitorPanel'
import { RoomInspectorSheet } from './RoomInspectorSheet'
import { deriveRecorderSummary } from './recorderModel'
import { SettingsSheet } from './SettingsSheet'

function RecorderLogPanel({ logs }: { logs: RecorderLogEntry[] }) {
  const expanded = useRecorderStore(state => state.logExpanded)
  const setExpanded = useRecorderStore(state => state.setLogExpanded)
  const onlyErrors = useRecorderStore(state => state.logOnlyErrors)
  const setOnlyErrors = useRecorderStore(state => state.setLogOnlyErrors)
  const clearedSeq = useRecorderStore(state => state.logClearedSeq)
  const setClearedSeq = useRecorderStore(state => state.setLogClearedSeq)
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const onlyErrorsId = useId()

  const activeLogs = useMemo(() => logs.filter(entry => entry.seq > clearedSeq), [logs, clearedSeq])
  const visibleLogs = useMemo(
    () =>
      onlyErrors
        ? activeLogs.filter(entry => ['error', 'fatal', 'warn'].includes(entry.level))
        : activeLogs,
    [activeLogs, onlyErrors],
  )
  const errorCount = activeLogs.filter(entry => ['error', 'fatal'].includes(entry.level)).length
  const latest = activeLogs.at(-1)

  useEffect(() => {
    if (!expanded || visibleLogs.length === 0) return
    const viewport = scrollAreaRef.current?.querySelector<HTMLDivElement>(
      '[data-radix-scroll-area-viewport]',
    )
    if (viewport) viewport.scrollTop = viewport.scrollHeight
  }, [expanded, visibleLogs])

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
            {latest ? latest.message : '等待添加房间或开始监控'}
          </span>
        </div>

        <CollapsibleContent className="border-t bg-muted/20">
          <div className="flex items-center justify-between border-b px-3 py-2">
            <label htmlFor={onlyErrorsId} className="flex items-center gap-2 text-xs">
              <Switch id={onlyErrorsId} checked={onlyErrors} onCheckedChange={setOnlyErrors} />
              只看错误
            </label>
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
              <div className="py-6 text-center text-xs text-muted-foreground">暂无录制日志</div>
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
                    [{new Date(entry.time * 1000).toLocaleTimeString()}] {entry.message}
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
  const [inspectedRoomId, setInspectedRoomId] = useState<string | null>(null)
  const [inspectedAssetId, setInspectedAssetId] = useState<string | null>(null)
  const [togglingMonitor, setTogglingMonitor] = useState(false)

  useEffect(() => {
    acquirePolling()
    void ensureReady()
    return () => releasePolling()
  }, [acquirePolling, ensureReady, releasePolling])

  const data = status?.data ?? null
  const isUnsupported = status?.supported === false
  const summary = useMemo(() => deriveRecorderSummary(status), [status])
  const monitorRunning = Boolean(data?.monitor_running)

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

  const handleToggleGlobalMonitor = async () => {
    setTogglingMonitor(true)
    try {
      const res = await runMutation(() =>
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.setMonitor, !monitorRunning),
      )
      if (res && !res.serviceRunning && res.error) toast.error(res.error)
    } finally {
      setTogglingMonitor(false)
    }
  }

  const handleAddTasks = async (items: RecorderAddTaskInput[]) => {
    const res = await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.addTasks, items),
    )
    if (!res) return
    if (!res.serviceRunning && res.error) {
      toast.error(res.error)
      return
    }
    if (res.added > 0) {
      toast.success(`已添加 ${res.added} 个录制房间`)
    } else if (res.skipped > 0) {
      toast.error('房间已存在或链接格式不受支持')
    }
  }

  const handleToggleRoomMonitor = async (task: RecorderRoomTask, enabled: boolean) => {
    await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateTask, task.id, {
        monitor_enabled: enabled,
      }),
    )
  }

  const handleToggleRoomNotify = async (task: RecorderRoomTask, enabled: boolean) => {
    const res = await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateTask, task.id, {
        notify_enabled: enabled,
      }),
    )
    if (res?.serviceRunning) {
      toast.success(enabled ? '已开启该房间的开播推送' : '已关闭该房间的开播推送')
    }
  }

  const handleOpenNotifySettings = useCallback(() => {
    setSettingsTab('notify')
    setSettingsOpen(true)
  }, [setSettingsTab])

  const handleControlTask = async (task: RecorderRoomTask, action: 'start' | 'stop') => {
    const res = await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.controlTask, task.id, action),
    )
    if (res?.error) toast.error(res.error)
  }

  const handleDeleteTask = async (task: RecorderRoomTask) => {
    await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.deleteTask, task.id),
    )
    toast.success('已移除录制房间')
  }

  const handleSaveRoomOverrides = async (id: string, patch: RecorderUpdateTaskInput) => {
    const res = await runMutation(() =>
      window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateTask, id, patch),
    )
    if (res?.serviceRunning) {
      toast.success('房间配置已更新')
      setInspectedRoomId(null)
    }
  }

  const handleStopAll = async () => {
    await runMutation(() => window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.stopAll))
    toast.success('已请求停止所有录制任务')
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold tracking-tight">直播录制</h1>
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
                  {data?.asset_count ?? assets.length}
                </span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={summary.diskLow ? 'destructive' : 'outline'}
            className="h-8 gap-1.5 px-2.5 font-mono text-xs tabular-nums"
            data-testid="recorder-disk-badge"
          >
            <HardDrive className="h-3.5 w-3.5" />
            {summary.diskLow ? `空间不足 · ${summary.freeLabel}` : summary.freeLabel}
          </Badge>

          <Button
            variant={monitorRunning ? 'secondary' : 'default'}
            disabled={isUnsupported || togglingMonitor}
            onClick={() => void handleToggleGlobalMonitor()}
            data-testid="recorder-monitor-toggle"
          >
            {togglingMonitor ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
            ) : monitorRunning ? (
              <Square className="mr-1.5 h-4 w-4" />
            ) : (
              <Play className="mr-1.5 h-4 w-4" />
            )}
            {monitorRunning ? '停止监控' : '开始监控'}
          </Button>

          <Button
            variant="outline"
            disabled={isUnsupported}
            onClick={() => setSettingsOpen(true)}
            data-testid="recorder-settings-btn"
            className="relative"
          >
            <Settings className="mr-1.5 h-4 w-4" />
            录制设置
            {data?.notify?.circuit_open && (
              <span
                className="ml-1.5 h-2 w-2 rounded-full bg-destructive"
                title="PushPlus 自动推送当前处于熔断保护状态"
              />
            )}
          </Button>
        </div>
      </div>

      {isUnsupported ? (
        <Card className="p-6 text-sm text-muted-foreground">
          {status?.error || '直播录制后台引擎当前仅支持 Windows。'}
        </Card>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={val => setActiveTab(val as RecorderMainTab)}
          className="space-y-3"
        >
          <TabsContent value="monitor" className="mt-0 space-y-3">
            <MonitorPanel
              tasks={data?.tasks ?? []}
              defaultQuality={data?.settings.quality ?? 'OD'}
              diskLow={summary.diskLow}
              disabled={isUnsupported}
              monitorRunning={monitorRunning}
              notifySummary={data?.notify ?? null}
              onAddTasks={handleAddTasks}
              onToggleMonitor={handleToggleRoomMonitor}
              onToggleNotify={handleToggleRoomNotify}
              onControlTask={handleControlTask}
              onDeleteTask={handleDeleteTask}
              onInspectTask={task => setInspectedRoomId(task.id)}
              onStopAll={handleStopAll}
              onOpenNotifySettings={handleOpenNotifySettings}
            />
          </TabsContent>

          <TabsContent value="assets" className="mt-0 space-y-3">
            <AssetLibrary
              assets={assets}
              directories={directories}
              facets={assetFacets}
              mediaBaseUrl={mediaBaseUrl}
              filter={assetFilter}
              scanning={scanning}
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

      <RecorderLogPanel logs={data?.logs ?? []} />

      <RoomInspectorSheet
        task={inspectedRoom}
        assets={assets}
        logs={data?.logs ?? []}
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
