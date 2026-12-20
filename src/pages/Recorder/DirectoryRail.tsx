import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Library,
  MonitorSmartphone,
  MoreHorizontal,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Scissors,
  Star,
  Trash2,
} from 'lucide-react'
import { type DragEvent, useEffect, useState } from 'react'
import type {
  AssetDirectoryInfo,
  AssetSubfolderNode,
  LanPeerPublic,
  RecorderAssetFilter,
} from 'shared/electron-api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useRecorderStore } from '@/hooks/useRecorderStore'
import { cn } from '@/lib/utils'
import {
  canRemoveLibraryDirectory,
  directoryDiskTone,
  formatDirectoryDiskTooltip,
  formatDirectoryFreeSpace,
} from './recorderModel'

const railItemClass =
  'flex h-8 w-full items-center rounded-md text-[13px] leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
const railItemIdleClass = 'text-foreground/80 hover:bg-accent/70 hover:text-foreground'
const railItemActiveClass = 'bg-accent font-medium text-foreground'
const railItemDropClass = 'bg-primary/10 font-medium text-foreground ring-2 ring-inset ring-primary'

interface DirectoryRailProps {
  directories: AssetDirectoryInfo[]
  libraryTotalCount: number
  filter: RecorderAssetFilter
  scanning: boolean
  draggingCount?: number
  draggingRemoteCount?: number
  onSelectFilter: (next: RecorderAssetFilter) => void
  onAddDirectory: () => void
  onScan: (payload?: {
    directory_id?: string
    folder_path?: string
    prune_missing?: boolean
  }) => void
  onRenameDirectory: (dir: AssetDirectoryInfo) => void
  onRemoveDirectory: (dir: AssetDirectoryInfo) => void
  onSetRecordingDirectory: (dir: AssetDirectoryInfo) => void
  onOpenLocalDir: (path: string) => void
  onCreateSubfolder: (parentPath: string) => void
  onRenameSubfolder: (folder: AssetSubfolderNode) => void
  onDeleteSubfolder: (folder: AssetSubfolderNode) => void
  onPruneMissing: () => void
  onDropAssets?: (targetPath: string) => void
  onDropRemoteAssets?: (directoryId: string) => void
  onDropLocalAssetsToPeer?: (peer: LanPeerPublic) => void
  lanPeers?: LanPeerPublic[]
  selectedLanPeerId?: string | null
  onRefreshLanPeers?: () => void
  onAddManualLanPeer?: () => void
  onSelectLanPeer?: (peer: LanPeerPublic) => void
}

export function DirectoryRail({
  directories,
  libraryTotalCount,
  filter,
  scanning,
  draggingCount = 0,
  draggingRemoteCount = 0,
  onSelectFilter,
  onAddDirectory,
  onScan,
  onRenameDirectory,
  onRemoveDirectory,
  onSetRecordingDirectory,
  onOpenLocalDir,
  onCreateSubfolder,
  onRenameSubfolder,
  onDeleteSubfolder,
  onPruneMissing,
  onDropAssets,
  onDropRemoteAssets,
  onDropLocalAssetsToPeer,
  lanPeers = [],
  selectedLanPeerId = null,
  onRefreshLanPeers,
  onAddManualLanPeer,
  onSelectLanPeer,
}: DirectoryRailProps) {
  const collapsedDirs = useRecorderStore(state => state.collapsedDirs)
  const toggleExpand = useRecorderStore(state => state.toggleDirectoryCollapsed)
  const [menuKey, setMenuKey] = useState<string | null>(null)
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null)
  const [dropTargetPeerId, setDropTargetPeerId] = useState<string | null>(null)
  const draggingAny = draggingCount + draggingRemoteCount

  useEffect(() => {
    if (draggingAny === 0 && dropTargetPath !== null) {
      setDropTargetPath(null)
    }
    if (draggingCount === 0 && dropTargetPeerId !== null) {
      setDropTargetPeerId(null)
    }
  }, [draggingAny, draggingCount, dropTargetPath, dropTargetPeerId])

  const isRemoteDrag = (e: DragEvent<HTMLElement>) =>
    draggingRemoteCount > 0 || e.dataTransfer.types.includes('application/x-oba-remote-asset-ids')
  const isLocalDrag = (e: DragEvent<HTMLElement>) =>
    draggingCount > 0 || e.dataTransfer.types.includes('application/x-oba-asset-ids')

  const buildDropHandlers = (targetPath: string, accessible: boolean, directoryId?: string) => {
    if (!accessible) return {}
    return {
      onDragOver: (e: DragEvent<HTMLDivElement>) => {
        const remote = isRemoteDrag(e)
        const local = isLocalDrag(e)
        if (remote && onDropRemoteAssets && directoryId) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          if (dropTargetPath !== targetPath) setDropTargetPath(targetPath)
          return
        }
        if (!local || !onDropAssets) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (dropTargetPath !== targetPath) {
          setDropTargetPath(targetPath)
        }
      },
      onDragLeave: (e: DragEvent<HTMLDivElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDropTargetPath(prev => (prev === targetPath ? null : prev))
        }
      },
      onDrop: (e: DragEvent<HTMLDivElement>) => {
        const remote = isRemoteDrag(e)
        const local = isLocalDrag(e)
        if (remote && onDropRemoteAssets && directoryId) {
          e.preventDefault()
          setDropTargetPath(null)
          onDropRemoteAssets(directoryId)
          return
        }
        if (!local || !onDropAssets) return
        e.preventDefault()
        setDropTargetPath(null)
        onDropAssets(targetPath)
      },
    }
  }

  const totalMissing = directories.reduce((acc, dir) => acc + dir.missing_count, 0)
  const isAllView =
    !filter.directory_id &&
    !filter.folder_path &&
    !filter.starred &&
    !filter.source &&
    !filter.missing
  const isStarredView = filter.starred === true && !filter.directory_id && !filter.folder_path
  const isDerivedView = filter.source === 'derived' && !filter.directory_id && !filter.folder_path

  return (
    <Card
      className="flex max-h-[40dvh] w-full shrink-0 flex-col gap-2 overflow-hidden rounded-xl p-2 shadow-none md:h-full md:max-h-none md:w-56 lg:w-60"
      data-testid="asset-directory-rail"
    >
      <div className="space-y-0.5">
        <div className="px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">快速视图</div>
        <button
          type="button"
          onClick={() => onSelectFilter({ sort: filter.sort, q: filter.q })}
          aria-current={isAllView ? 'page' : undefined}
          data-testid="rail-view-all"
          className={cn(
            railItemClass,
            'justify-between px-2',
            isAllView ? railItemActiveClass : railItemIdleClass,
          )}
        >
          <span className="flex items-center gap-2">
            <Library className="h-4 w-4 text-muted-foreground" />
            全部素材
          </span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {libraryTotalCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            onSelectFilter({
              starred: true,
              sort: filter.sort,
              q: filter.q,
            })
          }
          aria-current={isStarredView ? 'page' : undefined}
          data-testid="rail-view-starred"
          className={cn(
            railItemClass,
            'justify-between px-2',
            isStarredView ? railItemActiveClass : railItemIdleClass,
          )}
        >
          <span className="flex items-center gap-2">
            <Star className="h-4 w-4 text-muted-foreground" />
            已标星
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            onSelectFilter({
              source: 'derived',
              sort: filter.sort,
              q: filter.q,
            })
          }
          aria-current={isDerivedView ? 'page' : undefined}
          data-testid="rail-view-derived"
          className={cn(
            railItemClass,
            'justify-between px-2',
            isDerivedView ? railItemActiveClass : railItemIdleClass,
          )}
        >
          <span className="flex items-center gap-2">
            <Scissors className="h-4 w-4 text-muted-foreground" />
            剪辑与合并
          </span>
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col border-t pt-2">
        <div className="mb-1 flex items-center justify-between pr-0.5 pl-2">
          <span className="text-xs font-medium text-muted-foreground">素材目录</span>
          <div className="flex items-center gap-0.5">
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-muted-foreground hover:text-foreground"
                    aria-label="添加素材库路径"
                    onClick={onAddDirectory}
                    data-testid="add-directory-btn"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>添加素材库路径</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-muted-foreground hover:text-foreground"
                    aria-label="刷新全部目录"
                    disabled={scanning}
                    onClick={() => onScan({ prune_missing: true })}
                    data-testid="scan-all-directories-btn"
                  >
                    <RefreshCw className={cn('h-3.5 w-3.5', scanning && 'animate-spin')} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>重新扫描全部目录并清理失效索引</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
        </div>

        <div
          className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain scrollbar-quiet"
          data-directory-scroll=""
          data-testid="asset-directory-scroll"
        >
          {directories.map(dir => {
            const isRootSelected = filter.directory_id === dir.id && !filter.folder_path
            const isExpanded = !collapsedDirs[dir.id]
            const hasSubfolders = dir.subfolders.length > 0
            const rootMenuId = `dir:${dir.id}`
            const diskTone = directoryDiskTone(dir.accessible ? dir.disk_state : 'unavailable')
            const diskLabel = formatDirectoryFreeSpace(dir)
            const diskTooltip = formatDirectoryDiskTooltip(dir)

            return (
              <div key={dir.id} className="space-y-0.5">
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div
                      data-testid={`directory-item-${dir.id}`}
                      {...buildDropHandlers(dir.path, dir.accessible, dir.id)}
                      className={cn(
                        railItemClass,
                        'group h-auto min-h-8 gap-1 py-1 pr-1 pl-1',
                        dropTargetPath === dir.path
                          ? railItemDropClass
                          : isRootSelected
                            ? railItemActiveClass
                            : railItemIdleClass,
                      )}
                    >
                      <button
                        type="button"
                        aria-label={isExpanded ? `收起 ${dir.name}` : `展开 ${dir.name}`}
                        onClick={() => toggleExpand(dir.id)}
                        className={cn(
                          'flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          !hasSubfolders && 'opacity-30',
                        )}
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <button
                        type="button"
                        aria-current={isRootSelected ? 'page' : undefined}
                        onClick={() =>
                          onSelectFilter({
                            ...filter,
                            directory_id: dir.id,
                            folder_path: undefined,
                            source: undefined,
                            missing: undefined,
                          })
                        }
                        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        title={diskTooltip}
                      >
                        <HardDrive className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate">{dir.name}</span>
                            {dir.is_default && (
                              <Badge
                                variant="outline"
                                className="h-5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground"
                                data-testid={`recording-dir-badge-${dir.id}`}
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
                          </span>
                          <span
                            className={cn(
                              'truncate text-xs font-normal',
                              diskTone === 'critical'
                                ? 'text-red-600 dark:text-red-400'
                                : diskTone === 'low'
                                  ? 'text-amber-700 dark:text-amber-300'
                                  : 'text-muted-foreground',
                            )}
                            data-testid={`directory-disk-${dir.id}`}
                          >
                            {diskLabel}
                          </span>
                        </span>
                      </button>

                      {dropTargetPath === dir.path ? (
                        <Badge variant="default" className="h-5 shrink-0 px-1.5 text-xs">
                          {draggingRemoteCount > 0 ? '拉取' : '移入'}
                          {draggingAny > 0 ? ` ${draggingAny}` : ''}
                        </Badge>
                      ) : (
                        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground group-focus-within:hidden group-hover:hidden group-has-[[data-state=open]]:hidden">
                          {dir.asset_count}
                        </span>
                      )}

                      <Popover
                        open={menuKey === rootMenuId}
                        onOpenChange={open => setMenuKey(open ? rootMenuId : null)}
                      >
                        <PopoverTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`操作 ${dir.name}`}
                            className="hidden h-6 w-6 shrink-0 text-muted-foreground hover:bg-background hover:text-foreground group-focus-within:inline-flex group-hover:inline-flex data-[state=open]:inline-flex [@media(hover:none)]:inline-flex"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" />
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent align="end" className="w-48 p-1 text-xs">
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                            onClick={() => {
                              setMenuKey(null)
                              onScan({ directory_id: dir.id })
                            }}
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            刷新此目录
                          </button>
                          {dir.accessible && (
                            <button
                              type="button"
                              className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                              onClick={() => {
                                setMenuKey(null)
                                onCreateSubfolder(dir.path)
                              }}
                            >
                              <FolderPlus className="h-3.5 w-3.5" />
                              新建子文件夹
                            </button>
                          )}
                          {dir.accessible && (
                            <button
                              type="button"
                              className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                              onClick={() => {
                                setMenuKey(null)
                                onOpenLocalDir(dir.path)
                              }}
                            >
                              <FolderOpen className="h-3.5 w-3.5" />
                              打开本地目录
                            </button>
                          )}
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                            onClick={() => {
                              setMenuKey(null)
                              onRenameDirectory(dir)
                            }}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                            重命名显示名称
                          </button>
                          {!dir.is_default && (
                            <button
                              type="button"
                              className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                              onClick={() => {
                                setMenuKey(null)
                                onSetRecordingDirectory(dir)
                              }}
                            >
                              <Radio className="h-3.5 w-3.5" />
                              设为录制目录
                            </button>
                          )}
                          {canRemoveLibraryDirectory(dir) ? (
                            <button
                              type="button"
                              className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-destructive hover:bg-destructive/10"
                              title="仅从素材库移除索引，不会删除磁盘文件"
                              onClick={() => {
                                setMenuKey(null)
                                onRemoveDirectory(dir)
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              移出素材库（不删文件）
                            </button>
                          ) : (
                            <div
                              className="px-2 py-1.5 text-xs text-muted-foreground"
                              title="当前录制目录不能移出，请先将其他路径设为录制目录"
                            >
                              录制目录不可移出
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>
                    </div>
                  </ContextMenuTrigger>

                  <ContextMenuContent className="w-48">
                    <ContextMenuItem onClick={() => onScan({ directory_id: dir.id })}>
                      <RefreshCw className="mr-2 h-3.5 w-3.5" />
                      刷新此目录
                    </ContextMenuItem>
                    {dir.accessible && (
                      <ContextMenuItem onClick={() => onCreateSubfolder(dir.path)}>
                        <FolderPlus className="mr-2 h-3.5 w-3.5" />
                        新建子文件夹
                      </ContextMenuItem>
                    )}
                    {dir.accessible && (
                      <ContextMenuItem onClick={() => onOpenLocalDir(dir.path)}>
                        <FolderOpen className="mr-2 h-3.5 w-3.5" />
                        打开本地目录
                      </ContextMenuItem>
                    )}
                    <ContextMenuItem onClick={() => onRenameDirectory(dir)}>
                      <Pencil className="mr-2 h-3.5 w-3.5" />
                      重命名显示名称
                    </ContextMenuItem>
                    {!dir.is_default && (
                      <ContextMenuItem onClick={() => onSetRecordingDirectory(dir)}>
                        <Radio className="mr-2 h-3.5 w-3.5" />
                        设为录制目录
                      </ContextMenuItem>
                    )}
                    {canRemoveLibraryDirectory(dir) ? (
                      <>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          className="text-destructive focus:text-destructive"
                          onClick={() => onRemoveDirectory(dir)}
                        >
                          <Trash2 className="mr-2 h-3.5 w-3.5" />
                          移出素材库（不删文件）
                        </ContextMenuItem>
                      </>
                    ) : (
                      <ContextMenuItem
                        disabled
                        title="当前录制目录不能移出，请先将其他路径设为录制目录"
                      >
                        录制目录不可移出
                      </ContextMenuItem>
                    )}
                  </ContextMenuContent>
                </ContextMenu>

                {isExpanded &&
                  dir.subfolders.map(sub => {
                    const isSubSelected = filter.folder_path === sub.path
                    const subMenuId = `sub:${sub.path}`
                    return (
                      <ContextMenu key={sub.path}>
                        <ContextMenuTrigger asChild>
                          <div
                            style={{ paddingLeft: `${16 + sub.depth * 14}px` }}
                            data-testid={`subfolder-item-${sub.name}`}
                            {...buildDropHandlers(sub.path, dir.accessible, dir.id)}
                            className={cn(
                              railItemClass,
                              'group gap-1 pr-1',
                              dropTargetPath === sub.path
                                ? railItemDropClass
                                : isSubSelected
                                  ? railItemActiveClass
                                  : railItemIdleClass,
                            )}
                          >
                            <button
                              type="button"
                              aria-current={isSubSelected ? 'page' : undefined}
                              onClick={() =>
                                onSelectFilter({
                                  ...filter,
                                  directory_id: dir.id,
                                  folder_path: sub.path,
                                  source: undefined,
                                  missing: undefined,
                                })
                              }
                              className="flex h-full min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                              <span className="truncate">{sub.name}</span>
                            </button>

                            {dropTargetPath === sub.path ? (
                              <Badge variant="default" className="h-5 shrink-0 px-1.5 text-xs">
                                {draggingRemoteCount > 0 ? '拉取' : '移入'}
                                {draggingAny > 0 ? ` ${draggingAny}` : ''}
                              </Badge>
                            ) : (
                              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground group-focus-within:hidden group-hover:hidden group-has-[[data-state=open]]:hidden">
                                {sub.asset_count}
                              </span>
                            )}

                            <Popover
                              open={menuKey === subMenuId}
                              onOpenChange={open => setMenuKey(open ? subMenuId : null)}
                            >
                              <PopoverTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  aria-label={`操作文件夹 ${sub.name}`}
                                  className="hidden h-6 w-6 shrink-0 text-muted-foreground hover:bg-background hover:text-foreground group-focus-within:inline-flex group-hover:inline-flex data-[state=open]:inline-flex [@media(hover:none)]:inline-flex"
                                >
                                  <MoreHorizontal className="h-3.5 w-3.5" />
                                </Button>
                              </PopoverTrigger>
                              <PopoverContent align="end" className="w-48 p-1 text-xs">
                                <button
                                  type="button"
                                  className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                                  onClick={() => {
                                    setMenuKey(null)
                                    onScan({ folder_path: sub.path })
                                  }}
                                >
                                  <RefreshCw className="h-3.5 w-3.5" />
                                  刷新此文件夹
                                </button>
                                <button
                                  type="button"
                                  className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                                  onClick={() => {
                                    setMenuKey(null)
                                    onCreateSubfolder(sub.path)
                                  }}
                                >
                                  <FolderPlus className="h-3.5 w-3.5" />
                                  新建子文件夹
                                </button>
                                <button
                                  type="button"
                                  className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                                  onClick={() => {
                                    setMenuKey(null)
                                    onOpenLocalDir(sub.path)
                                  }}
                                >
                                  <FolderOpen className="h-3.5 w-3.5" />
                                  打开本地文件夹
                                </button>
                                <button
                                  type="button"
                                  className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-accent"
                                  onClick={() => {
                                    setMenuKey(null)
                                    onRenameSubfolder(sub)
                                  }}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                  重命名文件夹
                                </button>
                                <button
                                  type="button"
                                  className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-destructive hover:bg-destructive/10"
                                  onClick={() => {
                                    setMenuKey(null)
                                    onDeleteSubfolder(sub)
                                  }}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  移至回收站
                                </button>
                              </PopoverContent>
                            </Popover>
                          </div>
                        </ContextMenuTrigger>

                        <ContextMenuContent className="w-48">
                          <ContextMenuItem onClick={() => onScan({ folder_path: sub.path })}>
                            <RefreshCw className="mr-2 h-3.5 w-3.5" />
                            刷新此文件夹
                          </ContextMenuItem>
                          <ContextMenuItem onClick={() => onCreateSubfolder(sub.path)}>
                            <FolderPlus className="mr-2 h-3.5 w-3.5" />
                            新建子文件夹
                          </ContextMenuItem>
                          <ContextMenuItem onClick={() => onOpenLocalDir(sub.path)}>
                            <FolderOpen className="mr-2 h-3.5 w-3.5" />
                            打开本地文件夹
                          </ContextMenuItem>
                          <ContextMenuItem onClick={() => onRenameSubfolder(sub)}>
                            <Pencil className="mr-2 h-3.5 w-3.5" />
                            重命名文件夹
                          </ContextMenuItem>
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            className="text-destructive focus:text-destructive"
                            onClick={() => onDeleteSubfolder(sub)}
                          >
                            <Trash2 className="mr-2 h-3.5 w-3.5" />
                            移至回收站
                          </ContextMenuItem>
                        </ContextMenuContent>
                      </ContextMenu>
                    )
                  })}
              </div>
            )
          })}
        </div>
      </div>

      <div className="mt-3 border-t pt-2" data-testid="lan-device-rail">
        <div className="mb-1 flex items-center justify-between pr-0.5 pl-2">
          <span className="text-xs font-medium text-muted-foreground">局域网设备</span>
          <div className="flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={onRefreshLanPeers}
              data-testid="lan-refresh-peers-btn"
            >
              刷新
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={onAddManualLanPeer}
              data-testid="lan-add-manual-peer-btn"
            >
              + 手动添加
            </Button>
          </div>
        </div>
        {lanPeers.length === 0 ? (
          <div className="px-2 py-1.5 text-xs text-muted-foreground">暂未发现局域网设备</div>
        ) : (
          <div className="space-y-0.5">
            {lanPeers.map(peer => {
              const active = selectedLanPeerId === peer.id
              return (
                <button
                  key={peer.id}
                  type="button"
                  onClick={() => onSelectLanPeer?.(peer)}
                  data-testid={`lan-peer-${peer.id}`}
                  onDragOver={event => {
                    if (!isLocalDrag(event) || !onDropLocalAssetsToPeer) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = peer.online && peer.paired ? 'copy' : 'none'
                    if (dropTargetPeerId !== peer.id) setDropTargetPeerId(peer.id)
                  }}
                  onDragLeave={event => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setDropTargetPeerId(prev => (prev === peer.id ? null : prev))
                    }
                  }}
                  onDrop={event => {
                    if (!isLocalDrag(event) || !onDropLocalAssetsToPeer) return
                    event.preventDefault()
                    setDropTargetPeerId(null)
                    onDropLocalAssetsToPeer(peer)
                  }}
                  className={cn(
                    railItemClass,
                    'justify-between px-2',
                    dropTargetPeerId === peer.id
                      ? railItemDropClass
                      : active
                        ? railItemActiveClass
                        : railItemIdleClass,
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        'h-2 w-2 shrink-0 rounded-full',
                        peer.online ? 'bg-emerald-500' : 'bg-slate-400',
                      )}
                    />
                    <MonitorSmartphone className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{peer.deviceName || peer.host}</span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {peer.paired ? '已配对' : '未配对'}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {totalMissing > 0 && (
        <div className="mt-auto space-y-1.5 rounded-lg bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{totalMissing} 条记录原文件已丢失</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() =>
                onSelectFilter({
                  missing: true,
                  sort: filter.sort,
                })
              }
            >
              只看失效
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={onPruneMissing}
            >
              一键清理
            </Button>
          </div>
        </div>
      )}
    </Card>
  )
}
