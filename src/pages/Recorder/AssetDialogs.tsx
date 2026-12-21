import { FileVideo, Folder, FolderPlus, HardDrive, Loader2 } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { AssetDirectoryInfo, MediaAsset } from 'shared/electron-api'
import { Button } from '@/components/ui/button'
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
import { ScrollArea } from '@/components/ui/scroll-area'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  buildFolderPickerNodes,
  directoryDiskTone,
  formatBytes,
  formatDirectoryFreeSpace,
  selectConvertibleAssets,
} from './recorderModel'

interface TextPromptDialogProps {
  open: boolean
  title: string
  description?: string
  label: string
  defaultValue: string
  placeholder?: string
  suffixBadge?: string
  confirmText?: string
  busy?: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (value: string) => Promise<void> | void
}

export function TextPromptDialog({
  open,
  title,
  description,
  label,
  defaultValue,
  placeholder,
  suffixBadge,
  confirmText = '确定',
  busy = false,
  onOpenChange,
  onSubmit,
}: TextPromptDialogProps) {
  const [value, setValue] = useState(defaultValue)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setValue(defaultValue)
      const frame = window.requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
      return () => window.cancelAnimationFrame(frame)
    }
  }, [open, defaultValue])

  const trimmed = value.trim()

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!trimmed || busy) return
    await onSubmit(trimmed)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="asset-text-dialog">
        <form onSubmit={e => void handleSubmit(e)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>

          <div className="space-y-1.5">
            <Label htmlFor="asset-text-dialog-input" className="text-xs">
              {label}
            </Label>
            <div className="flex items-center gap-2">
              <Input
                ref={inputRef}
                id="asset-text-dialog-input"
                autoFocus
                value={value}
                onChange={e => setValue(e.target.value)}
                placeholder={placeholder}
                data-testid="asset-text-dialog-input"
              />
              {suffixBadge && (
                <span className="shrink-0 rounded border bg-muted px-2 py-1.5 font-mono text-xs text-muted-foreground">
                  {suffixBadge}
                </span>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              disabled={busy || !trimmed}
              data-testid="asset-text-dialog-confirm"
            >
              {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {confirmText}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

interface MoveAssetsDialogProps {
  open: boolean
  assetCount: number
  directories: AssetDirectoryInfo[]
  currentFolderPath?: string
  onOpenChange: (open: boolean) => void
  onConfirm: (targetDir: string) => Promise<void>
  onCreateSubfolder: (parentPath: string, name: string) => Promise<string | null>
}

export function MoveAssetsDialog({
  open,
  assetCount,
  directories,
  currentFolderPath,
  onOpenChange,
  onConfirm,
  onCreateSubfolder,
}: MoveAssetsDialogProps) {
  const nodes = useMemo(() => buildFolderPickerNodes(directories), [directories])
  const [selectedPath, setSelectedPath] = useState('')
  const [newFolderName, setNewFolderName] = useState('')
  const [creating, setCreating] = useState(false)
  const [moving, setMoving] = useState(false)

  useEffect(() => {
    if (!open) return
    const fallback = nodes.find(n => n.path !== currentFolderPath)?.path ?? nodes[0]?.path ?? ''
    setSelectedPath(fallback)
    setNewFolderName('')
  }, [open, nodes, currentFolderPath])

  const handleCreateInside = async () => {
    const cleaned = newFolderName.trim()
    if (!selectedPath || !cleaned || creating) return
    setCreating(true)
    try {
      const createdPath = await onCreateSubfolder(selectedPath, cleaned)
      if (createdPath) {
        setSelectedPath(createdPath)
        setNewFolderName('')
      }
    } finally {
      setCreating(false)
    }
  }

  const handleMove = async () => {
    if (!selectedPath || moving) return
    setMoving(true)
    try {
      await onConfirm(selectedPath)
    } finally {
      setMoving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="move-assets-dialog">
        <DialogHeader>
          <DialogTitle>移动 {assetCount} 项素材到目标文件夹</DialogTitle>
          <DialogDescription>
            支持同盘即时迁移或跨磁盘原子复制迁移，已存在的同名文件会自动编号避免覆盖。
          </DialogDescription>
        </DialogHeader>

        {nodes.length === 0 ? (
          <div className="rounded-md border px-4 py-6 text-center text-xs text-muted-foreground">
            当前没有可用的在线素材目录。
          </div>
        ) : (
          <div className="space-y-3">
            <ScrollArea className="h-60 rounded-md border p-2">
              <div className="space-y-1">
                {nodes.map(node => {
                  const selected = selectedPath === node.path
                  const isCurrent = currentFolderPath === node.path
                  return (
                    <button
                      key={node.path}
                      type="button"
                      onClick={() => setSelectedPath(node.path)}
                      style={{ paddingLeft: `${10 + node.depth * 16}px` }}
                      data-testid={`move-target-${node.label}`}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-md py-1.5 pr-2.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        selected
                          ? 'bg-primary text-primary-foreground'
                          : 'hover:bg-muted text-foreground',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        {node.isRoot ? (
                          <HardDrive className="h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <Folder className="h-3.5 w-3.5 shrink-0" />
                        )}
                        <span className="truncate font-medium">{node.label}</span>
                        {node.isRoot && node.isRecordingRoot && (
                          <span
                            className={cn(
                              'shrink-0 text-xs',
                              selected ? 'text-primary-foreground/80' : 'text-muted-foreground',
                            )}
                          >
                            录制目录
                          </span>
                        )}
                        {isCurrent && (
                          <span
                            className={cn(
                              'shrink-0 text-xs',
                              selected ? 'text-primary-foreground/80' : 'text-muted-foreground',
                            )}
                          >
                            (当前)
                          </span>
                        )}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {node.isRoot && (
                          <span
                            className={cn(
                              'text-xs',
                              selected
                                ? 'text-primary-foreground/80'
                                : directoryDiskTone(node.diskState) === 'critical'
                                  ? 'text-red-600 dark:text-red-400'
                                  : directoryDiskTone(node.diskState) === 'low'
                                    ? 'text-amber-700 dark:text-amber-300'
                                    : 'text-muted-foreground',
                            )}
                          >
                            {formatDirectoryFreeSpace({
                              accessible: true,
                              disk_free_bytes: node.diskFreeBytes,
                              disk_state: node.diskState,
                            })}
                          </span>
                        )}
                        <span
                          className={cn(
                            'font-mono text-xs tabular-nums',
                            selected ? 'text-primary-foreground/80' : 'text-muted-foreground',
                          )}
                        >
                          {node.assetCount}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            </ScrollArea>

            <div className="flex items-center gap-2">
              <Input
                value={newFolderName}
                onChange={e => setNewFolderName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && selectedPath && newFolderName.trim() && !creating) {
                    e.preventDefault()
                    void handleCreateInside()
                  }
                }}
                placeholder="在选中目录下新建子文件夹..."
                className="h-8 text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0 px-2.5 text-xs"
                disabled={!selectedPath || !newFolderName.trim() || creating}
                onClick={() => void handleCreateInside()}
              >
                {creating ? (
                  <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FolderPlus className="mr-1 h-3.5 w-3.5" />
                )}
                新建
              </Button>
            </div>
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={moving}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            disabled={!selectedPath || moving || nodes.length === 0}
            onClick={() => void handleMove()}
            data-testid="move-assets-confirm-btn"
          >
            {moving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            确认移动
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface RemuxOptionsPopoverProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  assets: MediaAsset[]
  queuedRemuxIds?: ReadonlySet<string>
  defaultDeleteRaw: boolean
  defaultReencodeH264?: boolean
  busy?: boolean
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  onConfirm: (options: {
    ids: string[]
    deleteRaw: boolean
    reencodeH264: boolean
  }) => Promise<boolean | undefined> | Promise<void>
  children: ReactNode
}

export function RemuxOptionsPopover({
  open: controlledOpen,
  onOpenChange,
  assets,
  queuedRemuxIds,
  defaultDeleteRaw,
  defaultReencodeH264 = false,
  busy = false,
  side = 'bottom',
  align = 'end',
  onConfirm,
  children,
}: RemuxOptionsPopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const [deleteRaw, setDeleteRaw] = useState(defaultDeleteRaw)
  const [reencodeH264, setReencodeH264] = useState(defaultReencodeH264)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) return
    setDeleteRaw(defaultDeleteRaw)
    setReencodeH264(defaultReencodeH264)
  }, [open, defaultDeleteRaw, defaultReencodeH264])

  const eligible = useMemo(
    () => selectConvertibleAssets(assets, reencodeH264, queuedRemuxIds),
    [assets, reencodeH264, queuedRemuxIds],
  )
  const skippedCount = Math.max(0, assets.length - eligible.length)
  const eligibleBytes = useMemo(
    () => eligible.reduce((sum, item) => sum + (item.size_bytes || 0), 0),
    [eligible],
  )
  const isBusy = busy || submitting

  const handleConfirm = async () => {
    if (isBusy || eligible.length === 0) return
    setSubmitting(true)
    try {
      const ok = await onConfirm({
        ids: eligible.map(item => item.id),
        deleteRaw,
        reencodeH264,
      })
      if (ok !== false) {
        setOpen(false)
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        className="w-72 space-y-3 p-3.5"
        data-testid="remux-options-popover"
      >
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">
              {assets.length > 1 ? '批量转为 MP4' : '转为 MP4'}
            </span>
            {eligible.length > 0 && (
              <span className="font-mono text-muted-foreground tabular-nums">
                {eligible.length} 项 · {formatBytes(eligibleBytes)}
              </span>
            )}
          </div>
          {eligible.length === 0 ? (
            <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-300">
              当前所选素材暂不可{reencodeH264 ? '转码' : '无损封装'}
              {!reencodeH264 && '，可开启下方 H.264 兼容重试'}
            </p>
          ) : skippedCount > 0 ? (
            <p className="text-xs text-muted-foreground">
              已自动跳过 {skippedCount} 项不可转换素材
            </p>
          ) : null}
        </div>

        <div className="space-y-2.5 border-t pt-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-0.5">
              <Label htmlFor="remux-delete-raw-switch" className="text-xs font-medium">
                校验后删除原文件
              </Label>
              <p className="text-xs leading-relaxed text-muted-foreground">
                新 MP4 检测通过后才清理原文件
              </p>
            </div>
            <Switch
              id="remux-delete-raw-switch"
              checked={deleteRaw}
              disabled={isBusy}
              onCheckedChange={setDeleteRaw}
            />
          </div>

          <div className="flex items-start justify-between gap-3 border-t pt-2.5">
            <div className="space-y-0.5">
              <Label htmlFor="remux-reencode-h264-switch" className="text-xs font-medium">
                转码为 H.264 兼容
              </Label>
              <p className="text-xs leading-relaxed text-muted-foreground">
                默认无损秒转；剪辑软件打不开时再开
              </p>
            </div>
            <Switch
              id="remux-reencode-h264-switch"
              checked={reencodeH264}
              disabled={isBusy}
              onCheckedChange={setReencodeH264}
            />
          </div>
        </div>

        <div className="flex items-center justify-end gap-1.5 border-t pt-2.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={isBusy}
            onClick={() => setOpen(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 px-3 text-xs"
            disabled={isBusy || eligible.length === 0}
            onClick={() => void handleConfirm()}
            data-testid="remux-popover-confirm"
          >
            {isBusy ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <FileVideo className="mr-1.5 h-3.5 w-3.5" />
            )}
            开始转换
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
