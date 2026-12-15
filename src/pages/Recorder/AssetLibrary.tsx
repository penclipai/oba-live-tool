import {
  Combine,
  Film,
  FolderOpen,
  LayoutGrid,
  List,
  Loader2,
  Play,
  Star,
  Tag,
  Trash2,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { MediaAsset, RecorderAssetFilter } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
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
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { formatBytes, formatDurationSec } from './recorderModel'

interface AssetLibraryProps {
  assets: MediaAsset[]
  mediaBaseUrl: string
  filter: RecorderAssetFilter
  onFilterChange: (filter: RecorderAssetFilter) => void
  onSelectAsset: (asset: MediaAsset) => void
  onRefresh: () => Promise<void>
}

export function AssetLibrary({
  assets,
  mediaBaseUrl,
  filter,
  onFilterChange,
  onSelectAsset,
  onRefresh,
}: AssetLibraryProps) {
  const { toast } = useToast()
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const [batchTagInput, setBatchTagInput] = useState('')
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false)

  const platformChoices = useMemo(() => {
    const set = new Set<string>()
    for (const item of assets) {
      if (item.platform) set.add(item.platform)
    }
    if (filter.platform) set.add(filter.platform)
    return Array.from(set)
  }, [assets, filter.platform])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const toggleSelect = (id: string, checked: boolean) => {
    setSelectedIds(prev =>
      checked ? Array.from(new Set([...prev, id])) : prev.filter(x => x !== id),
    )
  }

  const toggleQuickStar = async (asset: MediaAsset) => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateAsset, asset.id, {
      starred: !asset.starred,
    })
    if (!res.ok) {
      toast.error(res.error || '更新收藏状态失败')
      return
    }
    await onRefresh()
  }

  const handleBatchStar = async () => {
    if (selectedIds.length === 0) return
    setBatchBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.batchUpdateAssets,
        selectedIds,
        { starred: true },
      )
      if (!res.ok) {
        toast.error(res.error || '批量标星失败')
        return
      }
      toast.success(`已标星 ${selectedIds.length} 条素材`)
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchAddTag = async () => {
    const tags = batchTagInput
      .split(/[,，]/)
      .map(t => t.trim())
      .filter(Boolean)
    if (selectedIds.length === 0 || tags.length === 0) return
    setBatchBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.batchUpdateAssets,
        selectedIds,
        { add_tags: tags },
      )
      if (!res.ok) {
        toast.error(res.error || '添加标签失败')
        return
      }
      setBatchTagInput('')
      setTagPopoverOpen(false)
      toast.success('已批量添加标签')
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchConcat = async () => {
    if (selectedIds.length < 2) {
      toast.error('请至少勾选 2 个同容器素材再合并')
      return
    }
    setBatchBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.concatAssets, {
        ids: selectedIds,
      })
      if (!res.ok) {
        toast.error(res.error || '合并分段失败')
        return
      }
      toast.success('已完成分段无损合并并加入素材库')
      setSelectedIds([])
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchDelete = async () => {
    setBatchBusy(true)
    let failed = 0
    try {
      for (const id of selectedIds) {
        const res = await window.ipcRenderer.invoke(
          IPC_CHANNELS.tasks.recorder.deleteAsset,
          id,
          true,
        )
        if (!res.ok) failed += 1
      }
      if (failed > 0) {
        toast.error(`${failed} 条素材处于锁定状态未能删除`)
      } else {
        toast.success('已将选中素材移至回收站')
      }
      setSelectedIds([])
      setBatchDeleteOpen(false)
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={filter.q ?? ''}
            onChange={e => onFilterChange({ ...filter, q: e.target.value })}
            placeholder="搜索主播、标题、标签或备注..."
            className="h-8 w-56 text-xs"
            data-testid="asset-search-input"
          />

          <Select
            value={filter.platform || '__all__'}
            onValueChange={val =>
              onFilterChange({ ...filter, platform: val === '__all__' ? '' : val })
            }
          >
            <SelectTrigger className="h-8 w-32 text-xs">
              <SelectValue>{filter.platform || '全部平台'}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">全部平台</SelectItem>
              {platformChoices.map(name => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={filter.container || '__all__'}
            onValueChange={val =>
              onFilterChange({ ...filter, container: val === '__all__' ? '' : val })
            }
          >
            <SelectTrigger className="h-8 w-28 text-xs">
              <SelectValue>
                {filter.container ? filter.container.toUpperCase() : '全部格式'}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">全部格式</SelectItem>
              <SelectItem value="mp4">MP4</SelectItem>
              <SelectItem value="ts">TS</SelectItem>
              <SelectItem value="flv">FLV</SelectItem>
              <SelectItem value="mp3">MP3</SelectItem>
            </SelectContent>
          </Select>

          <Button
            variant={filter.starred ? 'secondary' : 'outline'}
            size="sm"
            className="h-8 px-2.5 text-xs"
            onClick={() =>
              onFilterChange({
                ...filter,
                starred: filter.starred ? undefined : true,
              })
            }
          >
            <Star className={cn('mr-1 h-3.5 w-3.5', filter.starred && 'fill-current')} />
            仅看标星
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            className="h-8 px-2.5 text-xs"
            onClick={() => void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.openSaveDir)}
          >
            <FolderOpen className="mr-1.5 h-3.5 w-3.5" />
            打开目录
          </Button>
          <Button
            variant={viewMode === 'grid' ? 'secondary' : 'ghost'}
            size="icon"
            className="h-8 w-8"
            aria-label="网格视图"
            onClick={() => setViewMode('grid')}
          >
            <LayoutGrid className="h-4 w-4" />
          </Button>
          <Button
            variant={viewMode === 'table' ? 'secondary' : 'ghost'}
            size="icon"
            className="h-8 w-8"
            aria-label="列表视图"
            onClick={() => setViewMode('table')}
          >
            <List className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {selectedIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3.5 py-2">
          <div className="flex items-center gap-2 text-xs">
            <span className="font-medium">已选中 {selectedIds.length} 项</span>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => setSelectedIds([])}
            >
              取消选择
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={batchBusy}
              onClick={() => void handleBatchStar()}
            >
              <Star className="mr-1 h-3.5 w-3.5" />
              标星
            </Button>

            <Popover open={tagPopoverOpen} onOpenChange={setTagPopoverOpen}>
              <PopoverTrigger asChild>
                <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs">
                  <Tag className="mr-1 h-3.5 w-3.5" />
                  打标签
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 space-y-2 p-3">
                <Input
                  value={batchTagInput}
                  onChange={e => setBatchTagInput(e.target.value)}
                  placeholder="输入标签，逗号分隔"
                  className="h-8 text-xs"
                />
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    disabled={batchBusy || !batchTagInput.trim()}
                    onClick={() => void handleBatchAddTag()}
                  >
                    应用
                  </Button>
                </div>
              </PopoverContent>
            </Popover>

            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={batchBusy || selectedIds.length < 2}
              onClick={() => void handleBatchConcat()}
            >
              {batchBusy ? (
                <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Combine className="mr-1 h-3.5 w-3.5" />
              )}
              合并分段
            </Button>

            <Button
              variant="destructive"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={batchBusy}
              onClick={() => setBatchDeleteOpen(true)}
            >
              <Trash2 className="mr-1 h-3.5 w-3.5" />
              删除
            </Button>
          </div>
        </div>
      )}

      {assets.length === 0 ? (
        <Card className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
          <Film className="h-8 w-8 text-muted-foreground/50" />
          <div className="text-sm font-medium">素材库暂无录像</div>
          <div className="max-w-md text-xs text-muted-foreground">
            完成录制后，视频会自动生成封面、写入编码和时长信息，支持在这里倍速审片、按时间轴检索与无损快剪。
          </div>
        </Card>
      ) : viewMode === 'grid' ? (
        <div
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
          data-testid="asset-grid"
        >
          {assets.map(asset => {
            const thumbSrc = asset.thumb_url
              ? `${mediaBaseUrl}${asset.thumb_url.replace(/^\//, '')}`
              : ''
            const checked = selectedSet.has(asset.id)
            return (
              <Card
                key={asset.id}
                data-testid={`asset-card-${asset.id}`}
                className="group overflow-hidden transition-colors hover:border-primary/40"
              >
                <div className="relative aspect-video bg-muted">
                  {thumbSrc ? (
                    <img
                      src={thumbSrc}
                      alt={asset.title || asset.anchor_name}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-muted-foreground">
                      <Film className="h-8 w-8 opacity-40" />
                    </div>
                  )}

                  <button
                    type="button"
                    aria-label={`打开预览 ${asset.title || asset.anchor_name}`}
                    onClick={() => onSelectAsset(asset)}
                    className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition-all group-hover:bg-black/30 group-hover:opacity-100"
                  >
                    <span className="flex h-10 w-10 items-center justify-center rounded-full bg-background/90 text-foreground shadow">
                      <Play className="h-4 w-4 fill-current" />
                    </span>
                  </button>

                  <div className="absolute top-2 left-2 flex items-center gap-1.5">
                    <div className="rounded bg-background/90 p-1 shadow-xs">
                      <Checkbox
                        checked={checked}
                        aria-label={`选择 ${asset.title || asset.anchor_name}`}
                        onCheckedChange={val => toggleSelect(asset.id, Boolean(val))}
                      />
                    </div>
                  </div>

                  <div className="absolute top-2 right-2 flex items-center gap-1">
                    <Badge
                      variant="secondary"
                      className="h-5 bg-black/75 px-1.5 font-mono text-[10px] text-white"
                    >
                      {asset.container.toUpperCase()}
                      {asset.codec ? ` · ${asset.codec.toUpperCase()}` : ''}
                    </Badge>
                  </div>

                  <div className="absolute right-2 bottom-2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-white">
                    {formatDurationSec(asset.duration_sec)}
                  </div>

                  {asset.status === 'processing' && (
                    <div className="absolute inset-x-0 bottom-0 bg-black/80 px-2.5 py-1.5 text-white">
                      <div className="mb-1 flex items-center justify-between text-[11px]">
                        <span>无损转 MP4 中...</span>
                        <span className="font-mono">{asset.post_progress}%</span>
                      </div>
                      <Progress value={asset.post_progress} className="h-1" />
                    </div>
                  )}
                </div>

                <div className="space-y-1.5 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectAsset(asset)}
                      className="min-w-0 flex-1 truncate text-left text-sm font-medium hover:text-primary"
                    >
                      {asset.title || asset.anchor_name}
                    </button>
                    <button
                      type="button"
                      aria-label={asset.starred ? '取消标星' : '标星'}
                      onClick={() => void toggleQuickStar(asset)}
                      className="shrink-0 text-muted-foreground hover:text-amber-500"
                    >
                      <Star
                        className={cn('h-4 w-4', asset.starred && 'fill-amber-400 text-amber-500')}
                      />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="truncate">
                      {asset.platform || '直播'} · {asset.anchor_name}
                    </span>
                    <span className="font-mono tabular-nums">{formatBytes(asset.size_bytes)}</span>
                  </div>

                  {asset.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {asset.tags.slice(0, 3).map(tag => (
                        <Badge key={tag} variant="outline" className="h-4 px-1.5 text-[10px]">
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              </Card>
            )
          })}
        </div>
      ) : (
        <Card className="divide-y overflow-hidden" data-testid="asset-table">
          {assets.map(asset => (
            <div
              key={asset.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-muted/30"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <Checkbox
                  checked={selectedSet.has(asset.id)}
                  onCheckedChange={val => toggleSelect(asset.id, Boolean(val))}
                />
                <button
                  type="button"
                  onClick={() => onSelectAsset(asset)}
                  className="min-w-0 flex-1 truncate text-left font-medium hover:text-primary"
                >
                  {asset.title || asset.anchor_name}
                </button>
              </div>
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                  {asset.container.toUpperCase()}
                </Badge>
                <span className="font-mono tabular-nums">
                  {formatDurationSec(asset.duration_sec)}
                </span>
                <span className="font-mono tabular-nums">{formatBytes(asset.size_bytes)}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => onSelectAsset(asset)}
                >
                  查看
                </Button>
              </div>
            </div>
          ))}
        </Card>
      )}

      <AlertDialog open={batchDeleteOpen} onOpenChange={setBatchDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除选中的 {selectedIds.length} 项素材？</AlertDialogTitle>
            <AlertDialogDescription>
              对应录像文件将被移至系统回收站，正在写入或转封装中的素材会自动跳过。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleBatchDelete()}>
              确认移至回收站
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
