import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Scissors,
  Star,
  Trash2,
} from 'lucide-react'
import { type DragEvent, useEffect, useState } from 'react'
import type {
  AssetDirectoryInfo,
  AssetSubfolderNode,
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
import { formatBytes, formatDurationSec } from './recorderModel'

interface DirectoryRailProps {
  directories: AssetDirectoryInfo[]
  libraryTotalCount: number
  filter: RecorderAssetFilter
  totalCount: number
  totalBytes: number
  totalDurationSec: number
  scanning: boolean
  draggingCount?: number
  onSelectFilter: (next: RecorderAssetFilter) => void
  onAddDirectory: () => void
  onScan: (payload?: {
    directory_id?: string
    folder_path?: string
    prune_missing?: boolean
  }) => void
  onRenameDirectory: (dir: AssetDirectoryInfo) => void
  onRemoveDirectory: (dir: AssetDirectoryInfo) => void
  onOpenLocalDir: (path: string) => void
  onCreateSubfolder: (parentPath: string) => void
  onRenameSubfolder: (folder: AssetSubfolderNode) => void
  onDeleteSubfolder: (folder: AssetSubfolderNode) => void
  onPruneMissing: () => void
  onDropAssets?: (targetPath: string) => void
}

export function DirectoryRail({
  directories,
  libraryTotalCount,
  filter,
  totalCount,
  totalBytes,
  totalDurationSec,
  scanning,
  draggingCount = 0,
  onSelectFilter,
  onAddDirectory,
  onScan,
  onRenameDirectory,
  onRemoveDirectory,
  onOpenLocalDir,
  onCreateSubfolder,
  onRenameSubfolder,
  onDeleteSubfolder,
  onPruneMissing,
  onDropAssets,
}: DirectoryRailProps) {
  const collapsedDirs = useRecorderStore(state => state.collapsedDirs)
  const toggleExpand = useRecorderStore(state => state.toggleDirectoryCollapsed)
  const [menuKey, setMenuKey] = useState<string | null>(null)
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null)

  useEffect(() => {
    if (draggingCount === 0 && dropTargetPath !== null) {
      setDropTargetPath(null)
    }
  }, [draggingCount, dropTargetPath])

  const buildDropHandlers = (targetPath: string, accessible: boolean) => {
    if (!accessible || !onDropAssets) return {}
    return {
      onDragOver: (e: DragEvent<HTMLDivElement>) => {
        if (draggingCount <= 0 && !e.dataTransfer.types.includes('application/x-oba-asset-ids')) {
          return
        }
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
        if (draggingCount <= 0 && !e.dataTransfer.types.includes('application/x-oba-asset-ids')) {
          return
        }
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
      className="flex max-h-[40dvh] w-full shrink-0 flex-col gap-3 overflow-hidden p-3 md:h-full md:max-h-none md:w-56 lg:w-64"
      data-testid="asset-directory-rail"
    >
      <div className="space-y-1">
        <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">快速视图</div>
        <button
          type="button"
          onClick={() => onSelectFilter({ sort: filter.sort, q: filter.q })}
          aria-current={isAllView ? 'page' : undefined}
          data-testid="rail-view-all"
          className={cn(
            'flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            isAllView ? 'bg-secondary font-medium text-foreground' : 'hover:bg-muted/60',
          )}
        >
          <span className="flex items-center gap-2">
            <HardDrive className="h-3.5 w-3.5 text-muted-foreground" />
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
            'flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            isStarredView ? 'bg-secondary font-medium text-foreground' : 'hover:bg-muted/60',
          )}
        >
          <span className="flex items-center gap-2">
            <Star className="h-3.5 w-3.5 text-muted-foreground" />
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
            'flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            isDerivedView ? 'bg-secondary font-medium text-foreground' : 'hover:bg-muted/60',
          )}
        >
          <span className="flex items-center gap-2">
            <Scissors className="h-3.5 w-3.5 text-muted-foreground" />
            剪辑与合并
          </span>
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col border-t pt-2.5">
        <div className="mb-1.5 flex items-center justify-between px-2">
          <span className="text-xs font-medium text-muted-foreground">素材目录</span>
          <div className="flex items-center gap-0.5">
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    aria-label="添加素材目录"
                    onClick={onAddDirectory}
                    data-testid="add-directory-btn"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>添加素材目录</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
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
          className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
          data-directory-scroll=""
          data-testid="asset-directory-scroll"
        >
          {directories.map(dir => {
            const isRootSelected = filter.directory_id === dir.id && !filter.folder_path
            const isExpanded = !collapsedDirs[dir.id]
            const hasSubfolders = dir.subfolders.length > 0
            const rootMenuId = `dir:${dir.id}`

            return (
              <div key={dir.id} className="space-y-0.5">
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div
                      data-testid={`directory-item-${dir.id}`}
                      {...buildDropHandlers(dir.path, dir.accessible)}
                      className={cn(
                        'group flex items-center gap-1 rounded-md px-1.5 py-1.5 text-xs transition-colors',
                        dropTargetPath === dir.path
                          ? 'bg-primary/10 font-medium text-foreground ring-2 ring-primary'
                          : isRootSelected
                            ? 'bg-secondary font-medium text-foreground'
                            : 'hover:bg-muted/60',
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
                        className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <HardDrive className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{dir.name}</span>
                        {!dir.accessible && (
                          <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs">
                            离线
                          </Badge>
                        )}
                      </button>

                      {dropTargetPath === dir.path ? (
                        <Badge variant="default" className="h-5 shrink-0 px-1.5 text-xs">
                          移入{draggingCount > 0 ? ` ${draggingCount}` : ''}
                        </Badge>
                      ) : (
                        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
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
                            className="h-6 w-6 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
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
                              className="flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-destructive hover:bg-destructive/10"
                              onClick={() => {
                                setMenuKey(null)
                                onRemoveDirectory(dir)
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              移出素材库（不删文件）
                            </button>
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
                            style={{ paddingLeft: `${14 + sub.depth * 14}px` }}
                            data-testid={`subfolder-item-${sub.name}`}
                            {...buildDropHandlers(sub.path, dir.accessible)}
                            className={cn(
                              'group flex items-center gap-1 rounded-md py-1.5 pr-1.5 text-xs transition-colors',
                              dropTargetPath === sub.path
                                ? 'bg-primary/10 font-medium text-foreground ring-2 ring-primary'
                                : isSubSelected
                                  ? 'bg-secondary font-medium text-foreground'
                                  : 'hover:bg-muted/60',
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
                              className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              <span className="truncate">{sub.name}</span>
                            </button>

                            {dropTargetPath === sub.path ? (
                              <Badge variant="default" className="h-5 shrink-0 px-1.5 text-xs">
                                移入{draggingCount > 0 ? ` ${draggingCount}` : ''}
                              </Badge>
                            ) : (
                              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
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
                                  className="h-6 w-6 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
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

      <div className="mt-auto space-y-1.5 border-t pt-2.5 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
          <span>当前结果</span>
          <span className="font-mono tabular-nums text-foreground/90">
            {totalCount} 条 · {formatBytes(totalBytes)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span>累计时长</span>
          <span className="font-mono tabular-nums">{formatDurationSec(totalDurationSec)}</span>
        </div>

        {totalMissing > 0 && (
          <div className="space-y-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-amber-800 dark:text-amber-200">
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
      </div>
    </Card>
  )
}
