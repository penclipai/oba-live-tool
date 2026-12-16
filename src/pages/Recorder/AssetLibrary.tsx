import {
  AlertTriangle,
  CheckSquare,
  ChevronRight,
  Combine,
  Copy,
  ExternalLink,
  FileUp,
  Film,
  FolderInput,
  FolderOpen,
  FolderPlus,
  ImagePlus,
  LayoutGrid,
  List,
  Loader2,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  SearchCheck,
  Star,
  Tag,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AssetDirectoryInfo,
  AssetListFacets,
  AssetScanSummary,
  AssetSortKey,
  AssetSubfolderNode,
  MediaAsset,
  RecorderAssetFilter,
} from 'shared/electron-api'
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
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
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
import { useRecorderStore } from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { MoveAssetsDialog, TextPromptDialog } from './AssetDialogs'
import { DirectoryRail } from './DirectoryRail'
import {
  ASSET_SORT_OPTIONS,
  buildAssetBreadcrumbs,
  formatBytes,
  formatDurationSec,
  formatScanSummaryToast,
} from './recorderModel'

interface AssetLibraryProps {
  assets: MediaAsset[]
  directories: AssetDirectoryInfo[]
  facets: AssetListFacets
  mediaBaseUrl: string
  filter: RecorderAssetFilter
  scanning: boolean
  onFilterChange: (filter: RecorderAssetFilter) => void
  onSelectAsset: (asset: MediaAsset) => void
  onRefresh: () => Promise<void>
  onScan: (payload?: {
    directory_id?: string
    folder_path?: string
    prune_missing?: boolean
  }) => Promise<AssetScanSummary | null>
}

type PromptModalState =
  | { kind: 'create_subfolder'; parentPath: string }
  | { kind: 'rename_subfolder'; folder: AssetSubfolderNode }
  | { kind: 'rename_directory'; dir: AssetDirectoryInfo }
  | { kind: 'rename_asset'; asset: MediaAsset }
  | null

interface AssetActionEntry {
  key: string
  label: string
  icon: typeof Play
  destructive?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  onClick: () => void
}

function buildAssetActions(
  asset: MediaAsset,
  handlers: {
    onInspect: (asset: MediaAsset) => void
    onOpenSystem: (asset: MediaAsset) => void
    onReveal: (asset: MediaAsset) => void
    onCopyPath: (asset: MediaAsset) => void
    onRename: (asset: MediaAsset) => void
    onMove: (asset: MediaAsset) => void
    onRegenThumb: (asset: MediaAsset) => void
    onReprobe: (asset: MediaAsset) => void
    onDelete: (asset: MediaAsset) => void
  },
): AssetActionEntry[] {
  const isBusy = asset.status === 'writing' || asset.status === 'processing'
  const isAudio = ['mp3', 'm4a'].includes(asset.container.toLowerCase())
  return [
    {
      key: 'inspect',
      label: '预览与快剪',
      icon: Play,
      onClick: () => handlers.onInspect(asset),
    },
    {
      key: 'open',
      label: '系统播放器打开',
      icon: ExternalLink,
      disabled: !asset.file_exists,
      onClick: () => handlers.onOpenSystem(asset),
    },
    {
      key: 'reveal',
      label: '定位文件',
      icon: FolderOpen,
      disabled: !asset.file_exists,
      onClick: () => handlers.onReveal(asset),
    },
    {
      key: 'copy',
      label: '复制文件路径',
      icon: Copy,
      onClick: () => handlers.onCopyPath(asset),
    },
    {
      key: 'rename',
      label: '重命名文件',
      icon: Pencil,
      disabled: isBusy || !asset.file_exists,
      separatorBefore: true,
      onClick: () => handlers.onRename(asset),
    },
    {
      key: 'move',
      label: '移动到目录...',
      icon: FolderInput,
      disabled: isBusy || !asset.file_exists,
      onClick: () => handlers.onMove(asset),
    },
    ...(!isAudio
      ? [
          {
            key: 'thumb',
            label: '重新生成封面',
            icon: ImagePlus,
            disabled: isBusy || !asset.file_exists,
            onClick: () => handlers.onRegenThumb(asset),
          },
        ]
      : []),
    {
      key: 'reprobe',
      label: '重新检测信息',
      icon: SearchCheck,
      disabled: isBusy || !asset.file_exists,
      onClick: () => handlers.onReprobe(asset),
    },
    {
      key: 'delete',
      label: '移至回收站',
      icon: Trash2,
      destructive: true,
      disabled: isBusy,
      separatorBefore: true,
      onClick: () => handlers.onDelete(asset),
    },
  ]
}

export function AssetLibrary({
  assets,
  directories,
  facets,
  mediaBaseUrl,
  filter,
  scanning,
  onFilterChange,
  onSelectAsset,
  onRefresh,
  onScan,
}: AssetLibraryProps) {
  const { toast } = useToast()
  const viewMode = useRecorderStore(state => state.assetViewMode)
  const setViewMode = useRecorderStore(state => state.setAssetViewMode)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const [batchTagInput, setBatchTagInput] = useState('')
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false)
  const [openAssetMenuId, setOpenAssetMenuId] = useState<string | null>(null)

  const [promptModal, setPromptModal] = useState<PromptModalState>(null)
  const [promptBusy, setPromptBusy] = useState(false)
  const [moveTargetIds, setMoveTargetIds] = useState<string[] | null>(null)
  const [removeDirTarget, setRemoveDirTarget] = useState<AssetDirectoryInfo | null>(null)
  const [deleteSubTarget, setDeleteSubTarget] = useState<AssetSubfolderNode | null>(null)
  const [singleDeleteTarget, setSingleDeleteTarget] = useState<MediaAsset | null>(null)
  const [pendingDeleteCommit, setPendingDeleteCommit] = useState<{
    id: string
    title: string
    leaseId: string
    trashedPaths: string[]
    failedPaths: string[]
  } | null>(null)
  const [retryingDeleteCommit, setRetryingDeleteCommit] = useState(false)
  const [searchInput, setSearchInput] = useState(filter.q ?? '')
  const filterRef = useRef(filter)
  const onFilterChangeRef = useRef(onFilterChange)
  filterRef.current = filter
  onFilterChangeRef.current = onFilterChange

  useEffect(() => {
    setSearchInput(filter.q ?? '')
  }, [filter.q])

  useEffect(() => {
    const nextQ = searchInput
    if (nextQ === (filterRef.current.q ?? '')) return
    const timer = window.setTimeout(() => {
      onFilterChangeRef.current({ ...filterRef.current, q: nextQ })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    const visibleSet = new Set(assets.map(item => item.id))
    setSelectedIds(prev => prev.filter(id => visibleSet.has(id)))
  }, [assets])

  const breadcrumbs = useMemo(
    () => buildAssetBreadcrumbs(directories, filter.directory_id, filter.folder_path),
    [directories, filter.directory_id, filter.folder_path],
  )

  const activeDirectory = useMemo(
    () =>
      filter.directory_id ? (directories.find(d => d.id === filter.directory_id) ?? null) : null,
    [directories, filter.directory_id],
  )

  const currentFolderPath = filter.folder_path || activeDirectory?.path || ''
  const canCreateFolderHere = Boolean(
    currentFolderPath && (!activeDirectory || activeDirectory.accessible),
  )

  const platformChoices = useMemo(() => {
    const set = new Set<string>(facets.platforms)
    for (const item of assets) {
      if (item.platform) set.add(item.platform)
    }
    if (filter.platform) set.add(filter.platform)
    return Array.from(set).sort()
  }, [facets.platforms, assets, filter.platform])

  const tagChoices = useMemo(() => {
    const set = new Set<string>(facets.tags)
    if (filter.tag) set.add(filter.tag)
    return Array.from(set).sort()
  }, [facets.tags, filter.tag])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const selectedAssets = useMemo(
    () => assets.filter(item => selectedSet.has(item.id)),
    [assets, selectedSet],
  )
  const selectedBytes = useMemo(
    () => selectedAssets.reduce((acc, item) => acc + item.size_bytes, 0),
    [selectedAssets],
  )
  const allSelectedStarred = selectedAssets.length > 0 && selectedAssets.every(item => item.starred)
  const allVisibleSelected = assets.length > 0 && assets.every(item => selectedSet.has(item.id))

  const hasActiveFilter = Boolean(
    filter.q ||
      filter.platform ||
      filter.container ||
      filter.starred ||
      filter.tag ||
      filter.source ||
      filter.missing ||
      filter.directory_id ||
      filter.folder_path,
  )

  const toggleSelect = (id: string, checked: boolean) => {
    setSelectedIds(prev =>
      checked ? Array.from(new Set([...prev, id])) : prev.filter(x => x !== id),
    )
  }

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds([])
    } else {
      setSelectedIds(assets.map(a => a.id))
    }
  }

  const handleScan = async (payload?: { directory_id?: string; folder_path?: string }) => {
    const targetPayload = payload ?? {
      ...(filter.directory_id ? { directory_id: filter.directory_id } : {}),
      ...(filter.folder_path ? { folder_path: filter.folder_path } : {}),
      prune_missing: true,
    }
    const summary = await onScan(targetPayload)
    if (!summary) {
      toast.error('刷新素材目录失败')
      return
    }
    toast.success(formatScanSummaryToast(summary))
  }

  const handleAddDirectory = async () => {
    const picked = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.selectDirectory)
    if (!picked.ok) {
      toast.error(picked.error || '无法打开目录选择器')
      return
    }
    if (picked.canceled || !picked.path) return

    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.addDirectory, {
      path: picked.path,
      auto_scan: true,
    })
    if (!res.ok) {
      toast.error(res.error || '添加素材目录失败')
      return
    }
    toast.success(
      res.scan
        ? `已添加目录「${res.directory?.name ?? ''}」，${formatScanSummaryToast(res.scan)}`
        : `已添加目录「${res.directory?.name ?? ''}」`,
    )
    await onRefresh()
    if (res.directory) {
      onFilterChange({
        ...filter,
        directory_id: res.directory.id,
        folder_path: undefined,
        source: undefined,
        missing: undefined,
      })
    }
  }

  const handleImportFiles = async () => {
    const picked = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.selectImportFiles)
    if (!picked.ok) {
      toast.error(picked.error || '无法打开文件选择器')
      return
    }
    if (picked.canceled || !picked.paths?.length) return

    setBatchBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.importAssets, {
        files: picked.paths,
        ...(currentFolderPath ? { target_dir: currentFolderPath } : {}),
      })
      if (!res.ok) {
        toast.error(res.error || '导入视频失败')
        return
      }
      const importedCount = res.imported?.length ?? 0
      toast.success(
        importedCount > 0
          ? `已导入 ${importedCount} 个素材${res.skipped ? `（跳过 ${res.skipped} 个已存在项）` : ''}`
          : '选中文件已在素材库中',
      )
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleOpenLocalDir = async (dirPath: string) => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.openDirectory, dirPath)
    if (!res.ok && res.error) toast.error(res.error)
  }

  const handlePromptSubmit = async (value: string) => {
    if (!promptModal) return
    setPromptBusy(true)
    try {
      if (promptModal.kind === 'create_subfolder') {
        const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.createSubfolder, {
          parent_path: promptModal.parentPath,
          name: value,
        })
        if (!res.ok) {
          toast.error(res.error || '创建子文件夹失败')
          return
        }
        toast.success(`已创建文件夹「${value}」`)
        setPromptModal(null)
        await onRefresh()
      } else if (promptModal.kind === 'rename_subfolder') {
        const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.renameSubfolder, {
          folder_path: promptModal.folder.path,
          new_name: value,
        })
        if (!res.ok) {
          toast.error(res.error || '重命名文件夹失败')
          return
        }
        toast.success(`已重命名文件夹为「${value}」`)
        if (filter.folder_path === promptModal.folder.path && res.new_path) {
          onFilterChange({ ...filter, folder_path: res.new_path })
        } else {
          await onRefresh()
        }
        setPromptModal(null)
      } else if (promptModal.kind === 'rename_directory') {
        const res = await window.ipcRenderer.invoke(
          IPC_CHANNELS.tasks.recorder.updateDirectory,
          promptModal.dir.id,
          value,
        )
        if (!res.ok) {
          toast.error(res.error || '重命名目录失败')
          return
        }
        toast.success('目录名称已更新')
        setPromptModal(null)
        await onRefresh()
      } else if (promptModal.kind === 'rename_asset') {
        const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.renameAsset, {
          id: promptModal.asset.id,
          new_name: value,
          sync_title: true,
        })
        if (!res.ok) {
          toast.error(res.error || '重命名文件失败')
          return
        }
        toast.success('文件名已更新')
        setPromptModal(null)
        await onRefresh()
      }
    } finally {
      setPromptBusy(false)
    }
  }

  const handleConfirmRemoveDirectory = async () => {
    if (!removeDirTarget) return
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.removeDirectory,
      removeDirTarget.id,
    )
    if (!res.ok) {
      toast.error(res.error || '移出目录失败')
      return
    }
    toast.success(`已将「${removeDirTarget.name}」移出素材库，磁盘文件已保留`)
    const clearedId = removeDirTarget.id
    setRemoveDirTarget(null)
    if (filter.directory_id === clearedId) {
      onFilterChange({ ...filter, directory_id: undefined, folder_path: undefined })
    } else {
      await onRefresh()
    }
  }

  const handleConfirmDeleteSubfolder = async () => {
    if (!deleteSubTarget) return
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.deleteSubfolder,
      deleteSubTarget.path,
    )
    if (!res.ok) {
      toast.error(res.error || '删除文件夹失败')
      return
    }
    toast.success(`已将「${deleteSubTarget.name}」移至系统回收站`)
    const deletedPath = deleteSubTarget.path
    setDeleteSubTarget(null)
    if (filter.folder_path === deletedPath) {
      onFilterChange({ ...filter, folder_path: undefined })
    } else {
      await onRefresh()
    }
  }

  const handleConfirmSingleDelete = async () => {
    if (!singleDeleteTarget) return
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.deleteAsset,
      singleDeleteTarget.id,
      true,
    )
    if (!res.ok) {
      toast.error(res.error || '删除素材失败')
      if (res.commitPending && res.leaseId) {
        setPendingDeleteCommit({
          id: singleDeleteTarget.id,
          title: singleDeleteTarget.title || singleDeleteTarget.file_name || singleDeleteTarget.id,
          leaseId: res.leaseId,
          trashedPaths: res.trashedPaths ?? [],
          failedPaths: (res.failedFiles ?? []).map(item => item.path),
        })
        setSingleDeleteTarget(null)
        return
      }
      if (res.partial) {
        setSingleDeleteTarget(null)
        await onRefresh()
      }
      return
    }
    setPendingDeleteCommit(null)
    toast.success('素材已移至系统回收站')
    setSingleDeleteTarget(null)
    await onRefresh()
  }

  const handleRetryPendingDeleteCommit = async () => {
    if (!pendingDeleteCommit) return
    setRetryingDeleteCommit(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.retryDeleteCommit, {
        id: pendingDeleteCommit.id,
        leaseId: pendingDeleteCommit.leaseId,
        trashedPaths: pendingDeleteCommit.trashedPaths,
        failedPaths: pendingDeleteCommit.failedPaths,
      })
      if (!res.ok) {
        toast.error(res.error || '重试提交删除索引失败')
        if (res.partial) {
          setPendingDeleteCommit(null)
          await onRefresh()
        }
        return
      }
      setPendingDeleteCommit(null)
      toast.success('已补提交删除索引并更新素材库')
      await onRefresh()
    } finally {
      setRetryingDeleteCommit(false)
    }
  }

  const handlePruneMissing = async () => {
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.pruneMissingAssets,
      filter.directory_id || '',
    )
    if (!res.ok) {
      toast.error(res.error || '清理失效记录失败')
      return
    }
    toast.success(`已清理 ${res.removed ?? 0} 条失效记录`)
    await onRefresh()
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

  const handleBatchToggleStar = async () => {
    if (selectedIds.length === 0) return
    const nextStarred = !allSelectedStarred
    setBatchBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.batchUpdateAssets,
        selectedIds,
        { starred: nextStarred },
      )
      if (!res.ok) {
        toast.error(res.error || '批量更新标星失败')
        return
      }
      toast.success(
        nextStarred
          ? `已标星 ${selectedIds.length} 条素材`
          : `已取消标星 ${selectedIds.length} 条素材`,
      )
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchAddTag = async (tagList?: string[], removeTag?: string) => {
    const tags =
      tagList ??
      batchTagInput
        .split(/[,，]/)
        .map(t => t.trim())
        .filter(Boolean)
    if (selectedIds.length === 0 || (tags.length === 0 && !removeTag)) return
    setBatchBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.batchUpdateAssets,
        selectedIds,
        removeTag ? { remove_tags: [removeTag] } : { add_tags: tags },
      )
      if (!res.ok) {
        toast.error(res.error || '更新标签失败')
        return
      }
      if (!tagList && !removeTag) {
        setBatchTagInput('')
        setTagPopoverOpen(false)
      }
      toast.success(removeTag ? `已移除标签「${removeTag}」` : '已批量添加标签')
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
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.batchDeleteAssets,
        selectedIds,
        true,
      )
      if (!res.ok) {
        toast.error(res.error || '批量删除失败')
        return
      }
      if (res.failed.length > 0) {
        toast.error(`${res.failed.length} 条素材处于锁定状态未能删除`)
      } else {
        toast.success(`已将 ${res.deletedIds.length} 项素材移至回收站`)
      }
      setSelectedIds([])
      setBatchDeleteOpen(false)
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  const assetActionHandlers = {
    onInspect: (asset: MediaAsset) => onSelectAsset(asset),
    onOpenSystem: (asset: MediaAsset) =>
      void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.openAsset, asset.id).then(res => {
        if (!res.ok && res.error) toast.error(res.error)
      }),
    onReveal: (asset: MediaAsset) =>
      void window.ipcRenderer
        .invoke(IPC_CHANNELS.tasks.recorder.revealAsset, asset.id)
        .then(res => {
          if (!res.ok && res.error) toast.error(res.error)
        }),
    onCopyPath: async (asset: MediaAsset) => {
      try {
        await navigator.clipboard.writeText(asset.file_path)
        toast.success('已复制文件路径')
      } catch {
        toast.error('复制文件路径失败')
      }
    },
    onRename: (asset: MediaAsset) => setPromptModal({ kind: 'rename_asset', asset }),
    onMove: (asset: MediaAsset) => setMoveTargetIds([asset.id]),
    onRegenThumb: (asset: MediaAsset) =>
      void window.ipcRenderer
        .invoke(IPC_CHANNELS.tasks.recorder.regenerateThumbnail, { id: asset.id })
        .then(res => {
          if (!res.ok) {
            toast.error(res.error || '生成封面失败')
            return
          }
          toast.success('已重新生成封面')
          void onRefresh()
        }),
    onReprobe: (asset: MediaAsset) =>
      void window.ipcRenderer
        .invoke(IPC_CHANNELS.tasks.recorder.reprobeAsset, asset.id)
        .then(res => {
          if (!res.ok) {
            toast.error(res.error || '检测媒体信息失败')
            return
          }
          toast.success('媒体信息检测已更新')
          void onRefresh()
        }),
    onDelete: (asset: MediaAsset) => setSingleDeleteTarget(asset),
  }

  const promptDefaults = useMemo(() => {
    if (!promptModal) return null
    if (promptModal.kind === 'create_subfolder') {
      return {
        title: '新建子文件夹',
        description: `将在 ${promptModal.parentPath} 下创建文件夹`,
        label: '文件夹名称',
        defaultValue: '',
        placeholder: '如：高光切片',
        confirmText: '创建',
      }
    }
    if (promptModal.kind === 'rename_subfolder') {
      return {
        title: '重命名文件夹',
        description: '内部已索引素材的路径将同步更新',
        label: '新文件夹名称',
        defaultValue: promptModal.folder.name,
        confirmText: '重命名',
      }
    }
    if (promptModal.kind === 'rename_directory') {
      return {
        title: '重命名目录显示名称',
        description: `仅修改界面显示名称，不改磁盘路径 (${promptModal.dir.path})`,
        label: '显示名称',
        defaultValue: promptModal.dir.name,
        confirmText: '保存',
      }
    }
    const ext = promptModal.asset.file_name.includes('.')
      ? `.${promptModal.asset.file_name.split('.').pop()}`
      : `.${promptModal.asset.container}`
    const stem = promptModal.asset.file_name.endsWith(ext)
      ? promptModal.asset.file_name.slice(0, -ext.length)
      : promptModal.asset.title || promptModal.asset.file_name
    return {
      title: '重命名录像文件',
      description: '同时更新磁盘文件名、素材标题及同名时间轴字幕文件',
      label: '新文件名称',
      defaultValue: stem,
      suffixBadge: ext,
      confirmText: '保存',
    }
  }, [promptModal])

  const renderPopoverItems = (asset: MediaAsset) => (
    <PopoverContent align="end" className="w-44 p-1 text-xs">
      {buildAssetActions(asset, assetActionHandlers).map(action => {
        const Icon = action.icon
        return (
          <div key={action.key}>
            {action.separatorBefore && <div className="my-1 border-t" />}
            <button
              type="button"
              disabled={action.disabled}
              onClick={() => {
                setOpenAssetMenuId(null)
                action.onClick()
              }}
              className={cn(
                'flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-45',
                action.destructive ? 'text-destructive hover:bg-destructive/10' : 'hover:bg-accent',
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              {action.label}
            </button>
          </div>
        )
      })}
    </PopoverContent>
  )

  const renderContextItems = (asset: MediaAsset) => (
    <ContextMenuContent className="w-44">
      {buildAssetActions(asset, assetActionHandlers).map(action => {
        const Icon = action.icon
        return (
          <div key={action.key}>
            {action.separatorBefore && <ContextMenuSeparator />}
            <ContextMenuItem
              disabled={action.disabled}
              onClick={action.onClick}
              className={cn(action.destructive && 'text-destructive focus:text-destructive')}
            >
              <Icon className="mr-2 h-3.5 w-3.5" />
              {action.label}
            </ContextMenuItem>
          </div>
        )
      })}
    </ContextMenuContent>
  )

  return (
    <div className="flex flex-col gap-3 md:flex-row md:items-start">
      <DirectoryRail
        directories={directories}
        filter={filter}
        totalCount={assets.length}
        totalBytes={facets.totalBytes}
        totalDurationSec={facets.totalDurationSec}
        scanning={scanning}
        onSelectFilter={onFilterChange}
        onAddDirectory={() => void handleAddDirectory()}
        onScan={payload => void handleScan(payload)}
        onRenameDirectory={dir => setPromptModal({ kind: 'rename_directory', dir })}
        onRemoveDirectory={dir => setRemoveDirTarget(dir)}
        onOpenLocalDir={path => void handleOpenLocalDir(path)}
        onCreateSubfolder={parentPath => setPromptModal({ kind: 'create_subfolder', parentPath })}
        onRenameSubfolder={folder => setPromptModal({ kind: 'rename_subfolder', folder })}
        onDeleteSubfolder={folder => setDeleteSubTarget(folder)}
        onPruneMissing={() => void handlePruneMissing()}
      />

      <div className="min-w-0 flex-1 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <nav
            aria-label="素材位置"
            className="flex min-w-0 flex-wrap items-center gap-1 text-xs"
            data-testid="asset-breadcrumbs"
          >
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1
              return (
                <div
                  key={`${crumb.directoryId ?? 'all'}:${crumb.folderPath ?? crumb.label}`}
                  className="flex items-center gap-1"
                >
                  {idx > 0 && <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
                  <button
                    type="button"
                    onClick={() =>
                      onFilterChange({
                        ...filter,
                        directory_id: crumb.directoryId,
                        folder_path: crumb.folderPath,
                        source: undefined,
                        missing: undefined,
                      })
                    }
                    className={cn(
                      'max-w-[180px] truncate rounded px-1.5 py-0.5 transition-colors',
                      isLast
                        ? 'bg-secondary font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                    )}
                  >
                    {crumb.label}
                  </button>
                </div>
              )
            })}
            {filter.starred && !filter.directory_id && (
              <Badge variant="secondary" className="h-5 px-1.5 text-[11px]">
                已标星
              </Badge>
            )}
            {filter.source === 'derived' && (
              <Badge variant="secondary" className="h-5 px-1.5 text-[11px]">
                剪辑与合并
              </Badge>
            )}
            {filter.missing && (
              <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">
                文件丢失记录
              </Badge>
            )}
          </nav>

          <div className="flex flex-wrap items-center gap-1.5">
            {canCreateFolderHere && (
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={() =>
                  setPromptModal({ kind: 'create_subfolder', parentPath: currentFolderPath })
                }
                data-testid="asset-new-folder-btn"
              >
                <FolderPlus className="mr-1.5 h-3.5 w-3.5" />
                新建文件夹
              </Button>
            )}

            <Button
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              disabled={batchBusy}
              onClick={() => void handleImportFiles()}
              data-testid="asset-import-btn"
            >
              <FileUp className="mr-1.5 h-3.5 w-3.5" />
              导入视频
            </Button>

            <Button
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              disabled={scanning}
              onClick={() => void handleScan()}
              data-testid="asset-refresh-btn"
            >
              <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', scanning && 'animate-spin')} />
              刷新
            </Button>

            <Button
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() =>
                currentFolderPath
                  ? void handleOpenLocalDir(currentFolderPath)
                  : void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.openSaveDir)
              }
            >
              <FolderOpen className="mr-1.5 h-3.5 w-3.5" />
              打开目录
            </Button>

            <Button
              variant={viewMode === 'grid' ? 'secondary' : 'ghost'}
              size="icon"
              className="h-8 w-8"
              aria-label="网格视图"
              aria-pressed={viewMode === 'grid'}
              onClick={() => setViewMode('grid')}
            >
              <LayoutGrid className="h-4 w-4" />
            </Button>
            <Button
              variant={viewMode === 'table' ? 'secondary' : 'ghost'}
              size="icon"
              className="h-8 w-8"
              aria-label="列表视图"
              aria-pressed={viewMode === 'table'}
              onClick={() => setViewMode('table')}
            >
              <List className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Input
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              placeholder="搜索标题、文件名或标签..."
              className="h-8 min-w-[160px] flex-1 text-xs sm:max-w-[220px]"
              data-testid="asset-search-input"
            />

            <Select
              value={filter.platform || '__all__'}
              onValueChange={val =>
                onFilterChange({ ...filter, platform: val === '__all__' ? '' : val })
              }
            >
              <SelectTrigger className="h-8 w-28 text-xs">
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
              <SelectTrigger className="h-8 w-24 text-xs">
                <SelectValue>
                  {filter.container ? filter.container.toUpperCase() : '全部格式'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">全部格式</SelectItem>
                {['mp4', 'ts', 'flv', 'mkv', 'mov', 'webm', 'mp3', 'm4a'].map(fmt => (
                  <SelectItem key={fmt} value={fmt}>
                    {fmt.toUpperCase()}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {tagChoices.length > 0 && (
              <Select
                value={filter.tag || '__all__'}
                onValueChange={val =>
                  onFilterChange({ ...filter, tag: val === '__all__' ? '' : val })
                }
              >
                <SelectTrigger className="h-8 w-28 text-xs">
                  <SelectValue>{filter.tag || '全部标签'}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">全部标签</SelectItem>
                  {tagChoices.map(tag => (
                    <SelectItem key={tag} value={tag}>
                      {tag}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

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
              标星
            </Button>
          </div>

          <div className="flex items-center gap-1.5">
            <Select
              value={filter.sort || 'created_desc'}
              onValueChange={val => onFilterChange({ ...filter, sort: val as AssetSortKey })}
            >
              <SelectTrigger className="h-8 w-28 text-xs" data-testid="asset-sort-select">
                <SelectValue>
                  {ASSET_SORT_OPTIONS.find(opt => opt.value === (filter.sort || 'created_desc'))
                    ?.label ?? '最新创建'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {ASSET_SORT_OPTIONS.map(opt => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {assets.length > 0 && (
              <Button
                variant={allVisibleSelected ? 'secondary' : 'outline'}
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={toggleSelectAll}
                data-testid="asset-select-all-btn"
              >
                <CheckSquare className="mr-1 h-3.5 w-3.5" />
                {allVisibleSelected ? '取消全选' : '全选'}
              </Button>
            )}
          </div>
        </div>

        {selectedIds.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3.5 py-2">
            <div className="flex items-center gap-2 text-xs">
              <span className="font-medium">已选 {selectedIds.length} 项</span>
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatBytes(selectedBytes)}
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setSelectedIds([])}
              >
                清空选择
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={batchBusy}
                onClick={() => void handleBatchToggleStar()}
              >
                <Star className={cn('mr-1 h-3.5 w-3.5', allSelectedStarred && 'fill-current')} />
                {allSelectedStarred ? '取消标星' : '标星'}
              </Button>

              <Popover open={tagPopoverOpen} onOpenChange={setTagPopoverOpen}>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs">
                    <Tag className="mr-1 h-3.5 w-3.5" />
                    标签
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-64 space-y-2.5 p-3">
                  {facets.tags.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[11px] text-muted-foreground">快速添加已有标签</div>
                      <div className="flex flex-wrap gap-1">
                        {facets.tags.slice(0, 10).map(tag => (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => void handleBatchAddTag([tag])}
                            className="rounded border bg-muted/50 px-1.5 py-0.5 text-[11px] hover:bg-muted"
                          >
                            + {tag}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="space-y-1.5">
                    <Input
                      value={batchTagInput}
                      onChange={e => setBatchTagInput(e.target.value)}
                      placeholder="输入新标签，逗号分隔"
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
                  </div>
                </PopoverContent>
              </Popover>

              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={batchBusy}
                onClick={() => setMoveTargetIds(selectedIds)}
              >
                <FolderInput className="mr-1 h-3.5 w-3.5" />
                移动到...
              </Button>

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

        {pendingDeleteCommit && (
          <div
            data-testid="pending-delete-commit-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                素材「{pendingDeleteCommit.title}
                」已移至系统回收站，但索引尚未提交，可点击右侧重试或重启后自动对账。
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              data-testid="retry-delete-commit-btn"
              className="h-7 px-2.5 text-xs"
              disabled={retryingDeleteCommit}
              onClick={() => void handleRetryPendingDeleteCommit()}
            >
              {retryingDeleteCommit ? '正在提交...' : '重试提交索引'}
            </Button>
          </div>
        )}

        {assets.length === 0 ? (
          <Card className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
            <Film className="h-8 w-8 text-muted-foreground/50" />
            <div className="text-sm font-medium">
              {hasActiveFilter ? '当前位置或筛选条件下暂无匹配素材' : '素材库暂无录像'}
            </div>
            <div className="max-w-md text-xs text-muted-foreground">
              {hasActiveFilter
                ? '你可以切换左侧目录、刷新磁盘索引，或导入本地录像文件到当前文件夹。'
                : '完成录制后视频会自动入库；也可以点击上方按钮添加已有素材目录或导入本地视频。'}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {hasActiveFilter && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onFilterChange({ sort: filter.sort })}
                >
                  重置全部筛选
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => void handleScan()}>
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                刷新目录索引
              </Button>
              <Button variant="default" size="sm" onClick={() => void handleImportFiles()}>
                <FileUp className="mr-1.5 h-3.5 w-3.5" />
                导入本地视频
              </Button>
            </div>
          </Card>
        ) : viewMode === 'grid' ? (
          <div
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"
            data-testid="asset-grid"
          >
            {assets.map(asset => {
              const thumbSrc = asset.thumb_url
                ? `${mediaBaseUrl}${asset.thumb_url.replace(/^\//, '')}`
                : ''
              const checked = selectedSet.has(asset.id)
              return (
                <ContextMenu key={asset.id}>
                  <ContextMenuTrigger asChild>
                    <Card
                      data-testid={`asset-card-${asset.id}`}
                      className={cn(
                        'group overflow-hidden transition-colors hover:border-primary/40',
                        checked && 'border-primary ring-1 ring-primary/30',
                      )}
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
                          {asset.status === 'writing' && (
                            <Badge className="h-5 gap-1 bg-emerald-600 px-1.5 text-[10px] text-white">
                              <span className="h-1.5 w-1.5 rounded-full bg-white" />
                              录制中
                            </Badge>
                          )}
                          {!asset.file_exists && asset.status !== 'writing' && (
                            <Badge className="h-5 gap-1 bg-amber-600 px-1.5 text-[10px] text-white">
                              <AlertTriangle className="h-3 w-3" />
                              文件丢失
                            </Badge>
                          )}
                          {asset.file_exists && asset.status === 'corrupted' && (
                            <Badge variant="destructive" className="h-5 px-1.5 text-[10px]">
                              文件异常
                            </Badge>
                          )}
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
                        <div className="flex items-start justify-between gap-1.5">
                          <button
                            type="button"
                            onClick={() => onSelectAsset(asset)}
                            className="min-w-0 flex-1 truncate text-left text-sm font-medium hover:text-primary"
                          >
                            {asset.title || asset.anchor_name || asset.file_name}
                          </button>

                          <button
                            type="button"
                            aria-label={asset.starred ? '取消标星' : '标星'}
                            onClick={() => void toggleQuickStar(asset)}
                            className="shrink-0 p-0.5 text-muted-foreground hover:text-amber-500"
                          >
                            <Star
                              className={cn(
                                'h-4 w-4',
                                asset.starred && 'fill-amber-400 text-amber-500',
                              )}
                            />
                          </button>

                          <Popover
                            open={openAssetMenuId === asset.id}
                            onOpenChange={open => setOpenAssetMenuId(open ? asset.id : null)}
                          >
                            <PopoverTrigger asChild>
                              <button
                                type="button"
                                aria-label={`更多操作 ${asset.title || asset.anchor_name}`}
                                data-testid={`asset-card-menu-${asset.id}`}
                                className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                <MoreHorizontal className="h-4 w-4" />
                              </button>
                            </PopoverTrigger>
                            {renderPopoverItems(asset)}
                          </Popover>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span className="min-w-0 truncate">
                            {asset.platform || (asset.source === 'imported' ? '本地导入' : '直播')}
                            {asset.anchor_name ? ` · ${asset.anchor_name}` : ''}
                          </span>
                          <span className="shrink-0 font-mono tabular-nums">
                            {formatBytes(asset.size_bytes)}
                          </span>
                        </div>

                        {asset.tags.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {asset.tags.slice(0, 3).map(tag => (
                              <button
                                key={tag}
                                type="button"
                                onClick={() =>
                                  onFilterChange({
                                    ...filter,
                                    tag: filter.tag === tag ? '' : tag,
                                  })
                                }
                              >
                                <Badge
                                  variant={filter.tag === tag ? 'default' : 'outline'}
                                  className="h-4 cursor-pointer px-1.5 text-[10px]"
                                >
                                  {tag}
                                </Badge>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </Card>
                  </ContextMenuTrigger>
                  {renderContextItems(asset)}
                </ContextMenu>
              )
            })}
          </div>
        ) : (
          <Card className="divide-y overflow-hidden" data-testid="asset-table">
            {assets.map(asset => (
              <ContextMenu key={asset.id}>
                <ContextMenuTrigger asChild>
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-muted/30">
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
                        {asset.title || asset.anchor_name || asset.file_name}
                      </button>
                      {!asset.file_exists && (
                        <Badge
                          variant="outline"
                          className="h-5 border-amber-500 text-[10px] text-amber-600"
                        >
                          丢失
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-2.5 text-xs text-muted-foreground">
                      <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                        {asset.container.toUpperCase()}
                      </Badge>
                      <span className="font-mono tabular-nums">
                        {formatDurationSec(asset.duration_sec)}
                      </span>
                      <span className="font-mono tabular-nums">
                        {formatBytes(asset.size_bytes)}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => onSelectAsset(asset)}
                      >
                        查看
                      </Button>
                      <Popover
                        open={openAssetMenuId === `row:${asset.id}`}
                        onOpenChange={open => setOpenAssetMenuId(open ? `row:${asset.id}` : null)}
                      >
                        <PopoverTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            aria-label={`操作 ${asset.title || asset.anchor_name}`}
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </Button>
                        </PopoverTrigger>
                        {renderPopoverItems(asset)}
                      </Popover>
                    </div>
                  </div>
                </ContextMenuTrigger>
                {renderContextItems(asset)}
              </ContextMenu>
            ))}
          </Card>
        )}
      </div>

      {promptDefaults && (
        <TextPromptDialog
          open={promptModal !== null}
          title={promptDefaults.title}
          description={promptDefaults.description}
          label={promptDefaults.label}
          defaultValue={promptDefaults.defaultValue}
          placeholder={promptDefaults.placeholder}
          suffixBadge={promptDefaults.suffixBadge}
          confirmText={promptDefaults.confirmText}
          busy={promptBusy}
          onOpenChange={open => {
            if (!open) setPromptModal(null)
          }}
          onSubmit={handlePromptSubmit}
        />
      )}

      <MoveAssetsDialog
        open={moveTargetIds !== null}
        assetCount={moveTargetIds?.length ?? 0}
        directories={directories}
        currentFolderPath={currentFolderPath}
        onOpenChange={open => {
          if (!open) setMoveTargetIds(null)
        }}
        onCreateSubfolder={async (parentPath, name) => {
          const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.createSubfolder, {
            parent_path: parentPath,
            name,
          })
          if (!res.ok) {
            toast.error(res.error || '新建子文件夹失败')
            return null
          }
          await onRefresh()
          return res.folder_path ?? null
        }}
        onConfirm={async targetDir => {
          if (!moveTargetIds?.length) return
          const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.moveAssets, {
            ids: moveTargetIds,
            target_dir: targetDir,
          })
          if (!res.ok) {
            toast.error(res.error || '移动素材失败')
            return
          }
          const movedCount = res.moved?.length ?? 0
          toast.success(
            movedCount > 0
              ? `已移动 ${movedCount} 项素材${res.skipped?.length ? `（跳过 ${res.skipped.length} 项）` : ''}`
              : '选中素材已在目标文件夹或暂不可移动',
          )
          setMoveTargetIds(null)
          setSelectedIds([])
          await onRefresh()
        }}
      />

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

      <AlertDialog
        open={singleDeleteTarget !== null}
        onOpenChange={open => {
          if (!open) setSingleDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认将素材移至回收站？</AlertDialogTitle>
            <AlertDialogDescription>
              将移除素材库记录并将磁盘文件「
              {singleDeleteTarget?.title || singleDeleteTarget?.file_name}
              」移入系统回收站。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleConfirmSingleDelete()}>
              确认移至回收站
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={removeDirTarget !== null}
        onOpenChange={open => {
          if (!open) setRemoveDirTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>从素材库移出「{removeDirTarget?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              只会清理软件中的索引记录和缩略图缓存（共 {removeDirTarget?.asset_count ?? 0}{' '}
              条），本地磁盘文件夹与视频文件不会被删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleConfirmRemoveDirectory()}>
              确认移出
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteSubTarget !== null}
        onOpenChange={open => {
          if (!open) setDeleteSubTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>将文件夹「{deleteSubTarget?.name}」移至回收站？</AlertDialogTitle>
            <AlertDialogDescription>
              该文件夹及其中 {deleteSubTarget?.asset_count ?? 0} 条录像文件
              {(deleteSubTarget?.companion_count ?? 0) > 0
                ? `以及 ${deleteSubTarget?.companion_count} 条关联原片或字幕文件`
                : ''}
              都将被移至系统回收站。如果内部存在正在录制或转封装的视频，操作将被安全拦截。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleConfirmDeleteSubfolder()}>
              确认移至回收站
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
