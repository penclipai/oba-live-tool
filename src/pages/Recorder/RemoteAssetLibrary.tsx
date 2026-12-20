import { Copy, Pencil, Play, RefreshCw, Star, Trash2 } from 'lucide-react'
import { type DragEvent, useMemo, useState } from 'react'
import type { AssetDirectoryInfo, LanPeerPublic, LanRemoteAsset } from 'shared/electron-api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { AssetPoster } from './AssetPoster'
import { formatBytes, formatDurationSec } from './recorderModel'
import { panelClass } from './recorderUi'

interface RemoteAssetLibraryProps {
  peer: LanPeerPublic
  assets: LanRemoteAsset[]
  loading: boolean
  error?: string
  canManage?: boolean
  localDirectories: AssetDirectoryInfo[]
  defaultDirectoryId: string
  onRefresh: () => void
  onBack: () => void
  onCopy: (assetIds: string[], targetDirectoryId: string) => Promise<void>
  onUpdateMetadata?: (
    assetId: string,
    patch: { title?: string; starred?: boolean; tags?: string[]; note?: string },
  ) => Promise<void>
  onDelete?: (assetId: string) => Promise<void>
  onDragStart?: (assetIds: string[]) => void
  onDragEnd?: () => void
}

const ASSET_AUDIO_CONTAINERS = ['mp3', 'm4a']

export function RemoteAssetLibrary({
  peer,
  assets,
  loading,
  error,
  canManage = false,
  localDirectories,
  defaultDirectoryId,
  onRefresh,
  onBack,
  onCopy,
  onUpdateMetadata,
  onDelete,
  onDragStart,
  onDragEnd,
}: RemoteAssetLibraryProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [preview, setPreview] = useState<LanRemoteAsset | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)
  const [copyIds, setCopyIds] = useState<string[]>([])
  const [targetDirectoryId, setTargetDirectoryId] = useState(defaultDirectoryId)
  const [copying, setCopying] = useState(false)
  const [editTarget, setEditTarget] = useState<LanRemoteAsset | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editTags, setEditTags] = useState('')
  const [editNote, setEditNote] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<LanRemoteAsset | null>(null)
  const [deleting, setDeleting] = useState(false)

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const copyableSelected = selectedIds.filter(id => {
    const asset = assets.find(item => item.id === id)
    return asset && asset.status !== 'writing'
  })

  const openCopy = (ids: string[]) => {
    setCopyIds(ids)
    setTargetDirectoryId(defaultDirectoryId || localDirectories[0]?.id || 'default')
    setCopyOpen(true)
  }

  const submitCopy = async () => {
    setCopying(true)
    try {
      await onCopy(copyIds, targetDirectoryId)
      setCopyOpen(false)
      setSelectedIds([])
    } finally {
      setCopying(false)
    }
  }

  const openEdit = (asset: LanRemoteAsset) => {
    setEditTarget(asset)
    setEditTitle(asset.title || '')
    setEditTags((asset.tags ?? []).join(', '))
    setEditNote(asset.note || '')
  }

  const submitEdit = async () => {
    if (!editTarget || !onUpdateMetadata) return
    setSavingEdit(true)
    try {
      await onUpdateMetadata(editTarget.id, {
        title: editTitle,
        tags: editTags
          .split(/[,，]/)
          .map(item => item.trim())
          .filter(Boolean),
        note: editNote,
      })
      setEditTarget(null)
      setPreview(current =>
        current && current.id === editTarget.id
          ? {
              ...current,
              title: editTitle,
              tags: editTags
                .split(/[,，]/)
                .map(item => item.trim())
                .filter(Boolean),
              note: editNote,
            }
          : current,
      )
    } finally {
      setSavingEdit(false)
    }
  }

  const handleDragStart = (event: DragEvent<HTMLElement>, asset: LanRemoteAsset) => {
    if (asset.status === 'writing') {
      event.preventDefault()
      return
    }
    const ids = selectedSet.has(asset.id) ? selectedIds : [asset.id]
    onDragStart?.(ids)
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData('application/x-oba-remote-asset-ids', JSON.stringify(ids))
    event.dataTransfer.setData('text/plain', asset.title || asset.anchor_name || asset.id)
  }

  return (
    <div
      className={cn(panelClass, 'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden')}
      data-testid="lan-remote-library"
    >
      <div className="flex flex-wrap items-center gap-2 border-b bg-sky-500/10 px-3 py-2 text-sm">
        <div className="min-w-0 flex-1 font-medium">
          局域网设备 · {peer.deviceName}（{canManage ? '可管理（已授权编辑/删除）' : '只读浏览'}）
        </div>
        <Button variant="outline" size="sm" className="shadow-none" onClick={onRefresh}>
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
          刷新
        </Button>
        <Button variant="secondary" size="sm" onClick={onBack}>
          返回本机
        </Button>
      </div>

      {selectedIds.length > 0 && (
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <span className="text-xs text-muted-foreground">已选 {selectedIds.length} 项</span>
          <Button
            size="sm"
            disabled={copyableSelected.length === 0}
            onClick={() => openCopy(copyableSelected)}
          >
            <Copy className="mr-1.5 h-3.5 w-3.5" />
            复制所选到本机
          </Button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {loading ? (
          <div className="py-16 text-center text-sm text-muted-foreground">
            正在读取远程素材库...
          </div>
        ) : error ? (
          <div className="py-16 text-center text-sm text-destructive">{error}</div>
        ) : assets.length === 0 ? (
          <div className="py-16 text-center text-sm text-muted-foreground">该设备暂无素材</div>
        ) : (
          <TooltipProvider delayDuration={300}>
            <ul
              aria-label="远程素材网格"
              className="grid gap-x-3 gap-y-4"
              style={{
                gridTemplateColumns:
                  'repeat(auto-fill, minmax(min(calc(50% - 0.375rem), 104px), 1fr))',
              }}
              data-testid="lan-remote-grid"
            >
              {assets.map(asset => {
                const checked = selectedSet.has(asset.id)
                const writing = asset.status === 'writing'
                return (
                  <li
                    key={asset.id}
                    className="group min-w-0"
                    data-testid={`lan-asset-${asset.id}`}
                    draggable={!writing}
                    onDragStart={event => handleDragStart(event, asset)}
                    onDragEnd={() => onDragEnd?.()}
                  >
                    <div className="relative aspect-[9/16] overflow-hidden rounded-lg bg-muted ring-1 ring-foreground/10">
                      <AssetPoster
                        src={asset.thumb_url}
                        alt={asset.title || asset.anchor_name}
                        width={asset.width}
                        height={asset.height}
                        audio={ASSET_AUDIO_CONTAINERS.includes(
                          (asset.container || '').toLowerCase(),
                        )}
                      />
                      <button
                        type="button"
                        aria-label={`预览 ${asset.title || asset.anchor_name}`}
                        onClick={() => setPreview(asset)}
                        className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/0 opacity-0 transition-all group-hover:bg-black/25 group-hover:opacity-100"
                      >
                        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-background/90 shadow">
                          <Play className="h-4 w-4 translate-x-px fill-current" />
                        </span>
                      </button>
                      <div className="absolute top-2 left-2">
                        <Checkbox
                          checked={checked}
                          aria-label={`选择 ${asset.title || asset.anchor_name}`}
                          onCheckedChange={value => {
                            setSelectedIds(current =>
                              value
                                ? [...current, asset.id]
                                : current.filter(id => id !== asset.id),
                            )
                          }}
                        />
                      </div>
                      {canManage ? (
                        <button
                          type="button"
                          aria-label={asset.starred ? '取消标星' : '标星'}
                          className="absolute top-2 right-2"
                          onClick={() =>
                            void onUpdateMetadata?.(asset.id, { starred: !asset.starred })
                          }
                        >
                          <Star
                            className={cn(
                              'h-3.5 w-3.5',
                              asset.starred ? 'fill-amber-400 text-amber-400' : 'text-white/80',
                            )}
                          />
                        </button>
                      ) : (
                        asset.starred && (
                          <Star className="absolute top-2 right-2 h-3.5 w-3.5 fill-amber-400 text-amber-400" />
                        )
                      )}
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-start gap-1 px-2 pb-1.5">
                        {writing && (
                          <Badge className="h-5 bg-emerald-600 px-1.5 text-xs text-white">
                            录制中
                          </Badge>
                        )}
                        <div className="flex w-full items-end justify-between gap-1.5 font-mono text-xs text-white">
                          <span>{formatBytes(asset.size_bytes)}</span>
                          <span>{formatDurationSec(asset.duration_sec)}</span>
                        </div>
                      </div>
                    </div>
                    <div className="mt-1.5 truncate text-xs font-medium">
                      {asset.title || asset.anchor_name || asset.id}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {[asset.platform, ...(asset.tags ?? [])].filter(Boolean).join(' · ')}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex">
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs shadow-none"
                              disabled={writing}
                              onClick={() => openCopy([asset.id])}
                            >
                              复制到本机
                            </Button>
                          </span>
                        </TooltipTrigger>
                        {writing && <TooltipContent>素材仍在录制写入中，暂不可复制</TooltipContent>}
                      </Tooltip>
                      {canManage && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            onClick={() => openEdit(asset)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-destructive"
                            disabled={writing}
                            onClick={() => setDeleteTarget(asset)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          </TooltipProvider>
        )}
      </div>

      <Dialog open={Boolean(preview)} onOpenChange={open => !open && setPreview(null)}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{preview?.title || preview?.anchor_name || '远程预览'}</DialogTitle>
            <DialogDescription>
              {preview?.status === 'writing'
                ? '正在预览对方设备上的录制画面。'
                : canManage
                  ? '可管理远程素材，支持编辑与删除。'
                  : '只读预览远程素材。'}
            </DialogDescription>
          </DialogHeader>
          {preview && (
            <video
              key={preview.id}
              className="max-h-[70vh] w-full rounded-lg bg-black"
              controls
              autoPlay
              src={preview.status === 'writing' ? preview.preview_url : preview.media_url}
            >
              <track kind="captions" />
            </video>
          )}
          {preview && canManage && (
            <div className="space-y-1 text-sm text-muted-foreground">
              <div>标签：{(preview.tags ?? []).join('、') || '无'}</div>
              <div>备注：{preview.note || '无'}</div>
            </div>
          )}
          <DialogFooter>
            {canManage && preview && (
              <>
                <Button
                  variant="outline"
                  onClick={() => void onUpdateMetadata?.(preview.id, { starred: !preview.starred })}
                >
                  {preview.starred ? '取消标星' : '标星'}
                </Button>
                <Button variant="outline" onClick={() => openEdit(preview)}>
                  编辑
                </Button>
                <Button
                  variant="destructive"
                  disabled={preview.status === 'writing'}
                  onClick={() => setDeleteTarget(preview)}
                >
                  删除
                </Button>
              </>
            )}
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>
                    <Button
                      disabled={!preview || preview.status === 'writing'}
                      onClick={() => preview && openCopy([preview.id])}
                    >
                      复制到本机
                    </Button>
                  </span>
                </TooltipTrigger>
                {preview?.status === 'writing' && (
                  <TooltipContent>素材仍在录制写入中，暂不可复制</TooltipContent>
                )}
              </Tooltip>
            </TooltipProvider>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={copyOpen} onOpenChange={setCopyOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>复制到本机</DialogTitle>
            <DialogDescription>
              将所选远程素材拉取到本机素材库目录，支持中断后续传。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label>目标本机目录</Label>
            <Select value={targetDirectoryId} onValueChange={setTargetDirectoryId}>
              <SelectTrigger>
                <SelectValue placeholder="选择本机素材目录" />
              </SelectTrigger>
              <SelectContent>
                {localDirectories.map(dir => (
                  <SelectItem key={dir.id} value={dir.id}>
                    {dir.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCopyOpen(false)}>
              取消
            </Button>
            <Button disabled={copying || copyIds.length === 0} onClick={() => void submitCopy()}>
              开始复制
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(editTarget)} onOpenChange={open => !open && setEditTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑远程素材</DialogTitle>
            <DialogDescription>修改会立即写回对方素材库。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="lan-remote-title">标题</Label>
              <Input
                id="lan-remote-title"
                value={editTitle}
                onChange={event => setEditTitle(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lan-remote-tags">标签</Label>
              <Input
                id="lan-remote-tags"
                value={editTags}
                onChange={event => setEditTags(event.target.value)}
                placeholder="多个标签用逗号分隔"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lan-remote-note">备注</Label>
              <Textarea
                id="lan-remote-note"
                value={editNote}
                onChange={event => setEditNote(event.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditTarget(null)}>
              取消
            </Button>
            <Button disabled={savingEdit} onClick={() => void submitEdit()}>
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(deleteTarget)} onOpenChange={open => !open && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除远程素材？</DialogTitle>
            <DialogDescription>
              将从对方素材库删除「{deleteTarget?.title || deleteTarget?.anchor_name}
              」，此操作不可从本机撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={async () => {
                if (!deleteTarget || !onDelete) return
                setDeleting(true)
                try {
                  await onDelete(deleteTarget.id)
                  setDeleteTarget(null)
                  setPreview(null)
                  setSelectedIds(current => current.filter(id => id !== deleteTarget.id))
                } finally {
                  setDeleting(false)
                }
              }}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
