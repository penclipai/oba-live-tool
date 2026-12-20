import {
  Copy,
  Download,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { type DragEvent, useMemo, useState } from 'react'
import type { AssetDirectoryInfo, LanPeerPublic, LanRemoteAsset } from 'shared/electron-api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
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
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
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
import { panelClass, StatusDot } from './recorderUi'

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

const hoverRevealClass =
  'opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100'

const posterActionClass =
  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-zinc-950/55 text-white transition-[opacity,background-color] hover:bg-zinc-950/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white'

const selectionActionClass =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:pointer-events-none disabled:opacity-40'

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
  const [deleteIds, setDeleteIds] = useState<string[]>([])
  const [deleting, setDeleting] = useState(false)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const copyableSelected = selectedIds.filter(id => {
    const asset = assets.find(item => item.id === id)
    return asset && asset.status !== 'writing'
  })
  const selectionActive = selectedIds.length > 0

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

  const openDelete = (asset: LanRemoteAsset, ids: string[] = [asset.id]) => {
    setDeleteIds(ids)
    setDeleteTarget(asset)
  }

  const toggleSelect = (assetId: string, checked: boolean) => {
    setSelectedIds(current =>
      checked
        ? [...current.filter(id => id !== assetId), assetId]
        : current.filter(id => id !== assetId),
    )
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

  const renderManageMenu = (asset: LanRemoteAsset) => (
    <>
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-xs hover:bg-accent"
        onClick={() => {
          setOpenMenuId(null)
          openEdit(asset)
        }}
      >
        <Pencil className="h-3.5 w-3.5 shrink-0" />
        编辑
      </button>
      <button
        type="button"
        disabled={asset.status === 'writing'}
        className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-xs text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-45"
        onClick={() => {
          setOpenMenuId(null)
          openDelete(asset)
        }}
      >
        <Trash2 className="h-3.5 w-3.5 shrink-0" />
        删除
      </button>
    </>
  )

  return (
    <div
      className={cn(panelClass, 'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden')}
      data-testid="lan-remote-library"
    >
      <div className="flex items-center gap-2 border-b px-3 py-2 text-sm">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate font-medium">{peer.deviceName}</span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            <StatusDot tone={canManage ? 'live' : 'idle'} />
            {canManage ? '可管理' : '只读'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="outline" size="sm" className="shadow-none" onClick={onRefresh}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            刷新
          </Button>
          <Button variant="secondary" size="sm" onClick={onBack}>
            返回本机
          </Button>
        </div>
      </div>

      <div
        className={cn(
          'min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 scrollbar-quiet',
          selectionActive && 'pb-16',
        )}
      >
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
                const title = asset.title || asset.anchor_name || asset.id
                const formatLabel = (asset.container || asset.media_ext || '').toUpperCase()
                return (
                  <ContextMenu key={asset.id}>
                    <ContextMenuTrigger asChild>
                      <li
                        className="group min-w-0"
                        data-testid={`lan-asset-${asset.id}`}
                        draggable={!writing}
                        onDragStart={event => handleDragStart(event, asset)}
                        onDragEnd={() => onDragEnd?.()}
                      >
                        <div
                          className={cn(
                            'relative aspect-[9/16] overflow-hidden rounded-lg bg-muted ring-1 ring-foreground/10 transition-shadow duration-150 motion-reduce:transition-none',
                            checked
                              ? 'ring-2 ring-primary ring-offset-2 ring-offset-card'
                              : 'group-hover:ring-foreground/25 group-focus-within:ring-2 group-focus-within:ring-ring/70',
                          )}
                        >
                          <AssetPoster
                            src={asset.thumb_url}
                            alt={title}
                            width={asset.width}
                            height={asset.height}
                            audio={ASSET_AUDIO_CONTAINERS.includes(
                              (asset.container || '').toLowerCase(),
                            )}
                          />
                          <button
                            type="button"
                            aria-label={`预览 ${title}`}
                            onClick={() => setPreview(asset)}
                            className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/0 opacity-0 transition-all group-hover:bg-black/25 group-hover:opacity-100 group-focus-within:opacity-100"
                          >
                            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-background/90 shadow">
                              <Play className="h-4 w-4 translate-x-px fill-current" />
                            </span>
                          </button>
                          <div
                            className={cn(
                              'absolute top-2 left-2 flex',
                              checked || selectionActive ? 'opacity-100' : hoverRevealClass,
                            )}
                          >
                            <Checkbox
                              checked={checked}
                              aria-label={`选择 ${title}`}
                              className="h-[18px] w-[18px] rounded-[5px] border-white/90 bg-zinc-950/40 text-white focus-visible:ring-2 focus-visible:ring-white data-[state=checked]:border-white"
                              onCheckedChange={value => toggleSelect(asset.id, Boolean(value))}
                            />
                          </div>
                          <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
                            {canManage ? (
                              <button
                                type="button"
                                aria-label={asset.starred ? '取消标星' : '标星'}
                                aria-pressed={asset.starred}
                                onClick={() =>
                                  void onUpdateMetadata?.(asset.id, { starred: !asset.starred })
                                }
                                className={cn(
                                  posterActionClass,
                                  asset.starred
                                    ? 'text-amber-400'
                                    : cn('text-white', hoverRevealClass),
                                )}
                              >
                                <Star
                                  className={cn('h-3.5 w-3.5', asset.starred && 'fill-current')}
                                />
                              </button>
                            ) : (
                              asset.starred && (
                                <Star className="mr-0.5 h-3.5 w-3.5 fill-amber-400 text-amber-400" />
                              )
                            )}
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <button
                                  type="button"
                                  aria-label="复制到本机"
                                  disabled={writing}
                                  onClick={() => openCopy([asset.id])}
                                  className={cn(
                                    posterActionClass,
                                    hoverRevealClass,
                                    'disabled:pointer-events-none disabled:opacity-40',
                                  )}
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </button>
                              </TooltipTrigger>
                              <TooltipContent>
                                {writing ? '素材仍在录制写入中，暂不可复制' : '复制到本机'}
                              </TooltipContent>
                            </Tooltip>
                            {canManage && (
                              <Popover
                                open={openMenuId === asset.id}
                                onOpenChange={open => setOpenMenuId(open ? asset.id : null)}
                              >
                                <PopoverTrigger asChild>
                                  <button
                                    type="button"
                                    aria-label={`更多操作 ${title}`}
                                    data-testid={`lan-asset-menu-${asset.id}`}
                                    className={cn(
                                      posterActionClass,
                                      hoverRevealClass,
                                      'data-[state=open]:bg-zinc-950/80 data-[state=open]:opacity-100',
                                    )}
                                  >
                                    <MoreHorizontal className="h-4 w-4" />
                                  </button>
                                </PopoverTrigger>
                                <PopoverContent align="end" className="w-36 p-1">
                                  {renderManageMenu(asset)}
                                </PopoverContent>
                              </Popover>
                            )}
                          </div>
                          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-start gap-1 px-2 pb-1.5">
                            {writing && (
                              <Badge className="h-5 bg-emerald-600 px-1.5 text-xs text-white">
                                录制中
                              </Badge>
                            )}
                            <div className="flex w-full items-end justify-between gap-1.5 font-mono text-xs leading-4 text-white">
                              <span className="truncate text-white/80">
                                {formatBytes(asset.size_bytes)}
                                {formatLabel ? ` · ${formatLabel}` : ''}
                              </span>
                              <span className="shrink-0 tabular-nums">
                                {formatDurationSec(asset.duration_sec)}
                              </span>
                            </div>
                          </div>
                        </div>
                        <div className="mt-1.5 truncate px-0.5 text-xs font-medium">{title}</div>
                        <div className="truncate px-0.5 text-xs text-muted-foreground">
                          {[asset.platform, ...(asset.tags ?? [])].filter(Boolean).join(' · ')}
                        </div>
                      </li>
                    </ContextMenuTrigger>
                    <ContextMenuContent className="w-40">
                      <ContextMenuItem disabled={writing} onClick={() => openCopy([asset.id])}>
                        <Download className="mr-2 h-3.5 w-3.5" />
                        复制到本机
                      </ContextMenuItem>
                      {canManage && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuItem onClick={() => openEdit(asset)}>
                            <Pencil className="mr-2 h-3.5 w-3.5" />
                            编辑
                          </ContextMenuItem>
                          <ContextMenuItem
                            disabled={writing}
                            className="text-destructive focus:text-destructive"
                            onClick={() => openDelete(asset)}
                          >
                            <Trash2 className="mr-2 h-3.5 w-3.5" />
                            删除
                          </ContextMenuItem>
                        </>
                      )}
                    </ContextMenuContent>
                  </ContextMenu>
                )
              })}
            </ul>
          </TooltipProvider>
        )}
      </div>

      {selectionActive && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-2">
          <div
            role="toolbar"
            aria-label="远程素材批量操作"
            data-testid="lan-remote-selection-bar"
            className="fade-in slide-in-from-bottom-2 pointer-events-auto flex max-w-full animate-in items-center gap-0.5 rounded-xl border border-white/10 bg-zinc-900 p-1 text-zinc-100 shadow-black/25 shadow-xl duration-150 motion-reduce:animate-none"
          >
            <div className="flex items-center gap-2 px-2.5 text-xs">
              <span className="whitespace-nowrap font-medium">已选 {selectedIds.length} 项</span>
            </div>
            <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden="true" />
            <button
              type="button"
              className={selectionActionClass}
              disabled={copyableSelected.length === 0}
              aria-label="复制到本机"
              onClick={() => openCopy(copyableSelected)}
            >
              <Copy className="h-3.5 w-3.5" />
              <span>复制到本机</span>
            </button>
            {canManage && (
              <button
                type="button"
                className={selectionActionClass}
                aria-label="删除"
                onClick={() => {
                  const first = assets.find(
                    item => selectedSet.has(item.id) && item.status !== 'writing',
                  )
                  if (!first) return
                  openDelete(
                    first,
                    selectedIds.filter(
                      id => assets.find(item => item.id === id)?.status !== 'writing',
                    ),
                  )
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除</span>
              </button>
            )}
            <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden="true" />
            <button
              type="button"
              className={cn(selectionActionClass, 'w-8 px-0 text-zinc-400')}
              aria-label="清空选择"
              onClick={() => setSelectedIds([])}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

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
                  onClick={() => openDelete(preview)}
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

      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={open => {
          if (!open) {
            setDeleteTarget(null)
            setDeleteIds([])
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除远程素材？</DialogTitle>
            <DialogDescription>
              {deleteIds.length > 1
                ? `将从对方素材库删除已选的 ${deleteIds.length} 项素材，此操作不可从本机撤销。`
                : `将从对方素材库删除「${deleteTarget?.title || deleteTarget?.anchor_name}」，此操作不可从本机撤销。`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setDeleteTarget(null)
                setDeleteIds([])
              }}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={async () => {
                if (!deleteTarget || !onDelete) return
                const ids = deleteIds.length > 0 ? deleteIds : [deleteTarget.id]
                setDeleting(true)
                try {
                  for (const id of ids) await onDelete(id)
                  setDeleteTarget(null)
                  setDeleteIds([])
                  setPreview(null)
                  setSelectedIds(current => current.filter(id => !ids.includes(id)))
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
