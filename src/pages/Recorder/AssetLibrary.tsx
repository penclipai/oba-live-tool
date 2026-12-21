import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Combine,
  Copy,
  ExternalLink,
  FileUp,
  FileVideo,
  Film,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  ImagePlus,
  LayoutGrid,
  List,
  Loader2,
  type LucideIcon,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  Search,
  SearchCheck,
  SearchX,
  Send,
  SlidersHorizontal,
  Star,
  Tag,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import {
  type ComponentProps,
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  AssetDateRange,
  AssetDirectoryInfo,
  AssetListFacets,
  AssetScanSummary,
  AssetSortKey,
  AssetSubfolderNode,
  LanPeerPublic,
  LanRemoteAsset,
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
import { Checkbox } from '@/components/ui/checkbox'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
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
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useRecorderStore } from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { MoveAssetsDialog, RemuxOptionsPopover, TextPromptDialog } from './AssetDialogs'
import { AssetPoster } from './AssetPoster'
import { DirectoryRail } from './DirectoryRail'
import { LanPushDialog } from './LanPushDialog'
import { RemoteAssetLibrary } from './RemoteAssetLibrary'
import {
  ASSET_DATE_RANGE_OPTIONS,
  ASSET_GRID_SIZE_DEFAULT,
  ASSET_GRID_SIZE_MAX,
  ASSET_GRID_SIZE_MIN,
  ASSET_GRID_SIZE_STEP,
  ASSET_SORT_OPTIONS,
  type AssetSortableColumn,
  buildAssetBreadcrumbs,
  canRemuxAssetToMp4,
  clampAssetGridSize,
  formatAssetDate,
  formatAssetDateFull,
  formatAssetGridSizeLabel,
  formatAssetSubtitle,
  formatAssetSubtitleShort,
  formatBytes,
  formatDurationSec,
  formatRecordingDirectorySwitchToast,
  formatRemuxQueueToast,
  formatResolutionLabel,
  formatScanSummaryToast,
  leftoverTsBannerKey,
  selectConvertibleAssets,
  selectLeftoverTsAssets,
  shouldShowUnmanagedAssetsBanner,
  toggleAssetColumnSort,
  unmanagedAssetsBannerKey,
  updateAssetSelection,
} from './recorderModel'
import {
  ConfirmIcon,
  destructiveActionClass,
  EmptyState,
  fieldLabelClass,
  panelClass,
  StatusDot,
} from './recorderUi'

interface AssetLibraryProps {
  assets: MediaAsset[]
  totalAssetCount: number
  directories: AssetDirectoryInfo[]
  facets: AssetListFacets
  mediaBaseUrl: string
  filter: RecorderAssetFilter
  scanning: boolean
  inspectedAssetId?: string | null
  settingsOpen: boolean
  defaultDeleteRawAfterRemux?: boolean
  defaultRemuxReencodeH264?: boolean
  queuedRemuxIds?: string[]
  onFilterChange: (filter: RecorderAssetFilter) => void
  onSelectAsset: (asset: MediaAsset) => void
  onRefresh: () => Promise<void>
  onScan: (payload?: {
    directory_id?: string
    folder_path?: string
    prune_missing?: boolean
  }) => Promise<AssetScanSummary | null>
  lanPeers?: LanPeerPublic[]
  selectedLanPeer?: LanPeerPublic | null
  remoteAssets?: LanRemoteAsset[]
  remoteLoading?: boolean
  remoteError?: string
  remoteCanManage?: boolean
  defaultDirectoryId?: string
  onRefreshLanPeers?: () => void
  onAddManualLanPeer?: () => void
  onSelectLanPeer?: (peer: LanPeerPublic) => void
  onRefreshRemoteAssets?: () => void
  onBackToLocalLibrary?: () => void
  onCopyRemoteAssets?: (assetIds: string[], targetDirectoryId: string) => Promise<void>
  onUpdateRemoteAsset?: (
    assetId: string,
    patch: { title?: string; starred?: boolean; tags?: string[]; note?: string },
  ) => Promise<void>
  onDeleteRemoteAsset?: (assetId: string) => Promise<void>
  onPushLocalAssets?: (
    assetIds: string[],
    peerId: string,
    targetDirectoryId?: string,
  ) => Promise<void>
}

type PromptModalState =
  | { kind: 'create_subfolder'; parentPath: string }
  | { kind: 'rename_subfolder'; folder: AssetSubfolderNode }
  | { kind: 'rename_directory'; dir: AssetDirectoryInfo }
  | { kind: 'rename_asset'; asset: MediaAsset }
  | null

const ASSET_AUDIO_CONTAINERS = ['mp3', 'm4a']

const toolbarButtonClass =
  'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40'

const viewToggleClass =
  'inline-flex h-7 w-8 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

const selectionActionClass =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:pointer-events-none disabled:opacity-40'

const selectionLabelClass = 'hidden @[520px]/results:inline'

function ToolbarAction({
  label,
  tooltip,
  icon: Icon,
  iconClassName,
  ...props
}: ComponentProps<'button'> & {
  label: string
  tooltip?: string
  icon: LucideIcon
  iconClassName?: string
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} className={toolbarButtonClass} {...props}>
          <Icon className={cn('h-3.5 w-3.5', iconClassName)} />
          <span className="hidden @[840px]/results:inline">{label}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{tooltip ?? label}</TooltipContent>
    </Tooltip>
  )
}

function FilterChip({
  label,
  clearLabel,
  onClear,
}: {
  label: string
  clearLabel: string
  onClear: () => void
}) {
  return (
    <span className="inline-flex h-7 max-w-[180px] items-center gap-1 rounded-md bg-secondary pr-1 pl-2 text-xs text-secondary-foreground">
      <span className="truncate">{label}</span>
      <button
        type="button"
        aria-label={clearLabel}
        onClick={onClear}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  )
}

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
    onRemux: (asset: MediaAsset) => void
    onRegenThumb: (asset: MediaAsset) => void
    onReprobe: (asset: MediaAsset) => void
    onDelete: (asset: MediaAsset) => void
    onSendLan?: (asset: MediaAsset) => void
  },
  isQueued = false,
): AssetActionEntry[] {
  const isBusy = asset.status === 'writing' || asset.status === 'processing' || isQueued
  const isAudio = ASSET_AUDIO_CONTAINERS.includes(asset.container.toLowerCase())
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
    ...(canRemuxAssetToMp4(asset, false, isQueued)
      ? [
          {
            key: 'remux',
            label: '转为 MP4',
            icon: FileVideo,
            disabled: isBusy || !asset.file_exists,
            onClick: () => handlers.onRemux(asset),
          },
        ]
      : []),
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
      key: 'send-lan',
      label: '发送到局域网设备',
      icon: Send,
      disabled: isBusy || !asset.file_exists,
      onClick: () => handlers.onSendLan?.(asset),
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
  totalAssetCount,
  directories,
  facets,
  mediaBaseUrl,
  filter,
  scanning,
  inspectedAssetId = null,
  settingsOpen,
  defaultDeleteRawAfterRemux = true,
  defaultRemuxReencodeH264 = false,
  queuedRemuxIds = [],
  onFilterChange,
  onSelectAsset,
  onRefresh,
  onScan,
  lanPeers = [],
  selectedLanPeer = null,
  remoteAssets = [],
  remoteLoading = false,
  remoteError,
  remoteCanManage = false,
  defaultDirectoryId = 'default',
  onRefreshLanPeers,
  onAddManualLanPeer,
  onSelectLanPeer,
  onRefreshRemoteAssets,
  onBackToLocalLibrary,
  onCopyRemoteAssets,
  onUpdateRemoteAsset,
  onDeleteRemoteAsset,
  onPushLocalAssets,
}: AssetLibraryProps) {
  const { toast } = useToast()
  const unmanagedAssets = useRecorderStore(state => state.unmanagedAssets)
  const viewMode = useRecorderStore(state => state.assetViewMode)
  const setViewMode = useRecorderStore(state => state.setAssetViewMode)
  const assetGridSize = useRecorderStore(state => state.assetGridSize)
  const setAssetGridSize = useRecorderStore(state => state.setAssetGridSize)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [draggingAssetIds, setDraggingAssetIds] = useState<string[]>([])
  const [draggingRemoteAssetIds, setDraggingRemoteAssetIds] = useState<string[]>([])
  const [pushDialogIds, setPushDialogIds] = useState<string[] | null>(null)
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false)
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const [batchTagInput, setBatchTagInput] = useState('')
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false)
  const [openAssetMenuId, setOpenAssetMenuId] = useState<string | null>(null)
  const lastSelectedIdRef = useRef<string | null>(null)
  const shiftSelectRef = useRef(false)
  const libraryRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const gridRef = useRef<HTMLUListElement>(null)

  const [promptModal, setPromptModal] = useState<PromptModalState>(null)
  const [promptBusy, setPromptBusy] = useState(false)
  const [moveTargetIds, setMoveTargetIds] = useState<string[] | null>(null)
  const [remuxOptionsOpen, setRemuxOptionsOpen] = useState(false)
  const [batchRemuxPopoverOpen, setBatchRemuxPopoverOpen] = useState(false)
  const [remuxBusy, setRemuxBusy] = useState(false)
  const [dismissedLeftoverTsKey, setDismissedLeftoverTsKey] = useState<string | null>(null)
  const [removeDirTarget, setRemoveDirTarget] = useState<AssetDirectoryInfo | null>(null)
  const [dismissedUnmanagedKey, setDismissedUnmanagedKey] = useState<string | null>(null)
  const [recoveringUnmanaged, setRecoveringUnmanaged] = useState(false)
  const [deleteSubTarget, setDeleteSubTarget] = useState<AssetSubfolderNode | null>(null)
  const [singleDeleteTarget, setSingleDeleteTarget] = useState<MediaAsset | null>(null)
  const [permanentDelete, setPermanentDelete] = useState<
    | { kind: 'asset'; asset: MediaAsset }
    | { kind: 'batch'; ids: string[] }
    | { kind: 'folder'; folder: AssetSubfolderNode }
    | null
  >(null)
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
    if (lastSelectedIdRef.current && !visibleSet.has(lastSelectedIdRef.current)) {
      lastSelectedIdRef.current = null
    }
  }, [assets])

  const moveAssetIdsToDir = useCallback(
    async (ids: string[], targetDir: string) => {
      if (ids.length === 0 || !targetDir) return false
      setBatchBusy(true)
      try {
        const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.moveAssets, {
          ids,
          target_dir: targetDir,
        })
        if (!res.ok) {
          toast.error(res.error || '移动素材失败')
          return false
        }
        const movedCount = res.moved?.length ?? 0
        toast.success(
          movedCount > 0
            ? `已移动 ${movedCount} 项素材${res.skipped?.length ? `（跳过 ${res.skipped.length} 项）` : ''}`
            : '选中素材已在目标文件夹或暂不可移动',
        )
        setSelectedIds([])
        await onRefresh()
        return true
      } finally {
        setBatchBusy(false)
      }
    },
    [onRefresh, toast],
  )

  const handleDropToFolder = useCallback(
    async (targetPath: string) => {
      const ids = draggingAssetIds
      setDraggingAssetIds([])
      if (ids.length === 0 || batchBusy) return
      await moveAssetIdsToDir(ids, targetPath)
    },
    [batchBusy, draggingAssetIds, moveAssetIdsToDir],
  )

  const handleCardDragStart = (e: DragEvent<HTMLElement>, asset: MediaAsset) => {
    const isBusy = asset.status === 'writing' || asset.status === 'processing'
    if (isBusy || !asset.file_exists) {
      e.preventDefault()
      return
    }
    const ids = selectedSet.has(asset.id) ? selectedIds : [asset.id]
    setDraggingAssetIds(ids)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('application/x-oba-asset-ids', JSON.stringify(ids))
    e.dataTransfer.setData('text/plain', asset.title || asset.file_name || asset.id)
  }

  const handleCardDragEnd = () => {
    setDraggingAssetIds([])
  }

  const toggleQuickStar = useCallback(
    async (asset: MediaAsset) => {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.updateAsset,
        asset.id,
        {
          starred: !asset.starred,
        },
      )
      if (!res.ok) {
        toast.error(res.error || '更新收藏状态失败')
        return
      }
      await onRefresh()
    },
    [onRefresh, toast],
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        settingsOpen ||
        inspectedAssetId ||
        promptModal ||
        moveTargetIds ||
        remuxOptionsOpen ||
        batchRemuxPopoverOpen ||
        removeDirTarget ||
        deleteSubTarget ||
        singleDeleteTarget ||
        permanentDelete ||
        batchDeleteOpen ||
        tagPopoverOpen ||
        filterPopoverOpen ||
        openAssetMenuId
      ) {
        return
      }
      const target = e.target
      if (
        !(target instanceof HTMLElement) ||
        target.isContentEditable ||
        target.closest(
          'input, textarea, select, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
        )
      ) {
        return
      }

      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }
      if (target !== document.body && !libraryRef.current?.contains(target)) return
      if (e.key === 'Escape' && selectedIds.length > 0) {
        setSelectedIds([])
        return
      }
      if ((e.ctrlKey || e.metaKey) && viewMode === 'grid') {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault()
          setAssetGridSize(clampAssetGridSize(assetGridSize + ASSET_GRID_SIZE_STEP))
          return
        }
        if (e.key === '-') {
          e.preventDefault()
          setAssetGridSize(clampAssetGridSize(assetGridSize - ASSET_GRID_SIZE_STEP))
          return
        }
        if (e.key === '0') {
          e.preventDefault()
          setAssetGridSize(ASSET_GRID_SIZE_DEFAULT)
          return
        }
      }

      if (assets.length === 0 || e.ctrlKey || e.metaKey || e.altKey) return
      const row = target.closest<HTMLElement>('[data-asset-focus-id]')
      if (!row && target !== document.body) return
      const focusedAssetId = row?.dataset.assetFocusId
      if (e.code === 'Space' && !target.closest('button, a')) {
        e.preventDefault()
        const active =
          (focusedAssetId ? assets.find(a => a.id === focusedAssetId) : null) ?? assets[0]
        if (active) {
          onSelectAsset(active)
        }
        return
      }

      if (e.key.toLowerCase() === 's' && focusedAssetId && !e.repeat) {
        const active = assets.find(a => a.id === focusedAssetId)
        if (active) {
          e.preventDefault()
          void toggleQuickStar(active)
        }
        return
      }

      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault()
        const curIdx = focusedAssetId ? assets.findIndex(a => a.id === focusedAssetId) : -1
        let colCount = 1
        if (viewMode === 'grid' && gridRef.current) {
          const cols = window
            .getComputedStyle(gridRef.current)
            .gridTemplateColumns.split(' ')
            .filter(Boolean).length
          if (cols > 0) colCount = cols
        }
        let nextIdx = curIdx < 0 ? 0 : curIdx
        if (curIdx >= 0) {
          if (e.key === 'ArrowRight') nextIdx = Math.min(assets.length - 1, curIdx + 1)
          else if (e.key === 'ArrowLeft') nextIdx = Math.max(0, curIdx - 1)
          else if (e.key === 'ArrowDown') nextIdx = Math.min(assets.length - 1, curIdx + colCount)
          else if (e.key === 'ArrowUp') nextIdx = Math.max(0, curIdx - colCount)
        }
        const next = libraryRef.current?.querySelector<HTMLElement>(
          `[data-asset-focus-id="${CSS.escape(assets[nextIdx].id)}"]`,
        )
        next
          ?.querySelector<HTMLButtonElement>('[data-asset-preview]')
          ?.focus({ preventScroll: true })
        next?.scrollIntoView({ block: 'nearest' })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    assetGridSize,
    assets,
    batchDeleteOpen,
    deleteSubTarget,
    filterPopoverOpen,
    inspectedAssetId,
    settingsOpen,
    moveTargetIds,
    remuxOptionsOpen,
    batchRemuxPopoverOpen,
    onSelectAsset,
    openAssetMenuId,
    promptModal,
    removeDirTarget,
    selectedIds.length,
    setAssetGridSize,
    singleDeleteTarget,
    permanentDelete,
    tagPopoverOpen,
    toggleQuickStar,
    viewMode,
  ])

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

  const queuedRemuxIdSet = useMemo(() => new Set(queuedRemuxIds), [queuedRemuxIds])
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const selectedAssets = useMemo(
    () => assets.filter(item => selectedSet.has(item.id)),
    [assets, selectedSet],
  )
  const selectedConvertibleAssets = useMemo(
    () => selectConvertibleAssets(selectedAssets, false, queuedRemuxIdSet),
    [selectedAssets, queuedRemuxIdSet],
  )
  const leftoverTsAssets = useMemo(
    () => selectLeftoverTsAssets(assets, queuedRemuxIdSet),
    [assets, queuedRemuxIdSet],
  )
  const leftoverTsKey = useMemo(() => leftoverTsBannerKey(leftoverTsAssets), [leftoverTsAssets])
  const leftoverTsBytes = useMemo(
    () => leftoverTsAssets.reduce((sum, item) => sum + item.size_bytes, 0),
    [leftoverTsAssets],
  )
  const activeProcessingAsset = useMemo(
    () => assets.find(item => item.status === 'processing') ?? null,
    [assets],
  )
  const queuedOnlyCount = useMemo(
    () =>
      assets.filter(item => item.status !== 'processing' && queuedRemuxIdSet.has(item.id)).length,
    [assets, queuedRemuxIdSet],
  )
  const hasRemuxActivity = Boolean(activeProcessingAsset || queuedOnlyCount > 0)
  const showLeftoverTsBanner =
    !hasRemuxActivity && leftoverTsAssets.length > 0 && dismissedLeftoverTsKey !== leftoverTsKey
  const selectedBytes = useMemo(
    () => selectedAssets.reduce((acc, item) => acc + item.size_bytes, 0),
    [selectedAssets],
  )
  const allSelectedStarred = selectedAssets.length > 0 && selectedAssets.every(item => item.starred)
  const allVisibleSelected = assets.length > 0 && assets.every(item => selectedSet.has(item.id))
  const sortedBySize = (filter.sort ?? '').startsWith('size_')

  const hasActiveFilter = Boolean(
    filter.q ||
      filter.platform ||
      filter.container ||
      filter.starred ||
      filter.tag ||
      filter.source ||
      filter.missing ||
      filter.date_range ||
      filter.directory_id ||
      filter.folder_path,
  )

  const activeFilterCount =
    (filter.platform ? 1 : 0) +
    (filter.container ? 1 : 0) +
    (filter.tag ? 1 : 0) +
    (filter.starred ? 1 : 0) +
    (filter.date_range ? 1 : 0)

  const hasFilterChips = Boolean(
    filter.platform ||
      filter.container ||
      filter.tag ||
      (filter.starred && filter.directory_id) ||
      filter.date_range,
  )

  const toggleSelect = (id: string, checked: boolean, shiftKey = shiftSelectRef.current) => {
    shiftSelectRef.current = false
    const rangeStart = shiftKey ? lastSelectedIdRef.current : null
    setSelectedIds(prev => updateAssetSelection(assets, prev, id, checked, rangeStart))
    lastSelectedIdRef.current = id
  }

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds([])
    } else {
      setSelectedIds(assets.map(a => a.id))
    }
  }

  const handleScan = async (payload?: {
    directory_id?: string
    folder_path?: string
    prune_missing?: boolean
  }) => {
    const targetPayload = payload
      ? { prune_missing: true, ...payload }
      : {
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

  const handleSetRecordingDirectory = async (dir: AssetDirectoryInfo) => {
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.setRecordingDirectory,
      dir.id,
    )
    if (!res.ok) {
      toast.error(res.error || '切换录制目录失败')
      return
    }
    toast.success(
      formatRecordingDirectorySwitchToast(
        res.snapshot?.settings.save_dir || dir.path,
        res.preserved_directory,
      ),
    )
    await onRefresh()
  }

  const handleRecoverUnmanagedAssets = async () => {
    if (recoveringUnmanaged || unmanagedAssets.suggested_paths.length === 0) return
    setRecoveringUnmanaged(true)
    try {
      let added = 0
      for (const suggestedPath of unmanagedAssets.suggested_paths) {
        const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.addDirectory, {
          path: suggestedPath,
          auto_scan: true,
        })
        if (!res.ok) {
          toast.error(res.error || `无法将「${suggestedPath}」加入素材库`)
          continue
        }
        added += 1
      }
      if (added > 0) {
        toast.success(`已将 ${added} 个历史目录加入素材库`)
        setDismissedUnmanagedKey(unmanagedAssetsBannerKey(unmanagedAssets))
        await onRefresh()
      }
    } finally {
      setRecoveringUnmanaged(false)
    }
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

  const finishDeletedSubfolder = async (folder: AssetSubfolderNode, permanent: boolean) => {
    toast.success(
      permanent ? `已永久删除「${folder.name}」` : `已将「${folder.name}」移至系统回收站`,
    )
    const deletedPath = folder.path
    setDeleteSubTarget(null)
    setPermanentDelete(null)
    if (filter.folder_path === deletedPath) {
      onFilterChange({ ...filter, folder_path: undefined })
    } else {
      await onRefresh()
    }
  }

  const handleConfirmDeleteSubfolder = async (permanent = false) => {
    const folder = permanent
      ? permanentDelete?.kind === 'folder'
        ? permanentDelete.folder
        : null
      : deleteSubTarget
    if (!folder) return
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.deleteSubfolder,
      folder.path,
      permanent,
    )
    if (!res.ok) {
      toast.error(res.error || '删除文件夹失败')
      if (res.recycleUnavailable) {
        setDeleteSubTarget(null)
        setPermanentDelete({ kind: 'folder', folder })
      }
      return
    }
    await finishDeletedSubfolder(folder, permanent)
  }

  const handleConfirmSingleDelete = async (permanent = false) => {
    const target =
      permanent && permanentDelete?.kind === 'asset' ? permanentDelete.asset : singleDeleteTarget
    if (!target) return
    const res = await window.ipcRenderer.invoke(
      IPC_CHANNELS.tasks.recorder.deleteAsset,
      target.id,
      true,
      permanent,
    )
    if (!res.ok) {
      toast.error(res.error || '删除素材失败')
      if (res.recycleUnavailable) {
        setSingleDeleteTarget(null)
        setPermanentDelete({ kind: 'asset', asset: target })
        return
      }
      if (res.commitPending && res.leaseId) {
        setPendingDeleteCommit({
          id: target.id,
          title: target.title || target.file_name || target.id,
          leaseId: res.leaseId,
          trashedPaths: res.trashedPaths ?? [],
          failedPaths: (res.failedFiles ?? []).map(item => item.path),
        })
        setSingleDeleteTarget(null)
        setPermanentDelete(null)
        return
      }
      if (res.partial) {
        setSingleDeleteTarget(null)
        setPermanentDelete(null)
        await onRefresh()
      }
      return
    }
    setPendingDeleteCommit(null)
    toast.success(permanent ? '素材已永久删除' : '素材已移至系统回收站')
    setSingleDeleteTarget(null)
    setPermanentDelete(null)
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

  const handleBatchDelete = async (permanent = false) => {
    const ids = permanent && permanentDelete?.kind === 'batch' ? permanentDelete.ids : selectedIds
    if (ids.length === 0) return
    setBatchBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.batchDeleteAssets,
        ids,
        true,
        permanent,
      )
      if (!res.ok) {
        toast.error(res.error || '批量删除失败')
        return
      }
      if (res.failed.length > 0) {
        toast.error(
          res.recycleUnavailable
            ? `${res.failed.length} 条素材无法进入 Windows 回收站，可改为永久删除`
            : `${res.failed.length} 条素材处于锁定状态未能删除`,
        )
        if (res.recycleUnavailable) {
          setBatchDeleteOpen(false)
          setPermanentDelete({
            kind: 'batch',
            ids: res.failed.map(item => item.id),
          })
        }
      } else {
        toast.success(
          permanent
            ? `已永久删除 ${res.deletedIds.length} 项素材`
            : `已将 ${res.deletedIds.length} 项素材移至回收站`,
        )
        setPermanentDelete(null)
      }
      setSelectedIds([])
      setBatchDeleteOpen(false)
      await onRefresh()
    } finally {
      setBatchBusy(false)
    }
  }

  const submitRemuxBatch = async (
    {
      ids,
      deleteRaw,
      reencodeH264,
    }: {
      ids: string[]
      deleteRaw: boolean
      reencodeH264: boolean
    },
    clearSelection = false,
  ): Promise<boolean> => {
    if (ids.length === 0 || remuxBusy) return false
    setRemuxBusy(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.remuxAssets, {
        ids,
        delete_raw: deleteRaw,
        reencode_h264: reencodeH264,
      })
      const feedback = formatRemuxQueueToast(res)
      if (feedback.tone === 'error') {
        toast.error(feedback.message)
        return false
      }
      toast.success(feedback.message)
      if (clearSelection) {
        setSelectedIds([])
      }
      await onRefresh()
      return true
    } finally {
      setRemuxBusy(false)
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
    onRemux: (asset: MediaAsset) =>
      void submitRemuxBatch({
        ids: [asset.id],
        deleteRaw: defaultDeleteRawAfterRemux,
        reencodeH264: false,
      }),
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
    onSendLan: (asset: MediaAsset) => setPushDialogIds([asset.id]),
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

  const renderSortHeader = (
    { col, label }: { col: AssetSortableColumn; label: string },
    className?: string,
  ) => {
    const current = filter.sort || 'created_desc'
    const direction =
      current === `${col}_asc` ? 'ascending' : current === `${col}_desc` ? 'descending' : undefined
    const Icon =
      direction === 'ascending' ? ArrowUp : direction === 'descending' ? ArrowDown : ArrowUpDown
    return (
      <th scope="col" className={className} aria-sort={direction}>
        <button
          type="button"
          data-testid={`asset-sort-col-${col}`}
          data-sort={direction ?? 'none'}
          onClick={() => onFilterChange({ ...filter, sort: toggleAssetColumnSort(current, col) })}
          className={cn(
            'inline-flex items-center gap-1 whitespace-nowrap rounded px-1 py-0.5 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            direction && 'text-foreground',
          )}
        >
          {label}
          <Icon className={cn('h-3 w-3', !direction && 'opacity-50')} />
        </button>
      </th>
    )
  }

  const renderPopoverItems = (asset: MediaAsset) => (
    <PopoverContent align="end" className="w-44 p-1 text-xs">
      {buildAssetActions(asset, assetActionHandlers, queuedRemuxIdSet.has(asset.id)).map(action => {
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
      {buildAssetActions(asset, assetActionHandlers, queuedRemuxIdSet.has(asset.id)).map(action => {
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
    <div
      ref={libraryRef}
      className="flex min-h-0 flex-1 flex-col gap-3 md:flex-row"
      data-testid="asset-library"
    >
      <DirectoryRail
        directories={directories}
        libraryTotalCount={totalAssetCount}
        filter={filter}
        scanning={scanning}
        draggingCount={draggingAssetIds.length}
        draggingRemoteCount={draggingRemoteAssetIds.length}
        onSelectFilter={onFilterChange}
        onAddDirectory={() => void handleAddDirectory()}
        onScan={payload => void handleScan(payload)}
        onRenameDirectory={dir => setPromptModal({ kind: 'rename_directory', dir })}
        onRemoveDirectory={dir => setRemoveDirTarget(dir)}
        onSetRecordingDirectory={dir => void handleSetRecordingDirectory(dir)}
        onOpenLocalDir={path => void handleOpenLocalDir(path)}
        onCreateSubfolder={parentPath => setPromptModal({ kind: 'create_subfolder', parentPath })}
        onRenameSubfolder={folder => setPromptModal({ kind: 'rename_subfolder', folder })}
        onDeleteSubfolder={folder => setDeleteSubTarget(folder)}
        onPruneMissing={() => void handlePruneMissing()}
        onDropAssets={targetPath => void handleDropToFolder(targetPath)}
        onDropRemoteAssets={directoryId => {
          const ids = draggingRemoteAssetIds
          setDraggingRemoteAssetIds([])
          if (ids.length === 0) return
          void onCopyRemoteAssets?.(ids, directoryId)
        }}
        onDropLocalAssetsToPeer={peer => {
          const ids = draggingAssetIds
          setDraggingAssetIds([])
          if (ids.length === 0) return
          if (!peer.online) {
            toast.error('该设备当前离线，无法推送。')
            return
          }
          if (!peer.paired) {
            toast.error('请先与该设备配对。')
            return
          }
          void onPushLocalAssets?.(ids, peer.id)
        }}
        lanPeers={lanPeers}
        selectedLanPeerId={selectedLanPeer?.id ?? null}
        onRefreshLanPeers={onRefreshLanPeers}
        onAddManualLanPeer={onAddManualLanPeer}
        onSelectLanPeer={onSelectLanPeer}
      />

      {selectedLanPeer ? (
        <RemoteAssetLibrary
          peer={selectedLanPeer}
          assets={remoteAssets}
          loading={remoteLoading}
          error={remoteError}
          canManage={remoteCanManage}
          localDirectories={directories}
          defaultDirectoryId={defaultDirectoryId}
          onRefresh={() => onRefreshRemoteAssets?.()}
          onBack={() => onBackToLocalLibrary?.()}
          onCopy={async (assetIds, targetDirectoryId) => {
            await onCopyRemoteAssets?.(assetIds, targetDirectoryId)
          }}
          onUpdateMetadata={async (assetId, patch) => {
            await onUpdateRemoteAsset?.(assetId, patch)
          }}
          onDelete={async assetId => {
            await onDeleteRemoteAsset?.(assetId)
          }}
          onDragStart={ids => setDraggingRemoteAssetIds(ids)}
          onDragEnd={() => setDraggingRemoteAssetIds([])}
        />
      ) : null}

      <div
        className={cn(
          panelClass,
          '@container/results relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
          selectedLanPeer && 'hidden',
        )}
        data-testid="asset-results-panel"
      >
        {shouldShowUnmanagedAssetsBanner(unmanagedAssets, dismissedUnmanagedKey) && (
          <div
            className="mx-2 mt-2 flex items-start justify-between gap-3 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-100"
            data-testid="unmanaged-assets-banner"
          >
            <div className="min-w-0 space-y-1">
              <div className="font-medium">
                发现 {unmanagedAssets.count} 个历史素材位于未纳管目录，可一键加入素材库统一管理
              </div>
              <div className="truncate text-amber-800/80 dark:text-amber-100/80">
                {unmanagedAssets.suggested_paths.join(' · ')}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={recoveringUnmanaged}
                onClick={() => void handleRecoverUnmanagedAssets()}
              >
                加入素材库
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                aria-label="关闭未纳管素材提示"
                onClick={() => setDismissedUnmanagedKey(unmanagedAssetsBannerKey(unmanagedAssets))}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        )}
        <TooltipProvider delayDuration={300}>
          <div className="shrink-0 space-y-2 px-2 pt-2.5 pb-2">
            <div className="flex min-h-8 items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <nav
                  aria-label="素材位置"
                  className="flex min-w-0 items-center text-sm"
                  data-testid="asset-breadcrumbs"
                >
                  {breadcrumbs.map((crumb, idx) => {
                    const isLast = idx === breadcrumbs.length - 1
                    return (
                      <div
                        key={`${crumb.directoryId ?? 'all'}:${crumb.folderPath ?? crumb.label}`}
                        className={cn('flex items-center', isLast ? 'min-w-0' : 'shrink-0')}
                      >
                        {idx > 0 && (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
                        )}
                        <button
                          type="button"
                          aria-current={isLast ? 'page' : undefined}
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
                            'h-7 truncate rounded-md px-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            isLast
                              ? 'font-semibold text-foreground'
                              : 'hidden max-w-[140px] text-muted-foreground hover:bg-accent hover:text-foreground @[520px]/results:block',
                          )}
                        >
                          {crumb.label}
                        </button>
                      </div>
                    )
                  })}
                </nav>
                {filter.starred && !filter.directory_id && (
                  <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-xs font-medium">
                    已标星
                  </Badge>
                )}
                {filter.source === 'derived' && (
                  <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-xs font-medium">
                    剪辑与合并
                  </Badge>
                )}
                {filter.missing && (
                  <Badge className="h-5 shrink-0 border-transparent bg-red-500/10 px-1.5 text-xs font-medium text-red-700 shadow-none hover:bg-red-500/10 dark:text-red-300">
                    文件丢失记录
                  </Badge>
                )}
                <span
                  className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
                  data-testid="asset-result-summary"
                >
                  {assets.length} 项
                  <span className="hidden @[600px]/results:inline">
                    {` · ${formatBytes(facets.totalBytes)} · ${formatDurationSec(facets.totalDurationSec)}`}
                  </span>
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-0.5">
                {canCreateFolderHere && (
                  <ToolbarAction
                    label="新建文件夹"
                    icon={FolderPlus}
                    onClick={() =>
                      setPromptModal({ kind: 'create_subfolder', parentPath: currentFolderPath })
                    }
                    data-testid="asset-new-folder-btn"
                  />
                )}
                <ToolbarAction
                  label="刷新"
                  tooltip={
                    filter.directory_id
                      ? '扫描当前目录并清理失效索引'
                      : '扫描全部目录并清理失效索引'
                  }
                  icon={RefreshCw}
                  iconClassName={scanning ? 'animate-spin' : undefined}
                  disabled={scanning}
                  onClick={() => void handleScan()}
                  data-testid="asset-refresh-btn"
                />
                <ToolbarAction
                  label="打开目录"
                  tooltip="在系统文件管理器中打开当前目录"
                  icon={FolderOpen}
                  onClick={() =>
                    currentFolderPath
                      ? void handleOpenLocalDir(currentFolderPath)
                      : void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.openSaveDir)
                  }
                />
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-1.5 h-8 gap-1.5 px-2.5 text-xs shadow-none"
                  disabled={batchBusy}
                  onClick={() => void handleImportFiles()}
                  data-testid="asset-import-btn"
                >
                  <FileUp className="h-3.5 w-3.5" />
                  导入视频
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <div className="relative min-w-[120px] flex-1 @[640px]/results:max-w-[260px]">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    ref={searchInputRef}
                    value={searchInput}
                    onChange={e => setSearchInput(e.target.value)}
                    placeholder="搜索素材"
                    className="h-8 bg-background pr-8 pl-8 text-xs shadow-none"
                    data-testid="asset-search-input"
                  />
                  {searchInput ? (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => setSearchInput('')}
                      className="absolute top-1/2 right-2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    <kbd className="pointer-events-none absolute top-1/2 right-2 inline-flex -translate-y-1/2 rounded border bg-muted px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
                      /
                    </kbd>
                  )}
                </div>

                <Popover open={filterPopoverOpen} onOpenChange={setFilterPopoverOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className={cn(
                        toolbarButtonClass,
                        activeFilterCount > 0 && 'bg-accent text-foreground',
                      )}
                      data-testid="asset-filter-popover-btn"
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      筛选
                      {activeFilterCount > 0 && (
                        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 font-mono text-xs leading-none text-primary-foreground tabular-nums">
                          {activeFilterCount}
                        </span>
                      )}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-72 space-y-3 p-3.5">
                    <div className="space-y-1.5">
                      <Label className={fieldLabelClass}>直播平台</Label>
                      <Select
                        value={filter.platform || '__all__'}
                        onValueChange={val =>
                          onFilterChange({ ...filter, platform: val === '__all__' ? '' : val })
                        }
                      >
                        <SelectTrigger className="h-8 w-full text-xs">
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
                    </div>

                    <div className="space-y-1.5">
                      <Label className={fieldLabelClass}>封装格式</Label>
                      <Select
                        value={filter.container || '__all__'}
                        onValueChange={val =>
                          onFilterChange({ ...filter, container: val === '__all__' ? '' : val })
                        }
                      >
                        <SelectTrigger className="h-8 w-full text-xs">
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
                    </div>

                    {tagChoices.length > 0 && (
                      <div className="space-y-1.5">
                        <Label className={fieldLabelClass}>标签</Label>
                        <Select
                          value={filter.tag || '__all__'}
                          onValueChange={val =>
                            onFilterChange({ ...filter, tag: val === '__all__' ? '' : val })
                          }
                        >
                          <SelectTrigger className="h-8 w-full text-xs">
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
                      </div>
                    )}

                    <div className="space-y-1.5">
                      <Label className={fieldLabelClass}>创建时间</Label>
                      <Select
                        value={filter.date_range || '__all__'}
                        onValueChange={val =>
                          onFilterChange({
                            ...filter,
                            date_range: val === '__all__' ? undefined : (val as AssetDateRange),
                          })
                        }
                      >
                        <SelectTrigger
                          className="h-8 w-full text-xs"
                          data-testid="asset-date-range-select"
                        >
                          <SelectValue>
                            {ASSET_DATE_RANGE_OPTIONS.find(
                              opt => opt.value === (filter.date_range || ''),
                            )?.label ?? '全部时间'}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {ASSET_DATE_RANGE_OPTIONS.map(opt => (
                            <SelectItem key={opt.value || '__all__'} value={opt.value || '__all__'}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="flex items-center justify-between border-t pt-3">
                      <Label htmlFor="filter-starred-switch" className="text-xs font-normal">
                        仅显示已标星
                      </Label>
                      <Switch
                        id="filter-starred-switch"
                        checked={Boolean(filter.starred)}
                        onCheckedChange={checked =>
                          onFilterChange({ ...filter, starred: checked ? true : undefined })
                        }
                      />
                    </div>

                    {activeFilterCount > 0 && (
                      <div className="flex justify-end border-t pt-2.5">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() =>
                            onFilterChange({
                              ...filter,
                              platform: '',
                              container: '',
                              tag: '',
                              starred: undefined,
                              date_range: undefined,
                            })
                          }
                        >
                          重置条件
                        </Button>
                      </div>
                    )}
                  </PopoverContent>
                </Popover>
              </div>

              <div className="flex items-center gap-1">
                {viewMode === 'grid' && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div
                        className="hidden h-8 items-center gap-0.5 px-1 @[560px]/results:flex"
                        data-testid="asset-grid-size-control"
                      >
                        <button
                          type="button"
                          aria-label="缩小网格封面"
                          disabled={assetGridSize <= ASSET_GRID_SIZE_MIN}
                          onClick={() =>
                            setAssetGridSize(
                              clampAssetGridSize(assetGridSize - ASSET_GRID_SIZE_STEP),
                            )
                          }
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                        >
                          <ZoomOut className="h-3.5 w-3.5" />
                        </button>
                        <input
                          type="range"
                          min={ASSET_GRID_SIZE_MIN}
                          max={ASSET_GRID_SIZE_MAX}
                          step={4}
                          value={assetGridSize}
                          aria-label="调整网格封面大小"
                          data-testid="asset-grid-size-slider"
                          onChange={e => setAssetGridSize(Number(e.target.value))}
                          className="h-1 w-14 cursor-pointer accent-primary"
                        />
                        <button
                          type="button"
                          aria-label="放大网格封面"
                          disabled={assetGridSize >= ASSET_GRID_SIZE_MAX}
                          onClick={() =>
                            setAssetGridSize(
                              clampAssetGridSize(assetGridSize + ASSET_GRID_SIZE_STEP),
                            )
                          }
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                        >
                          <ZoomIn className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent>
                      封面尺寸：{formatAssetGridSizeLabel(assetGridSize)} (宽 {assetGridSize}px 起 ·
                      Ctrl +/-/0)
                    </TooltipContent>
                  </Tooltip>
                )}

                <Select
                  value={filter.sort || 'created_desc'}
                  onValueChange={val => onFilterChange({ ...filter, sort: val as AssetSortKey })}
                >
                  <SelectTrigger
                    aria-label="排序方式"
                    className="h-8 w-auto gap-1 border-transparent bg-transparent px-2 text-xs font-medium text-muted-foreground shadow-none transition-colors hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
                    data-testid="asset-sort-select"
                  >
                    <SelectValue>
                      {ASSET_SORT_OPTIONS.find(opt => opt.value === (filter.sort || 'created_desc'))
                        ?.label ?? '最新创建'}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent align="end">
                    {ASSET_SORT_OPTIONS.map(opt => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                {assets.length > 0 && (
                  <button
                    type="button"
                    className={cn(
                      toolbarButtonClass,
                      allVisibleSelected && 'bg-accent text-foreground',
                    )}
                    aria-pressed={allVisibleSelected}
                    aria-label={allVisibleSelected ? '取消全选' : '全选'}
                    onClick={toggleSelectAll}
                    data-testid="asset-select-all-btn"
                  >
                    <CheckSquare className="h-3.5 w-3.5" />
                    <span className="hidden @[440px]/results:inline">
                      {allVisibleSelected ? '取消全选' : '全选'}
                    </span>
                  </button>
                )}

                <fieldset
                  className="ml-1 inline-flex h-8 items-center rounded-lg bg-muted p-0.5"
                  aria-label="切换素材视图"
                >
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={cn(
                          viewToggleClass,
                          viewMode === 'grid'
                            ? 'bg-background text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                        aria-label="网格视图"
                        aria-pressed={viewMode === 'grid'}
                        onClick={() => setViewMode('grid')}
                      >
                        <LayoutGrid className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>网格视图</TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={cn(
                          viewToggleClass,
                          viewMode === 'table'
                            ? 'bg-background text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                        aria-label="列表视图"
                        aria-pressed={viewMode === 'table'}
                        onClick={() => setViewMode('table')}
                      >
                        <List className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>列表视图</TooltipContent>
                  </Tooltip>
                </fieldset>
              </div>
            </div>

            {hasFilterChips && (
              <div className="flex flex-wrap items-center gap-1.5" data-testid="asset-filter-chips">
                {filter.platform && (
                  <FilterChip
                    label={`平台: ${filter.platform}`}
                    clearLabel="清除平台筛选"
                    onClear={() => onFilterChange({ ...filter, platform: '' })}
                  />
                )}
                {filter.container && (
                  <FilterChip
                    label={`格式: ${filter.container.toUpperCase()}`}
                    clearLabel="清除格式筛选"
                    onClear={() => onFilterChange({ ...filter, container: '' })}
                  />
                )}
                {filter.tag && (
                  <FilterChip
                    label={`标签: ${filter.tag}`}
                    clearLabel="清除标签筛选"
                    onClear={() => onFilterChange({ ...filter, tag: '' })}
                  />
                )}
                {filter.starred && filter.directory_id && (
                  <FilterChip
                    label="已标星"
                    clearLabel="清除标星筛选"
                    onClear={() => onFilterChange({ ...filter, starred: undefined })}
                  />
                )}
                {filter.date_range && (
                  <FilterChip
                    label={`时间: ${ASSET_DATE_RANGE_OPTIONS.find(opt => opt.value === filter.date_range)?.label}`}
                    clearLabel="清除时间筛选"
                    onClear={() => onFilterChange({ ...filter, date_range: undefined })}
                  />
                )}
                <button
                  type="button"
                  className="h-7 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() =>
                    onFilterChange({
                      ...filter,
                      platform: '',
                      container: '',
                      tag: '',
                      starred: undefined,
                      date_range: undefined,
                    })
                  }
                >
                  清除筛选
                </button>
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
          </div>
        </TooltipProvider>

        {hasRemuxActivity ? (
          <div
            data-testid="remux-activity-strip"
            className="relative flex min-h-9 shrink-0 items-center justify-between gap-3 border-y bg-muted/25 px-3 py-1.5 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <StatusDot tone="live" pulse />
              <span className="shrink-0 font-medium text-foreground">正在转为 MP4</span>
              {activeProcessingAsset && (
                <span className="min-w-0 truncate text-muted-foreground">
                  {activeProcessingAsset.title ||
                    activeProcessingAsset.anchor_name ||
                    activeProcessingAsset.file_name}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums text-muted-foreground">
              {activeProcessingAsset && (
                <span className="font-medium text-foreground">
                  {activeProcessingAsset.post_progress}%
                </span>
              )}
              {queuedOnlyCount > 0 && (
                <span className="font-sans">· 队列中还有 {queuedOnlyCount} 项</span>
              )}
            </div>
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-sky-500/15"
              aria-hidden="true"
            >
              <div
                className="h-full bg-sky-500 transition-[width] duration-300 ease-out motion-reduce:transition-none"
                style={{
                  width: `${Math.max(4, Math.min(100, activeProcessingAsset?.post_progress ?? 8))}%`,
                }}
              />
            </div>
          </div>
        ) : showLeftoverTsBanner ? (
          <div
            data-testid="leftover-ts-banner"
            className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-y bg-muted/25 px-3 py-1.5 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <StatusDot tone="warning" />
              <span className="font-medium text-foreground">
                {leftoverTsAssets.length} 个 TS 格式素材可转为 MP4
              </span>
              <span className="hidden font-mono text-muted-foreground tabular-nums @[480px]/results:inline">
                {formatBytes(leftoverTsBytes)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {filter.container?.toLowerCase() !== 'ts' && (
                <button
                  type="button"
                  className="h-7 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onFilterChange({ ...filter, container: 'ts' })}
                >
                  仅看 TS
                </button>
              )}
              <div className="inline-flex items-center overflow-hidden rounded-md border bg-background">
                <button
                  type="button"
                  disabled={remuxBusy}
                  data-testid="leftover-ts-remux-btn"
                  onClick={() =>
                    void submitRemuxBatch({
                      ids: leftoverTsAssets.map(item => item.id),
                      deleteRaw: defaultDeleteRawAfterRemux,
                      reencodeH264: defaultRemuxReencodeH264,
                    })
                  }
                  className="inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
                >
                  {remuxBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                  一键转 MP4
                </button>
                <RemuxOptionsPopover
                  open={remuxOptionsOpen}
                  onOpenChange={setRemuxOptionsOpen}
                  assets={leftoverTsAssets}
                  queuedRemuxIds={queuedRemuxIdSet}
                  defaultDeleteRaw={defaultDeleteRawAfterRemux}
                  defaultReencodeH264={defaultRemuxReencodeH264}
                  busy={remuxBusy}
                  align="end"
                  onConfirm={opts => submitRemuxBatch(opts)}
                >
                  <button
                    type="button"
                    disabled={remuxBusy}
                    aria-label="转换选项"
                    data-testid="leftover-ts-options-btn"
                    className="inline-flex h-7 w-6 items-center justify-center border-l text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                </RemuxOptionsPopover>
              </div>
              <button
                type="button"
                aria-label="关闭 TS 转换提示"
                onClick={() => setDismissedLeftoverTsKey(leftoverTsKey)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ) : null}

        {selectedIds.length > 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-2">
            <div
              role="toolbar"
              aria-label="批量操作"
              data-testid="asset-selection-bar"
              className="fade-in slide-in-from-bottom-2 pointer-events-auto flex max-w-full animate-in items-center gap-0.5 rounded-xl border border-white/10 bg-zinc-900 p-1 text-zinc-100 shadow-black/25 shadow-xl duration-150 motion-reduce:animate-none"
            >
              <div className="flex items-center gap-2 px-2.5 text-xs">
                <span className="whitespace-nowrap font-medium">已选 {selectedIds.length} 项</span>
                <span className="hidden font-mono text-zinc-400 tabular-nums @[560px]/results:inline">
                  {formatBytes(selectedBytes)}
                </span>
              </div>
              <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden="true" />

              <button
                type="button"
                className={selectionActionClass}
                disabled={batchBusy}
                aria-label={allSelectedStarred ? '取消标星' : '标星'}
                onClick={() => void handleBatchToggleStar()}
              >
                <Star className={cn('h-3.5 w-3.5', allSelectedStarred && 'fill-current')} />
                <span className={selectionLabelClass}>
                  {allSelectedStarred ? '取消标星' : '标星'}
                </span>
              </button>

              <Popover open={tagPopoverOpen} onOpenChange={setTagPopoverOpen}>
                <PopoverTrigger asChild>
                  <button type="button" className={selectionActionClass} aria-label="标签">
                    <Tag className="h-3.5 w-3.5" />
                    <span className={selectionLabelClass}>标签</span>
                  </button>
                </PopoverTrigger>
                <PopoverContent side="top" align="center" className="w-64 space-y-2.5 p-3">
                  {facets.tags.length > 0 && (
                    <div className="space-y-1.5">
                      <div className={fieldLabelClass}>快速添加已有标签</div>
                      <div className="flex flex-wrap gap-1">
                        {facets.tags.slice(0, 10).map(tag => (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => void handleBatchAddTag([tag])}
                            className="rounded-md border bg-muted/50 px-1.5 py-0.5 text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            + {tag}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={batchTagInput}
                      onChange={e => setBatchTagInput(e.target.value)}
                      placeholder="输入新标签，逗号分隔"
                      className="h-8 text-xs"
                    />
                    <Button
                      size="sm"
                      className="h-8 shrink-0 px-2.5 text-xs"
                      disabled={batchBusy || !batchTagInput.trim()}
                      onClick={() => void handleBatchAddTag()}
                    >
                      应用
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>

              <button
                type="button"
                className={selectionActionClass}
                disabled={batchBusy}
                aria-label="发送到局域网设备"
                onClick={() => setPushDialogIds(selectedIds)}
              >
                <Send className="h-3.5 w-3.5" />
                <span className={selectionLabelClass}>发送到局域网设备</span>
              </button>

              <button
                type="button"
                className={selectionActionClass}
                disabled={batchBusy}
                aria-label="移动到..."
                onClick={() => setMoveTargetIds(selectedIds)}
              >
                <FolderInput className="h-3.5 w-3.5" />
                <span className={selectionLabelClass}>移动到...</span>
              </button>

              {selectedConvertibleAssets.length > 0 && (
                <RemuxOptionsPopover
                  open={batchRemuxPopoverOpen}
                  onOpenChange={setBatchRemuxPopoverOpen}
                  assets={selectedAssets}
                  queuedRemuxIds={queuedRemuxIdSet}
                  defaultDeleteRaw={defaultDeleteRawAfterRemux}
                  defaultReencodeH264={defaultRemuxReencodeH264}
                  busy={batchBusy || remuxBusy}
                  side="top"
                  align="center"
                  onConfirm={opts => submitRemuxBatch(opts, true)}
                >
                  <button
                    type="button"
                    className={selectionActionClass}
                    disabled={batchBusy || remuxBusy}
                    aria-label="转为 MP4"
                    data-testid="asset-batch-remux-btn"
                  >
                    <FileVideo className="h-3.5 w-3.5" />
                    <span className={selectionLabelClass}>
                      {selectedConvertibleAssets.length < selectedAssets.length
                        ? `转为 MP4 (${selectedConvertibleAssets.length})`
                        : '转为 MP4'}
                    </span>
                  </button>
                </RemuxOptionsPopover>
              )}

              <button
                type="button"
                className={selectionActionClass}
                disabled={batchBusy || selectedIds.length < 2}
                aria-label="合并分段"
                onClick={() => void handleBatchConcat()}
              >
                {batchBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Combine className="h-3.5 w-3.5" />
                )}
                <span className={selectionLabelClass}>合并分段</span>
              </button>

              <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden="true" />

              <button
                type="button"
                className={cn(
                  selectionActionClass,
                  'text-red-300 hover:bg-red-500/20 hover:text-red-200',
                )}
                disabled={batchBusy}
                aria-label="删除"
                onClick={() => setBatchDeleteOpen(true)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span className={selectionLabelClass}>删除</span>
              </button>

              <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden="true" />

              <button
                type="button"
                className={cn(selectionActionClass, 'w-8 px-0 text-zinc-400')}
                aria-label="清空选择 (Esc)"
                title="清空选择 (Esc)"
                onClick={() => setSelectedIds([])}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}

        <div
          className={cn(
            'min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-quiet px-2 pt-1.5',
            selectedIds.length > 0 ? 'pb-20' : 'pb-1.5',
          )}
          data-testid="asset-results-pane"
        >
          {assets.length === 0 ? (
            <EmptyState
              icon={hasActiveFilter ? SearchX : Film}
              title={hasActiveFilter ? '当前位置或筛选条件下暂无匹配素材' : '素材库暂无录像'}
              description={
                hasActiveFilter
                  ? '你可以切换左侧目录、刷新磁盘索引，或导入本地录像文件到当前文件夹。'
                  : '完成录制后视频会自动入库；也可以点击上方按钮添加已有素材目录或导入本地视频。'
              }
              className="min-h-full"
              data-testid="asset-empty-state"
            >
              {hasActiveFilter && (
                <Button
                  variant="outline"
                  size="sm"
                  className="shadow-none"
                  onClick={() => onFilterChange({ sort: filter.sort })}
                >
                  重置全部筛选
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="shadow-none"
                onClick={() => void handleScan()}
              >
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                刷新目录索引
              </Button>
              <Button variant="default" size="sm" onClick={() => void handleImportFiles()}>
                <FileUp className="mr-1.5 h-3.5 w-3.5" />
                导入本地视频
              </Button>
            </EmptyState>
          ) : viewMode === 'grid' ? (
            <TooltipProvider delayDuration={300}>
              <ul
                ref={gridRef}
                aria-label="素材网格"
                className="grid gap-x-3 gap-y-4"
                style={{
                  // Never fewer than two columns, so a narrow pane cannot stretch one poster past the viewport.
                  gridTemplateColumns: `repeat(auto-fill, minmax(min(calc(50% - 0.375rem), ${assetGridSize}px), 1fr))`,
                }}
                data-testid="asset-grid"
              >
                {assets.map(asset => {
                  const thumbSrc = asset.thumb_url
                    ? `${mediaBaseUrl}${asset.thumb_url.replace(/^\//, '')}`
                    : ''
                  const checked = selectedSet.has(asset.id)
                  const isQueued = asset.status !== 'processing' && queuedRemuxIdSet.has(asset.id)
                  const canDrag =
                    asset.file_exists &&
                    asset.status !== 'writing' &&
                    asset.status !== 'processing' &&
                    !isQueued
                  const resLabel = formatResolutionLabel(asset.width, asset.height)
                  const displayTitle = asset.title || asset.anchor_name || asset.file_name
                  const shortSubtitle = formatAssetSubtitleShort(asset)
                  const subtitle =
                    asset.anchor_name?.trim() === asset.title?.trim()
                      ? shortSubtitle
                      : formatAssetSubtitle(asset)
                  return (
                    <ContextMenu key={asset.id}>
                      <ContextMenuTrigger asChild>
                        <li
                          data-testid={`asset-card-${asset.id}`}
                          data-asset-focus-id={asset.id}
                          draggable={canDrag}
                          onDragStart={e => handleCardDragStart(e, asset)}
                          onDragEnd={handleCardDragEnd}
                          tabIndex={-1}
                          className="group @container min-w-0 outline-none"
                        >
                          <div
                            data-asset-poster=""
                            className={cn(
                              'relative aspect-[9/16] overflow-hidden rounded-lg bg-muted ring-1 ring-foreground/10 transition-shadow duration-150 motion-reduce:transition-none',
                              checked
                                ? 'ring-2 ring-primary ring-offset-2 ring-offset-card'
                                : 'group-hover:ring-foreground/25 group-focus-within:ring-2 group-focus-within:ring-ring/70',
                            )}
                          >
                            <AssetPoster
                              src={thumbSrc}
                              alt={asset.title || asset.anchor_name}
                              width={asset.width}
                              height={asset.height}
                              audio={ASSET_AUDIO_CONTAINERS.includes(asset.container.toLowerCase())}
                            />

                            <div
                              className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-zinc-950/75 to-transparent"
                              aria-hidden="true"
                            />

                            <button
                              type="button"
                              aria-label={`打开预览 ${asset.title || asset.anchor_name}`}
                              data-asset-preview=""
                              onClick={() => onSelectAsset(asset)}
                              className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/0 opacity-0 transition-all duration-150 group-hover:bg-black/25 group-hover:opacity-100 focus-visible:bg-black/30 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white motion-reduce:transition-none"
                            >
                              <span className="flex h-9 w-9 items-center justify-center rounded-full bg-background/90 text-foreground shadow transition-transform duration-150 group-hover:scale-105 motion-reduce:transition-none">
                                <Play className="h-4 w-4 translate-x-px fill-current" />
                              </span>
                            </button>

                            <div
                              className={cn(
                                'absolute top-2 left-2 flex transition-opacity',
                                checked || selectedIds.length > 0
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100',
                              )}
                            >
                              <Checkbox
                                checked={checked}
                                aria-label={`选择 ${asset.title || asset.anchor_name}`}
                                className="h-[18px] w-[18px] rounded-[5px] border-white/90 bg-zinc-950/40 text-white focus-visible:ring-2 focus-visible:ring-white data-[state=checked]:border-white"
                                onClick={e => {
                                  shiftSelectRef.current = e.shiftKey
                                }}
                                onCheckedChange={val => toggleSelect(asset.id, Boolean(val))}
                              />
                            </div>

                            <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
                              <button
                                type="button"
                                aria-label={asset.starred ? '取消标星' : '标星'}
                                aria-pressed={asset.starred}
                                onClick={() => void toggleQuickStar(asset)}
                                className={cn(
                                  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-zinc-950/55 transition-[opacity,background-color] hover:bg-zinc-950/80 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white',
                                  asset.starred
                                    ? 'text-amber-400'
                                    : 'text-white opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100',
                                )}
                              >
                                <Star
                                  className={cn('h-3.5 w-3.5', asset.starred && 'fill-current')}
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
                                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-zinc-950/55 text-white opacity-0 transition-[opacity,background-color] hover:bg-zinc-950/80 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white data-[state=open]:bg-zinc-950/80 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
                                  >
                                    <MoreHorizontal className="h-4 w-4" />
                                  </button>
                                </PopoverTrigger>
                                {renderPopoverItems(asset)}
                              </Popover>
                            </div>

                            {asset.status === 'processing' ? (
                              <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-zinc-950/75 px-2 pt-1.5 pb-2 text-white">
                                <div className="flex items-center justify-between gap-1.5 text-xs">
                                  <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                                    <StatusDot tone="live" pulse />
                                    <span className="truncate">转 MP4</span>
                                  </span>
                                  <span className="shrink-0 font-mono tabular-nums">
                                    {asset.post_progress}%
                                  </span>
                                </div>
                                <div className="absolute inset-x-0 bottom-0 h-0.5 bg-white/15">
                                  <div
                                    className="h-full bg-sky-400 transition-[width] duration-300 ease-out motion-reduce:transition-none"
                                    style={{
                                      width: `${Math.max(4, Math.min(100, asset.post_progress))}%`,
                                    }}
                                  />
                                </div>
                              </div>
                            ) : (
                              <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-start gap-1 px-2 pb-1.5">
                                {asset.status === 'writing' && (
                                  <span className="inline-flex h-5 items-center gap-1.5 rounded-md bg-zinc-950/75 px-1.5 text-xs font-medium text-white">
                                    <StatusDot tone="recording" pulse />
                                    录制中
                                  </span>
                                )}
                                {isQueued && (
                                  <span
                                    data-testid={`asset-card-queued-${asset.id}`}
                                    className="inline-flex h-5 items-center gap-1.5 rounded-md bg-zinc-950/75 px-1.5 text-xs text-white/90"
                                  >
                                    <StatusDot tone="idle" />
                                    排队中
                                  </span>
                                )}
                                {!asset.file_exists && asset.status !== 'writing' && (
                                  <span className="inline-flex h-5 items-center gap-1.5 rounded-md bg-zinc-950/75 px-1.5 text-xs font-medium text-amber-300">
                                    <StatusDot tone="warning" />
                                    文件丢失
                                  </span>
                                )}
                                {asset.file_exists && asset.status === 'corrupted' && (
                                  <span className="inline-flex h-5 items-center gap-1.5 rounded-md bg-zinc-950/75 px-1.5 text-xs font-medium text-red-300">
                                    <StatusDot tone="error" />
                                    文件异常
                                  </span>
                                )}
                                <div className="flex w-full items-end justify-between gap-1.5 font-mono text-xs leading-4 text-white">
                                  <span className="truncate text-white/80">
                                    {asset.container.toUpperCase()}
                                    {asset.codec && (
                                      <span className="hidden @[160px]:inline">
                                        {` · ${asset.codec.toUpperCase()}`}
                                      </span>
                                    )}
                                    {resLabel && (
                                      <span className="hidden @[216px]:inline">{` · ${resLabel}`}</span>
                                    )}
                                  </span>
                                  <span className="shrink-0 tabular-nums">
                                    {formatDurationSec(asset.duration_sec)}
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>

                          <div className="min-w-0 space-y-0.5 px-0.5 pt-2">
                            <button
                              type="button"
                              title={displayTitle}
                              onClick={() => onSelectAsset(asset)}
                              className="block w-full rounded-sm text-left text-xs leading-4 font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @[168px]:text-sm @[168px]:leading-5"
                            >
                              <span className="line-clamp-2 wrap-anywhere">{displayTitle}</span>
                            </button>

                            <div className="hidden truncate text-xs leading-4 text-muted-foreground @[104px]:block">
                              {shortSubtitle === subtitle ? (
                                subtitle
                              ) : (
                                <>
                                  <span className="@[152px]:hidden">{shortSubtitle}</span>
                                  <span className="hidden @[152px]:inline">{subtitle}</span>
                                </>
                              )}
                            </div>

                            <div className="flex items-center justify-between gap-2 text-xs leading-4 text-muted-foreground">
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span
                                    className={cn(
                                      'truncate font-mono tabular-nums',
                                      sortedBySize && 'hidden @[152px]:inline',
                                    )}
                                    data-testid={`asset-card-date-${asset.id}`}
                                  >
                                    {formatAssetDate(asset)}
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent>{formatAssetDateFull(asset)}</TooltipContent>
                              </Tooltip>
                              <span
                                className={cn(
                                  'shrink-0 font-mono tabular-nums',
                                  !sortedBySize && 'hidden @[152px]:inline',
                                )}
                              >
                                {formatBytes(asset.size_bytes)}
                              </span>
                            </div>

                            {asset.tags.length > 0 && (
                              <div className="hidden h-5 flex-wrap gap-1 overflow-hidden @[104px]:flex">
                                {asset.tags.slice(0, 3).map(tag => (
                                  <button
                                    key={tag}
                                    type="button"
                                    className="max-w-full min-w-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                    onClick={() =>
                                      onFilterChange({
                                        ...filter,
                                        tag: filter.tag === tag ? '' : tag,
                                      })
                                    }
                                  >
                                    <Badge
                                      variant={filter.tag === tag ? 'default' : 'outline'}
                                      className="h-5 max-w-full cursor-pointer px-1.5 text-xs"
                                    >
                                      <span className="truncate">{tag}</span>
                                    </Badge>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </li>
                      </ContextMenuTrigger>
                      {renderContextItems(asset)}
                    </ContextMenu>
                  )
                })}
              </ul>
            </TooltipProvider>
          ) : (
            <TooltipProvider delayDuration={300}>
              <div className="@container shrink-0 overflow-hidden" data-testid="asset-table">
                <table className="w-full table-fixed text-left" aria-label="素材列表">
                  <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                    <tr className="[&>th]:py-2 [&>th]:font-medium">
                      <th scope="col" className="w-9">
                        <span className="sr-only">选择</span>
                      </th>
                      {renderSortHeader({ col: 'title', label: '素材' })}
                      {renderSortHeader(
                        { col: 'container', label: '格式' },
                        'hidden w-22 @lg:table-cell',
                      )}
                      <th scope="col" className="hidden w-18 text-center @3xl:table-cell">
                        分辨率
                      </th>
                      {renderSortHeader(
                        { col: 'duration', label: '时长' },
                        'hidden w-18 text-right @xl:table-cell',
                      )}
                      {renderSortHeader(
                        { col: 'size', label: '大小' },
                        'hidden w-20 text-right @2xl:table-cell',
                      )}
                      {renderSortHeader(
                        { col: 'created', label: '创建时间' },
                        'hidden w-32 text-right @md:table-cell',
                      )}
                      <th scope="col" className="w-18 pr-3 text-right @xs:w-30">
                        操作
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {assets.map(asset => {
                      const thumbSrc = asset.thumb_url
                        ? `${mediaBaseUrl}${asset.thumb_url.replace(/^\//, '')}`
                        : ''
                      const rowChecked = selectedSet.has(asset.id)
                      const isQueued =
                        asset.status !== 'processing' && queuedRemuxIdSet.has(asset.id)
                      const canDrag =
                        asset.file_exists &&
                        asset.status !== 'writing' &&
                        asset.status !== 'processing' &&
                        !isQueued
                      const resLabel = formatResolutionLabel(asset.width, asset.height)
                      const processingPct = Math.max(2, Math.min(100, asset.post_progress))
                      return (
                        <ContextMenu key={asset.id}>
                          <ContextMenuTrigger asChild>
                            <tr
                              data-asset-focus-id={asset.id}
                              draggable={canDrag}
                              onDragStart={e => handleCardDragStart(e, asset)}
                              onDragEnd={handleCardDragEnd}
                              tabIndex={-1}
                              style={
                                asset.status === 'processing'
                                  ? {
                                      backgroundImage: `linear-gradient(to right, rgb(14 165 233 / 0.7) ${processingPct}%, transparent ${processingPct}%), linear-gradient(to right, rgb(14 165 233 / 0.05) ${processingPct}%, transparent ${processingPct}%)`,
                                      backgroundSize: '100% 2px, 100% 100%',
                                      backgroundPosition: 'bottom left, top left',
                                      backgroundRepeat: 'no-repeat',
                                    }
                                  : undefined
                              }
                              className={cn(
                                'text-sm transition-colors focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70',
                                rowChecked ? 'bg-accent' : 'hover:bg-muted/40',
                              )}
                            >
                              <td className="pl-3 py-2">
                                <Checkbox
                                  checked={rowChecked}
                                  aria-label={`选择 ${asset.title || asset.anchor_name}`}
                                  onClick={e => {
                                    shiftSelectRef.current = e.shiftKey
                                  }}
                                  onCheckedChange={val => toggleSelect(asset.id, Boolean(val))}
                                />
                              </td>
                              <td className="py-2 pr-3">
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <button
                                    type="button"
                                    onClick={() => onSelectAsset(asset)}
                                    aria-label={`预览 ${asset.title || asset.anchor_name}`}
                                    className="hidden h-9 w-[27px] shrink-0 overflow-hidden rounded border border-border/60 bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @2xl:flex @2xl:items-center @2xl:justify-center"
                                  >
                                    {thumbSrc ? (
                                      <img
                                        src={thumbSrc}
                                        alt=""
                                        loading="lazy"
                                        decoding="async"
                                        className="h-full w-full object-cover"
                                      />
                                    ) : (
                                      <Film className="h-4 w-4 text-muted-foreground/50" />
                                    )}
                                  </button>
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={() => onSelectAsset(asset)}
                                        data-asset-preview=""
                                        className="min-w-0 truncate rounded-sm text-left font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                      >
                                        {asset.title || asset.anchor_name || asset.file_name}
                                      </button>
                                    </div>
                                    <div className="flex items-center gap-2 truncate text-xs text-muted-foreground">
                                      <span className="truncate">{formatAssetSubtitle(asset)}</span>
                                      {asset.status === 'writing' && (
                                        <span className="shrink-0 font-medium text-emerald-700 @lg:hidden dark:text-emerald-400">
                                          · 录制中
                                        </span>
                                      )}
                                      {asset.status === 'processing' && (
                                        <span className="shrink-0 font-mono text-sky-600 tabular-nums @lg:hidden dark:text-sky-400">
                                          · 转 MP4 {asset.post_progress}%
                                        </span>
                                      )}
                                      {isQueued && (
                                        <span className="shrink-0 text-muted-foreground @lg:hidden">
                                          · 排队中
                                        </span>
                                      )}
                                      {!asset.file_exists && asset.status !== 'writing' && (
                                        <span className="shrink-0 font-medium text-amber-700 @lg:hidden dark:text-amber-400">
                                          · 丢失
                                        </span>
                                      )}
                                      <span className="hidden shrink-0 font-mono tabular-nums @xs:inline @md:hidden">
                                        · {formatAssetDate(asset)}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                              </td>
                              <td className="hidden pr-2 pl-1 @lg:table-cell">
                                {asset.status === 'processing' ? (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span
                                        data-testid={`asset-row-processing-${asset.id}`}
                                        className="inline-flex items-center gap-1.5 whitespace-nowrap font-mono text-xs font-medium text-foreground tabular-nums"
                                      >
                                        <StatusDot tone="live" pulse />
                                        <span>{asset.post_progress}%</span>
                                      </span>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      正在转为 MP4（{asset.post_progress}%）
                                    </TooltipContent>
                                  </Tooltip>
                                ) : isQueued ? (
                                  <span
                                    data-testid={`asset-row-queued-${asset.id}`}
                                    className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground"
                                  >
                                    <StatusDot tone="idle" />
                                    <span>排队中</span>
                                  </span>
                                ) : asset.status === 'writing' ? (
                                  <span
                                    data-testid={`asset-row-writing-${asset.id}`}
                                    className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-emerald-700 dark:text-emerald-400"
                                  >
                                    <StatusDot tone="recording" pulse />
                                    <span>录制中</span>
                                  </span>
                                ) : !asset.file_exists ? (
                                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-amber-700 dark:text-amber-400">
                                    <StatusDot tone="warning" />
                                    <span>丢失</span>
                                  </span>
                                ) : asset.status === 'corrupted' ? (
                                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-red-700 dark:text-red-400">
                                    <StatusDot tone="error" />
                                    <span>异常</span>
                                  </span>
                                ) : (
                                  <span className="font-mono text-xs text-muted-foreground">
                                    {asset.container.toUpperCase()}
                                  </span>
                                )}
                              </td>
                              <td className="hidden text-center font-mono text-xs tabular-nums text-muted-foreground @3xl:table-cell">
                                {resLabel || '--'}
                              </td>
                              <td className="hidden text-right font-mono text-xs tabular-nums text-muted-foreground @xl:table-cell">
                                {asset.status === 'writing' && asset.duration_sec <= 0
                                  ? '--'
                                  : formatDurationSec(asset.duration_sec)}
                              </td>
                              <td className="hidden text-right font-mono text-xs tabular-nums text-muted-foreground @2xl:table-cell">
                                {formatBytes(asset.size_bytes)}
                              </td>
                              <td className="hidden text-right @md:table-cell">
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span
                                      className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground"
                                      data-testid={`asset-row-date-${asset.id}`}
                                    >
                                      {formatAssetDate(asset)}
                                    </span>
                                  </TooltipTrigger>
                                  <TooltipContent>{formatAssetDateFull(asset)}</TooltipContent>
                                </Tooltip>
                              </td>
                              <td className="pr-2">
                                <div className="flex items-center justify-end gap-1">
                                  <button
                                    type="button"
                                    aria-label={asset.starred ? '取消标星' : '标星'}
                                    onClick={() => void toggleQuickStar(asset)}
                                    className={cn(
                                      'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                      asset.starred
                                        ? 'text-amber-500'
                                        : 'text-muted-foreground opacity-65 hover:opacity-100 hover:text-amber-500',
                                    )}
                                  >
                                    <Star
                                      className={cn(
                                        'h-3.5 w-3.5',
                                        asset.starred && 'fill-amber-400 text-amber-500',
                                      )}
                                    />
                                  </button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="hidden h-7 px-2 text-xs text-muted-foreground hover:text-foreground @xs:inline-flex"
                                    onClick={() => onSelectAsset(asset)}
                                  >
                                    查看
                                  </Button>
                                  <Popover
                                    open={openAssetMenuId === `row:${asset.id}`}
                                    onOpenChange={open =>
                                      setOpenAssetMenuId(open ? `row:${asset.id}` : null)
                                    }
                                  >
                                    <PopoverTrigger asChild>
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-7 w-7 text-muted-foreground hover:text-foreground"
                                        aria-label={`操作 ${asset.title || asset.anchor_name}`}
                                      >
                                        <MoreHorizontal className="h-4 w-4" />
                                      </Button>
                                    </PopoverTrigger>
                                    {renderPopoverItems(asset)}
                                  </Popover>
                                </div>
                              </td>
                            </tr>
                          </ContextMenuTrigger>
                          {renderContextItems(asset)}
                        </ContextMenu>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </TooltipProvider>
          )}
        </div>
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
          const moved = await moveAssetIdsToDir(moveTargetIds, targetDir)
          if (moved) {
            setMoveTargetIds(null)
          }
        }}
      />

      <AlertDialog open={batchDeleteOpen} onOpenChange={setBatchDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <ConfirmIcon icon={Trash2} tone="danger" />
            <AlertDialogTitle>确认删除选中的 {selectedIds.length} 项素材？</AlertDialogTitle>
            <AlertDialogDescription>
              对应录像文件将被移至系统回收站，正在写入或转封装中的素材会自动跳过。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => void handleBatchDelete()}
            >
              确认移至回收站
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <LanPushDialog
        open={pushDialogIds !== null}
        assetIds={pushDialogIds ?? []}
        peers={lanPeers}
        onOpenChange={open => {
          if (!open) setPushDialogIds(null)
        }}
        onConfirm={async (peerId, targetDirectoryId) => {
          await onPushLocalAssets?.(pushDialogIds ?? [], peerId, targetDirectoryId)
          setSelectedIds([])
        }}
      />

      <AlertDialog
        open={singleDeleteTarget !== null}
        onOpenChange={open => {
          if (!open) setSingleDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <ConfirmIcon icon={Trash2} tone="danger" />
            <AlertDialogTitle>确认将素材移至回收站？</AlertDialogTitle>
            <AlertDialogDescription>
              将移除素材库记录并将磁盘文件「
              {singleDeleteTarget?.title || singleDeleteTarget?.file_name}
              」移入系统回收站。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => void handleConfirmSingleDelete()}
            >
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
            <ConfirmIcon icon={FolderMinus} tone="neutral" />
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
            <ConfirmIcon icon={Trash2} tone="danger" />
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
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => void handleConfirmDeleteSubfolder()}
            >
              确认移至回收站
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={permanentDelete !== null}
        onOpenChange={open => {
          if (!open) setPermanentDelete(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <ConfirmIcon icon={AlertTriangle} tone="danger" />
            <AlertDialogTitle>改为永久删除？</AlertDialogTitle>
            <AlertDialogDescription>
              {permanentDelete?.kind === 'folder'
                ? `Windows 回收站无法接收文件夹「${permanentDelete.folder.name}」。永久删除后无法从回收站恢复。`
                : permanentDelete?.kind === 'batch'
                  ? `有 ${permanentDelete.ids.length} 项素材无法进入 Windows 回收站，常见原因是文件超过回收站容量。永久删除后无法从回收站恢复。`
                  : `Windows 回收站无法接收「${permanentDelete?.kind === 'asset' ? permanentDelete.asset.title || permanentDelete.asset.file_name : ''}」。永久删除后无法从回收站恢复。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>保留文件</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => {
                if (permanentDelete?.kind === 'folder') void handleConfirmDeleteSubfolder(true)
                else if (permanentDelete?.kind === 'batch') void handleBatchDelete(true)
                else void handleConfirmSingleDelete(true)
              }}
            >
              确认永久删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
